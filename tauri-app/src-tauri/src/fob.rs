//! FIDO2 security key access for the one-time data dir transfer (D12).
//!
//! Moving a data dir to a new machine is authenticated by a security key:
//! the old machine makes a resident credential on the key for this one move,
//! asks it for an hmac-secret output (with user verification, the PIN) and
//! derives the transfer KEK from it (`transfer.rs`). After the import the new
//! machine deletes the credential, so no copy of the bundle can be opened
//! again. That only holds if the key really forgets a deleted credential, so
//! a key is used only after `check_fob` and `probe_deletion` pass; there is
//! no weaker fallback.
//!
//! Everything goes through the `Fob` trait. `CtapFob` talks to a real key
//! over USB HID with the `ctap-hid-fido2` crate; the tests use `FakeFob`,
//! which models an authenticator (stored credentials, PIN retries and
//! lockout, hmac-secret with separate UV and non-UV secrets, deletion, and
//! the failure modes the gate has to catch).
//!
//! The Tauri commands that drive this are in main.rs (`transfer_export`,
//! `transfer_import`, `transfer_confirm_deleted`) over `transfer_flow.rs`.
#![allow(dead_code)]

use sha2::{Digest, Sha256};
use zeroize::{Zeroize, Zeroizing};

/// Relying party id of the transfer credential.
pub const TRANSFER_RP_ID: &str = "proxion-transfer";
/// Relying party id of the throwaway credential made by `probe_deletion`.
pub const PROBE_RP_ID: &str = "proxion-transfer-probe";
pub const SALT_LEN: usize = 32;
pub const HMAC_LEN: usize = 32;
pub const AAGUID_LEN: usize = 16;

pub type HmacOutput = Zeroizing<[u8; HMAC_LEN]>;

/// A credential on the key, with the relying party it was made for.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CredentialId {
    pub rp_id: String,
    pub id: Vec<u8>,
}

/// What a key says about itself (authenticatorGetInfo, plus PIN retries).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct FobInfo {
    pub versions: Vec<String>,
    /// `rk` option.
    pub rk: bool,
    /// `clientPin` option: None = no PIN support, Some(false) = supported but
    /// no PIN set, Some(true) = PIN set.
    pub client_pin: Option<bool>,
    pub cred_mgmt: bool,
    pub cred_mgmt_preview: bool,
    pub hmac_secret: bool,
    pub cred_protect: bool,
    /// None when the key does not report it (getInfo 0x14 is optional).
    pub remaining_discoverable: Option<u32>,
    pub aaguid: Vec<u8>,
    pub pin_retries: Option<u32>,
    pub pin_protocols: Vec<u32>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum FobError {
    NotFound,
    MultipleKeys,
    PinInvalid,
    /// Too many wrong PINs: the key needs a reset (all credentials lost).
    PinBlocked,
    /// Three wrong PINs in a row: unplug and plug the key back in.
    PinAuthBlocked,
    NoCredentials,
    KeyStoreFull,
    /// The key did not report user verification where it was required.
    UvMissing,
    /// The key ignored or lacks a feature the transfer needs.
    Unsupported(&'static str),
    Device(String),
}

/// One authenticator. Every operation that needs user verification takes the PIN.
pub trait Fob {
    fn info(&self) -> Result<FobInfo, FobError>;
    /// A discoverable credential with hmac-secret enabled and
    /// credProtect = 3 (userVerificationRequired).
    fn make_resident(&self, rp_id: &str, user_handle: &[u8], pin: &str)
        -> Result<CredentialId, FobError>;
    /// hmac-secret output for one salt, always with user verification.
    fn hmac(&self, cred: &CredentialId, salt: &[u8; SALT_LEN], pin: &str)
        -> Result<HmacOutput, FobError>;
    fn delete(&self, cred: &CredentialId, pin: &str) -> Result<(), FobError>;
    fn enumerate(&self, rp_id: &str, pin: &str) -> Result<Vec<CredentialId>, FobError>;
    /// getAssertion with this credential in the allow list: false on
    /// CTAP2_ERR_NO_CREDENTIALS.
    fn assert_exists(&self, cred: &CredentialId, pin: &str) -> Result<bool, FobError>;
}

// ── The gate ────────────────────────────────────────────────────────────────

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum FobRefusal {
    /// Neither FIDO_2_1 nor FIDO_2_1_PRE.
    NotFido21,
    NoResidentKeys,
    NoPinSupport,
    PinNotSet,
    NoCredentialManagement,
    NoHmacSecret,
    NoCredProtect,
    NoFreeSlot,
    /// A deleted credential still answers or is still listed: deleting it
    /// after the import would not stop a copied bundle.
    DeletionNotEnforced,
    /// The key could not be read or an operation failed.
    Failed(FobError),
}

/// Refuse any key that cannot carry a transfer. Reads getInfo only.
pub fn check_fob(fob: &dyn Fob) -> Result<(), FobRefusal> {
    let info = fob.info().map_err(FobRefusal::Failed)?;
    if !info
        .versions
        .iter()
        .any(|v| v == "FIDO_2_1" || v == "FIDO_2_1_PRE")
    {
        return Err(FobRefusal::NotFido21);
    }
    if !info.rk {
        return Err(FobRefusal::NoResidentKeys);
    }
    match info.client_pin {
        None => return Err(FobRefusal::NoPinSupport),
        Some(false) => return Err(FobRefusal::PinNotSet),
        Some(true) => {}
    }
    if !(info.cred_mgmt || info.cred_mgmt_preview) {
        return Err(FobRefusal::NoCredentialManagement);
    }
    if !info.hmac_secret {
        return Err(FobRefusal::NoHmacSecret);
    }
    if !info.cred_protect {
        return Err(FobRefusal::NoCredProtect);
    }
    // A key that does not report free slots is tested by the probe, which
    // has to make a resident credential anyway.
    if info.remaining_discoverable == Some(0) {
        return Err(FobRefusal::NoFreeSlot);
    }
    Ok(())
}

fn random_bytes<const N: usize>() -> Result<[u8; N], FobError> {
    let mut out = [0u8; N];
    getrandom::getrandom(&mut out).map_err(|e| FobError::Device(e.to_string()))?;
    Ok(out)
}

/// Make a throwaway resident credential, delete it, and require that the key
/// then neither answers for it (getAssertion: NO_CREDENTIALS) nor lists it.
/// Catches keys whose credential ids carry the key itself (deleting only
/// drops a list entry) and keys that report a deletion they did not do.
pub fn probe_deletion(fob: &dyn Fob, pin: &str) -> Result<(), FobRefusal> {
    let handle: [u8; 16] = random_bytes().map_err(FobRefusal::Failed)?;
    let cred = fob
        .make_resident(PROBE_RP_ID, &handle, pin)
        .map_err(|e| match e {
            FobError::KeyStoreFull => FobRefusal::NoFreeSlot,
            other => FobRefusal::Failed(other),
        })?;
    let result = probe_steps(fob, &cred, pin);
    if result.is_err() {
        // Best effort: do not leave the throwaway credential behind.
        let _ = fob.delete(&cred, pin);
    }
    result
}

fn probe_steps(fob: &dyn Fob, cred: &CredentialId, pin: &str) -> Result<(), FobRefusal> {
    // Credential management must see what it is asked to delete, or a later
    // "not listed" proves nothing.
    let before = fob.enumerate(PROBE_RP_ID, pin).map_err(FobRefusal::Failed)?;
    if !before.contains(cred) {
        return Err(FobRefusal::DeletionNotEnforced);
    }
    if !fob.assert_exists(cred, pin).map_err(FobRefusal::Failed)? {
        return Err(FobRefusal::DeletionNotEnforced);
    }
    fob.delete(cred, pin).map_err(FobRefusal::Failed)?;
    if fob.assert_exists(cred, pin).map_err(FobRefusal::Failed)? {
        return Err(FobRefusal::DeletionNotEnforced);
    }
    let after = fob.enumerate(PROBE_RP_ID, pin).map_err(FobRefusal::Failed)?;
    if after.contains(cred) {
        return Err(FobRefusal::DeletionNotEnforced);
    }
    Ok(())
}

pub fn rp_id_hash(rp_id: &str) -> [u8; 32] {
    Sha256::digest(rp_id.as_bytes()).into()
}

// ── The real key (USB HID) ──────────────────────────────────────────────────

pub mod ctap {
    use super::*;
    use ctap_hid_fido2::fidokey::credential_management::credential_management_params::CredentialProtectionPolicy;
    use ctap_hid_fido2::fidokey::{
        AssertionExtension as Gext, CredentialExtension as Mext, GetAssertionArgsBuilder,
        MakeCredentialArgsBuilder,
    };
    use ctap_hid_fido2::public_key_credential_descriptor::PublicKeyCredentialDescriptor;
    use ctap_hid_fido2::public_key_credential_user_entity::PublicKeyCredentialUserEntity;
    use ctap_hid_fido2::{FidoKeyHid, FidoKeyHidFactory, LibCfg};

    /// A security key on USB. Exactly one key must be plugged in.
    pub struct CtapFob {
        dev: FidoKeyHid,
    }

    pub(super) fn map_err<E: std::fmt::Display>(e: E) -> FobError {
        let text = format!("{e:#}");
        // The crate reports CTAP status codes as text.
        for (needle, err) in [
            ("CTAP2_ERR_NO_CREDENTIALS", FobError::NoCredentials),
            ("CTAP2_ERR_PIN_INVALID", FobError::PinInvalid),
            ("CTAP2_ERR_PIN_AUTH_BLOCKED", FobError::PinAuthBlocked),
            ("CTAP2_ERR_PIN_BLOCKED", FobError::PinBlocked),
            ("CTAP2_ERR_KEY_STORE_FULL", FobError::KeyStoreFull),
            ("FIDO device not found", FobError::NotFound),
            ("Multiple FIDO devices found", FobError::MultipleKeys),
        ] {
            if text.contains(needle) {
                return err;
            }
        }
        FobError::Device(text)
    }

    impl CtapFob {
        pub fn open() -> Result<Self, FobError> {
            let mut cfg = LibCfg::init();
            cfg.enable_log = false;
            cfg.enable_keep_alive_msg = false;
            // The crate panics when the HID layer cannot start.
            let dev = std::panic::catch_unwind(|| FidoKeyHidFactory::create(&cfg))
                .map_err(|_| FobError::Device("USB HID is not available".into()))?
                .map_err(map_err)?;
            let mut fob = CtapFob { dev };
            let info = fob.dev.get_info().map_err(map_err)?;
            // PIN/UV auth protocol 2 when the key has it (CTAP 2.1), else 1.
            fob.dev.pin_protocol_version = if info.pin_uv_auth_protocols.contains(&2) { 2 } else { 1 };
            let opt = |name: &str| info.options.iter().any(|(k, v)| k == name && *v);
            // The 2.1 command with a credMgmt-permission token when the key
            // has it, else the 2.1-PRE (0x41) command.
            fob.dev.use_pre_credential_management = !opt("credMgmt");
            Ok(fob)
        }

        fn descriptor(cred: &CredentialId) -> PublicKeyCredentialDescriptor {
            PublicKeyCredentialDescriptor { id: cred.id.clone(), ctype: "public-key".into() }
        }
    }

    impl Fob for CtapFob {
        fn info(&self) -> Result<FobInfo, FobError> {
            let i = self.dev.get_info().map_err(map_err)?;
            let opt = |name: &str| i.options.iter().find(|(k, _)| k == name).map(|(_, v)| *v);
            let client_pin = opt("clientPin");
            let pin_retries = if client_pin == Some(true) {
                self.dev.get_pin_retries().ok().and_then(|n| u32::try_from(n).ok())
            } else {
                None
            };
            Ok(FobInfo {
                versions: i.versions.clone(),
                rk: opt("rk") == Some(true),
                client_pin,
                cred_mgmt: opt("credMgmt") == Some(true),
                cred_mgmt_preview: opt("credentialMgmtPreview") == Some(true),
                hmac_secret: i.extensions.iter().any(|e| e == "hmac-secret"),
                cred_protect: i.extensions.iter().any(|e| e == "credProtect"),
                // The crate reads an absent 0x14 as 0: treat 0 as unknown
                // and let the probe find out.
                remaining_discoverable: match i.remaining_discoverable_credentials {
                    0 => None,
                    n => Some(n),
                },
                aaguid: i.aaguid.clone(),
                pin_retries,
                pin_protocols: i.pin_uv_auth_protocols.clone(),
            })
        }

        fn make_resident(&self, rp_id: &str, user_handle: &[u8], pin: &str)
            -> Result<CredentialId, FobError> {
            let challenge: [u8; 32] = random_bytes()?;
            let user = PublicKeyCredentialUserEntity::new(
                Some(user_handle),
                Some("proxion-transfer"),
                Some("Proxion transfer"),
            );
            let exts = [
                Mext::HmacSecret(Some(true)),
                Mext::CredProtect(Some(CredentialProtectionPolicy::UserVerificationRequired)),
            ];
            let args = MakeCredentialArgsBuilder::new(rp_id, &challenge)
                .pin(pin)
                .user_entity(&user)
                .resident_key()
                .extensions(&exts)
                .build();
            let att = self.dev.make_credential_with_args(&args).map_err(map_err)?;
            let cred = CredentialId {
                rp_id: rp_id.to_string(),
                id: att.credential_descriptor.id.clone(),
            };
            let hmac_on = att.extensions.iter().any(|e| matches!(e, Mext::HmacSecret(Some(true))));
            let protected = att.extensions.iter().any(|e| {
                matches!(e, Mext::CredProtect(Some(CredentialProtectionPolicy::UserVerificationRequired)))
            });
            let problem = if cred.id.is_empty() {
                Some(FobError::Device("no credential id".into()))
            } else if !att.flags.user_verified_result {
                Some(FobError::UvMissing)
            } else if !hmac_on {
                Some(FobError::Unsupported("hmac-secret was not enabled"))
            } else if !protected {
                Some(FobError::Unsupported("credProtect was not applied"))
            } else {
                None
            };
            if let Some(err) = problem {
                if !cred.id.is_empty() {
                    let _ = self.delete(&cred, pin);
                }
                return Err(err);
            }
            Ok(cred)
        }

        fn hmac(&self, cred: &CredentialId, salt: &[u8; SALT_LEN], pin: &str)
            -> Result<HmacOutput, FobError> {
            let challenge: [u8; 32] = random_bytes()?;
            let exts = [Gext::HmacSecret(Some(*salt))];
            let args = GetAssertionArgsBuilder::new(&cred.rp_id, &challenge)
                .pin(pin)
                .credential_id(&cred.id)
                .extensions(&exts)
                .build();
            let mut asserts = self.dev.get_assertion_with_args(&args).map_err(map_err)?;
            let mut out = Zeroizing::new([0u8; HMAC_LEN]);
            let mut found = false;
            let mut uv = false;
            for a in asserts.iter_mut() {
                if !a.credential_id.is_empty() && a.credential_id != cred.id {
                    continue;
                }
                uv = a.flags.user_verified_result;
                for e in a.extensions.iter_mut() {
                    if let Gext::HmacSecret(Some(v)) = e {
                        out.copy_from_slice(v);
                        v.zeroize();
                        found = true;
                    }
                }
            }
            if !uv {
                return Err(FobError::UvMissing);
            }
            if !found {
                return Err(FobError::Unsupported("no hmac-secret output"));
            }
            Ok(out)
        }

        fn delete(&self, cred: &CredentialId, pin: &str) -> Result<(), FobError> {
            self.dev
                .credential_management_delete_credential(Some(pin), Self::descriptor(cred))
                .map_err(map_err)
        }

        fn enumerate(&self, rp_id: &str, pin: &str) -> Result<Vec<CredentialId>, FobError> {
            match self
                .dev
                .credential_management_enumerate_credentials(Some(pin), &rp_id_hash(rp_id))
            {
                Ok(list) => Ok(list
                    .into_iter()
                    .map(|c| CredentialId {
                        rp_id: rp_id.to_string(),
                        id: c.public_key_credential_descriptor.id,
                    })
                    .filter(|c| !c.id.is_empty())
                    .collect()),
                Err(e) => match map_err(e) {
                    FobError::NoCredentials => Ok(Vec::new()),
                    other => Err(other),
                },
            }
        }

        fn assert_exists(&self, cred: &CredentialId, pin: &str) -> Result<bool, FobError> {
            let challenge: [u8; 32] = random_bytes()?;
            // Silent (up = false): no touch needed to learn whether it exists.
            let args = GetAssertionArgsBuilder::new(&cred.rp_id, &challenge)
                .pin(pin)
                .credential_id(&cred.id)
                .without_up()
                .build();
            match self.dev.get_assertion_with_args(&args) {
                Ok(list) => Ok(list
                    .iter()
                    .any(|a| a.credential_id.is_empty() || a.credential_id == cred.id)),
                Err(e) => match map_err(e) {
                    FobError::NoCredentials => Ok(false),
                    other => Err(other),
                },
            }
        }
    }
}

// ── A model authenticator for the tests ─────────────────────────────────────

#[cfg(test)]
pub mod fake {
    use super::*;
    use hmac::{Hmac, Mac};
    use std::cell::RefCell;

    type HmacSha256 = Hmac<Sha256>;

    pub const MAX_PIN_RETRIES: u32 = 8;
    /// Wrong PINs in a row before the key wants a power cycle.
    pub const MAX_CONSECUTIVE: u32 = 3;

    fn mac(key: &[u8], parts: &[&[u8]]) -> [u8; 32] {
        let mut m = <HmacSha256 as Mac>::new_from_slice(key).expect("any key length");
        for p in parts {
            m.update(p);
        }
        m.finalize().into_bytes().into()
    }

    #[derive(Clone)]
    struct Cred {
        rp_id: String,
        id: Vec<u8>,
        user: Vec<u8>,
        random_uv: [u8; 32],
        random_no_uv: [u8; 32],
        hmac_secret: bool,
        cred_protect: u8,
    }

    /// Ways a real key can fall short of what the transfer needs.
    #[derive(Clone, Copy, Debug, Default)]
    pub struct Quirks {
        /// Credential ids carry the key (wrapped under a master secret):
        /// deleting only drops the resident list entry, the id still works.
        pub stateless: bool,
        /// Reports success for a deletion and keeps the credential.
        pub delete_noop: bool,
        /// Accepts credProtect but does not apply it.
        pub ignores_cred_protect: bool,
        /// Credential management does not list what it stores.
        pub enumerate_blind: bool,
    }

    struct State {
        pin: Option<String>,
        retries: u32,
        consecutive: u32,
        power_cycle_needed: bool,
        creds: Vec<Cred>,
        capacity: usize,
        master: [u8; 32],
        counter: u64,
    }

    pub struct FakeFob {
        pub info: FobInfo,
        pub quirks: Quirks,
        state: RefCell<State>,
    }

    impl Default for FakeFob {
        fn default() -> Self {
            Self::new()
        }
    }

    impl FakeFob {
        /// A CTAP 2.1 key with everything the transfer needs, PIN "123456".
        pub fn new() -> Self {
            FakeFob {
                info: FobInfo {
                    versions: vec!["U2F_V2".into(), "FIDO_2_0".into(), "FIDO_2_1".into()],
                    rk: true,
                    client_pin: Some(true),
                    cred_mgmt: true,
                    cred_mgmt_preview: false,
                    hmac_secret: true,
                    cred_protect: true,
                    remaining_discoverable: Some(25),
                    aaguid: (1u8..=16).collect(),
                    pin_retries: Some(MAX_PIN_RETRIES),
                    pin_protocols: vec![2, 1],
                },
                quirks: Quirks::default(),
                state: RefCell::new(State {
                    pin: Some("123456".into()),
                    retries: MAX_PIN_RETRIES,
                    consecutive: 0,
                    power_cycle_needed: false,
                    creds: Vec::new(),
                    capacity: 25,
                    master: random_bytes().expect("random"),
                    counter: 0,
                }),
            }
        }

        pub fn with_info(mut self, f: impl FnOnce(&mut FobInfo)) -> Self {
            f(&mut self.info);
            if self.info.client_pin != Some(true) {
                self.state.borrow_mut().pin = None;
            }
            self
        }

        pub fn with_quirks(mut self, q: Quirks) -> Self {
            self.quirks = q;
            self
        }

        pub fn with_capacity(self, n: usize) -> Self {
            self.state.borrow_mut().capacity = n;
            self
        }

        pub fn stored(&self) -> usize {
            self.state.borrow().creds.len()
        }

        pub fn retries(&self) -> u32 {
            self.state.borrow().retries
        }

        /// Unplug and plug back in.
        pub fn power_cycle(&self) {
            let mut s = self.state.borrow_mut();
            s.power_cycle_needed = false;
            s.consecutive = 0;
        }

        fn verify_pin(&self, pin: &str) -> Result<(), FobError> {
            let mut s = self.state.borrow_mut();
            let Some(real) = s.pin.clone() else {
                return Err(FobError::Unsupported("no PIN set"));
            };
            if s.retries == 0 {
                return Err(FobError::PinBlocked);
            }
            if s.power_cycle_needed {
                return Err(FobError::PinAuthBlocked);
            }
            if pin == real {
                s.retries = MAX_PIN_RETRIES;
                s.consecutive = 0;
                return Ok(());
            }
            s.retries -= 1;
            s.consecutive += 1;
            if s.retries == 0 {
                return Err(FobError::PinBlocked);
            }
            if s.consecutive >= MAX_CONSECUTIVE {
                s.power_cycle_needed = true;
                return Err(FobError::PinAuthBlocked);
            }
            Err(FobError::PinInvalid)
        }

        /// What the key would sign for: a stored credential, or in stateless
        /// mode any id that unwraps under the master secret.
        fn find(&self, cred: &CredentialId) -> Option<Cred> {
            let s = self.state.borrow();
            if let Some(c) = s.creds.iter().find(|c| c.id == cred.id && c.rp_id == cred.rp_id) {
                return Some(c.clone());
            }
            if self.quirks.stateless && cred.id.len() == 32 {
                let (nonce, tag) = cred.id.split_at(16);
                let want = mac(&s.master, &[b"id", cred.rp_id.as_bytes(), nonce]);
                if *tag == want[..16] {
                    return Some(Self::derive(&s.master, &cred.rp_id, &cred.id, &[], true));
                }
            }
            None
        }

        fn derive(master: &[u8; 32], rp_id: &str, id: &[u8], user: &[u8], hmac_secret: bool) -> Cred {
            Cred {
                rp_id: rp_id.to_string(),
                id: id.to_vec(),
                user: user.to_vec(),
                random_uv: mac(master, &[b"uv", id]),
                random_no_uv: mac(master, &[b"no-uv", id]),
                hmac_secret,
                cred_protect: 3,
            }
        }

        /// hmac-secret through a getAssertion without user verification:
        /// refused for credProtect 3, else the non-UV secret.
        pub fn hmac_without_uv(&self, cred: &CredentialId, salt: &[u8; SALT_LEN]) -> Result<[u8; 32], FobError> {
            let c = self.find(cred).ok_or(FobError::NoCredentials)?;
            if c.cred_protect == 3 {
                return Err(FobError::NoCredentials);
            }
            Ok(mac(&c.random_no_uv, &[salt]))
        }
    }

    impl Fob for FakeFob {
        fn info(&self) -> Result<FobInfo, FobError> {
            let mut i = self.info.clone();
            let s = self.state.borrow();
            if i.remaining_discoverable.is_some() {
                i.remaining_discoverable = Some(s.capacity.saturating_sub(s.creds.len()) as u32);
            }
            if i.client_pin == Some(true) {
                i.pin_retries = Some(s.retries);
            }
            Ok(i)
        }

        fn make_resident(&self, rp_id: &str, user_handle: &[u8], pin: &str)
            -> Result<CredentialId, FobError> {
            if !self.info.rk {
                return Err(FobError::Unsupported("no resident keys"));
            }
            self.verify_pin(pin)?;
            let mut s = self.state.borrow_mut();
            // Same rp and user handle: the old credential is replaced.
            s.creds.retain(|c| !(c.rp_id == rp_id && c.user == user_handle));
            if s.creds.len() >= s.capacity {
                return Err(FobError::KeyStoreFull);
            }
            s.counter += 1;
            let id = if self.quirks.stateless {
                let nonce: [u8; 16] = random_bytes()?;
                let tag = mac(&s.master, &[b"id", rp_id.as_bytes(), &nonce]);
                [&nonce[..], &tag[..16]].concat()
            } else {
                let mut id = random_bytes::<16>()?.to_vec();
                id.extend_from_slice(&s.counter.to_be_bytes());
                id
            };
            let mut c = Self::derive(&s.master, rp_id, &id, user_handle, self.info.hmac_secret);
            if self.quirks.ignores_cred_protect || !self.info.cred_protect {
                c.cred_protect = 1;
            }
            let protected = c.cred_protect == 3;
            let hmac_on = c.hmac_secret;
            s.creds.push(c);
            // The same checks CtapFob makes on the attestation.
            if !hmac_on {
                return Err(FobError::Unsupported("hmac-secret was not enabled"));
            }
            if !protected {
                return Err(FobError::Unsupported("credProtect was not applied"));
            }
            Ok(CredentialId { rp_id: rp_id.to_string(), id })
        }

        fn hmac(&self, cred: &CredentialId, salt: &[u8; SALT_LEN], pin: &str)
            -> Result<HmacOutput, FobError> {
            self.verify_pin(pin)?;
            let c = self.find(cred).ok_or(FobError::NoCredentials)?;
            if !c.hmac_secret {
                return Err(FobError::Unsupported("no hmac-secret output"));
            }
            Ok(Zeroizing::new(mac(&c.random_uv, &[salt])))
        }

        fn delete(&self, cred: &CredentialId, pin: &str) -> Result<(), FobError> {
            if !(self.info.cred_mgmt || self.info.cred_mgmt_preview) {
                return Err(FobError::Unsupported("no credential management"));
            }
            self.verify_pin(pin)?;
            let mut s = self.state.borrow_mut();
            let before = s.creds.len();
            if !self.quirks.delete_noop {
                s.creds.retain(|c| c.id != cred.id);
            }
            if before == s.creds.len() && !self.quirks.delete_noop {
                return Err(FobError::NoCredentials);
            }
            Ok(())
        }

        fn enumerate(&self, rp_id: &str, pin: &str) -> Result<Vec<CredentialId>, FobError> {
            if !(self.info.cred_mgmt || self.info.cred_mgmt_preview) {
                return Err(FobError::Unsupported("no credential management"));
            }
            self.verify_pin(pin)?;
            if self.quirks.enumerate_blind {
                return Ok(Vec::new());
            }
            let s = self.state.borrow();
            Ok(s.creds
                .iter()
                .filter(|c| c.rp_id == rp_id)
                .map(|c| CredentialId { rp_id: c.rp_id.clone(), id: c.id.clone() })
                .collect())
        }

        fn assert_exists(&self, cred: &CredentialId, pin: &str) -> Result<bool, FobError> {
            self.verify_pin(pin)?;
            Ok(self.find(cred).is_some())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::fake::{FakeFob, Quirks, MAX_PIN_RETRIES};
    use super::*;

    const PIN: &str = "123456";

    fn good() -> FakeFob {
        FakeFob::new()
    }

    #[test]
    fn a_complete_key_passes_the_gate_and_the_probe() {
        let fob = good();
        assert_eq!(check_fob(&fob), Ok(()));
        assert_eq!(probe_deletion(&fob, PIN), Ok(()));
        assert_eq!(fob.stored(), 0, "the probe leaves nothing behind");
    }

    #[test]
    fn the_preview_versions_are_accepted() {
        let fob = good().with_info(|i| {
            i.versions = vec!["FIDO_2_0".into(), "FIDO_2_1_PRE".into()];
            i.cred_mgmt = false;
            i.cred_mgmt_preview = true;
        });
        assert_eq!(check_fob(&fob), Ok(()));
        assert_eq!(probe_deletion(&fob, PIN), Ok(()));
    }

    #[test]
    fn every_missing_feature_is_refused() {
        type Edit = fn(&mut FobInfo);
        // A full key (no free slot) is in a_full_key_is_refused_by_the_gate_or_the_probe.
        let cases: [(Edit, FobRefusal); 8] = [
            (|i| i.versions = vec!["U2F_V2".into(), "FIDO_2_0".into()], FobRefusal::NotFido21),
            (|i| i.versions.clear(), FobRefusal::NotFido21),
            (|i| i.rk = false, FobRefusal::NoResidentKeys),
            (|i| i.client_pin = None, FobRefusal::NoPinSupport),
            (|i| i.client_pin = Some(false), FobRefusal::PinNotSet),
            (|i| { i.cred_mgmt = false; i.cred_mgmt_preview = false; }, FobRefusal::NoCredentialManagement),
            (|i| i.hmac_secret = false, FobRefusal::NoHmacSecret),
            (|i| i.cred_protect = false, FobRefusal::NoCredProtect),
        ];
        for (edit, want) in cases {
            let mut info = FakeFob::new().info.clone();
            edit(&mut info);
            let fob = FakeFob::new().with_info(|i| *i = info.clone());
            assert_eq!(check_fob(&fob), Err(want.clone()), "{want:?}");
        }
    }

    #[test]
    fn a_full_key_is_refused_by_the_gate_or_the_probe() {
        let fob = good().with_capacity(0);
        assert_eq!(check_fob(&fob), Err(FobRefusal::NoFreeSlot));
        // A key that does not report free slots passes the gate; the probe
        // finds out.
        let fob = good().with_capacity(0).with_info(|i| i.remaining_discoverable = None);
        assert_eq!(check_fob(&fob), Ok(()));
        assert_eq!(probe_deletion(&fob, PIN), Err(FobRefusal::NoFreeSlot));
    }

    #[test]
    fn a_stateless_key_fails_the_probe() {
        let fob = good().with_quirks(Quirks { stateless: true, ..Quirks::default() });
        assert_eq!(check_fob(&fob), Ok(()), "getInfo alone cannot tell");
        assert_eq!(probe_deletion(&fob, PIN), Err(FobRefusal::DeletionNotEnforced));
        // The deleted id still answers, and still gives the same hmac.
        let cred = fob.make_resident(TRANSFER_RP_ID, b"user", PIN).unwrap();
        let salt = [7u8; 32];
        let before = fob.hmac(&cred, &salt, PIN).unwrap();
        fob.delete(&cred, PIN).unwrap();
        assert!(fob.enumerate(TRANSFER_RP_ID, PIN).unwrap().is_empty());
        assert_eq!(*fob.hmac(&cred, &salt, PIN).unwrap(), *before);
    }

    #[test]
    fn a_key_that_fakes_deletion_fails_the_probe() {
        let fob = good().with_quirks(Quirks { delete_noop: true, ..Quirks::default() });
        assert_eq!(probe_deletion(&fob, PIN), Err(FobRefusal::DeletionNotEnforced));
    }

    #[test]
    fn a_key_that_does_not_list_what_it_stores_fails_the_probe() {
        let fob = good().with_quirks(Quirks { enumerate_blind: true, ..Quirks::default() });
        assert_eq!(probe_deletion(&fob, PIN), Err(FobRefusal::DeletionNotEnforced));
        assert_eq!(fob.stored(), 0, "the throwaway credential is cleaned up");
    }

    #[test]
    fn a_key_that_ignores_cred_protect_is_refused() {
        let fob = good().with_quirks(Quirks { ignores_cred_protect: true, ..Quirks::default() });
        assert_eq!(
            probe_deletion(&fob, PIN),
            Err(FobRefusal::Failed(FobError::Unsupported("credProtect was not applied")))
        );
        let fob = good().with_info(|i| i.hmac_secret = false);
        assert!(matches!(probe_deletion(&fob, PIN), Err(FobRefusal::Failed(FobError::Unsupported(_)))));
    }

    #[test]
    fn wrong_pins_count_down_then_lock() {
        let fob = good();
        assert_eq!(
            probe_deletion(&fob, "000000"),
            Err(FobRefusal::Failed(FobError::PinInvalid))
        );
        assert_eq!(fob.retries(), MAX_PIN_RETRIES - 1);
        assert_eq!(fob.make_resident(PROBE_RP_ID, b"u", "1").unwrap_err(), FobError::PinInvalid);
        // Third wrong PIN in a row: a power cycle is needed, even for the right PIN.
        assert_eq!(fob.make_resident(PROBE_RP_ID, b"u", "2").unwrap_err(), FobError::PinAuthBlocked);
        assert_eq!(fob.make_resident(PROBE_RP_ID, b"u", PIN).unwrap_err(), FobError::PinAuthBlocked);
        fob.power_cycle();
        assert_eq!(probe_deletion(&fob, PIN), Ok(()));
        assert_eq!(fob.retries(), MAX_PIN_RETRIES, "the right PIN resets the count");
        // Eight wrong PINs in all: blocked for good.
        for n in 0..MAX_PIN_RETRIES {
            if n > 0 && n % 2 == 0 {
                fob.power_cycle();
            }
            let err = fob.enumerate(PROBE_RP_ID, "bad").unwrap_err();
            if n + 1 == MAX_PIN_RETRIES {
                assert_eq!(err, FobError::PinBlocked);
            }
        }
        fob.power_cycle();
        assert_eq!(fob.retries(), 0);
        assert_eq!(fob.make_resident(PROBE_RP_ID, b"u", PIN).unwrap_err(), FobError::PinBlocked);
        assert_eq!(fob.info().unwrap().pin_retries, Some(0));
    }

    #[test]
    fn hmac_secret_behaves_like_a_key() {
        let fob = good();
        let a = fob.make_resident(TRANSFER_RP_ID, b"user-a", PIN).unwrap();
        let b = fob.make_resident(TRANSFER_RP_ID, b"user-b", PIN).unwrap();
        let s1 = [1u8; 32];
        let s2 = [2u8; 32];
        let a1 = fob.hmac(&a, &s1, PIN).unwrap();
        assert_eq!(*fob.hmac(&a, &s1, PIN).unwrap(), *a1, "deterministic");
        assert_ne!(*fob.hmac(&a, &s2, PIN).unwrap(), *a1, "per salt");
        assert_ne!(*fob.hmac(&b, &s1, PIN).unwrap(), *a1, "per credential");
        // credProtect 3: nothing without user verification.
        assert_eq!(fob.hmac_without_uv(&a, &s1), Err(FobError::NoCredentials));
        assert_eq!(fob.enumerate(TRANSFER_RP_ID, PIN).unwrap().len(), 2);
        assert!(fob.enumerate(PROBE_RP_ID, PIN).unwrap().is_empty());
        fob.delete(&a, PIN).unwrap();
        assert_eq!(fob.hmac(&a, &s1, PIN).unwrap_err(), FobError::NoCredentials);
        assert!(!fob.assert_exists(&a, PIN).unwrap());
        assert!(fob.assert_exists(&b, PIN).unwrap());
        assert_eq!(fob.delete(&a, PIN).unwrap_err(), FobError::NoCredentials);
        // The same id under another rp does not answer.
        let other = CredentialId { rp_id: PROBE_RP_ID.into(), id: b.id.clone() };
        assert!(!fob.assert_exists(&other, PIN).unwrap());
    }

    #[test]
    fn uv_and_non_uv_secrets_differ() {
        let fob = good().with_quirks(Quirks { ignores_cred_protect: true, ..Quirks::default() });
        // make_resident refuses the key, but the credential was stored.
        let _ = fob.make_resident(TRANSFER_RP_ID, b"u", PIN);
        let cred = fob.enumerate(TRANSFER_RP_ID, PIN).unwrap().remove(0);
        let salt = [9u8; 32];
        let with_uv = fob.hmac(&cred, &salt, PIN).unwrap();
        assert_ne!(fob.hmac_without_uv(&cred, &salt).unwrap(), *with_uv);
    }

    #[test]
    fn ctap_errors_map_to_kinds() {
        let m = |s: &str| ctap::map_err(s);
        assert_eq!(m("response_status err = 0x2E CTAP2_ERR_NO_CREDENTIALS    No valid credentials provided."), FobError::NoCredentials);
        assert_eq!(m("response_status err = 0x31 CTAP2_ERR_PIN_INVALID   PIN Invalid."), FobError::PinInvalid);
        assert_eq!(m("response_status err = 0x32 CTAP2_ERR_PIN_BLOCKED PIN Blocked."), FobError::PinBlocked);
        assert_eq!(m("response_status err = 0x34 CTAP2_ERR_PIN_AUTH_BLOCKED PIN authentication, pinAuth, blocked."), FobError::PinAuthBlocked);
        assert_eq!(m("response_status err = 0x28 CTAP2_ERR_KEY_STORE_FULL    Internal key storage is full."), FobError::KeyStoreFull);
        assert_eq!(m("FIDO device not found."), FobError::NotFound);
        assert!(matches!(m("read err"), FobError::Device(_)));
    }

    /// With a real key plugged in: `cargo test -- --ignored real_key_gate`.
    /// Makes and deletes one throwaway credential (touch the key once).
    #[test]
    #[ignore]
    fn real_key_gate() {
        let fob = match ctap::CtapFob::open() {
            Ok(f) => f,
            Err(e) => {
                eprintln!("no usable key: {e:?}");
                return;
            }
        };
        let info = fob.info().unwrap();
        eprintln!("{info:?}");
        eprintln!("gate: {:?}", check_fob(&fob));
        if let Ok(pin) = std::env::var("PROXION_FOB_PIN") {
            eprintln!("probe: {:?}", probe_deletion(&fob, &pin));
        }
    }

    #[test]
    fn rp_id_hash_is_sha256() {
        let h = rp_id_hash("proxion-transfer");
        assert_eq!(h.as_slice(), Sha256::digest(b"proxion-transfer").as_slice());
    }
}
