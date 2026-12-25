//! Moving the data dir to a new machine, the app's side (D12).
//!
//! The gateway does the data work (`vault_transfer.py`); this module does
//! the security key work and builds the stdin lines it takes:
//!
//!   old machine   export-transfer <device2 KEK> <transfer KEK> <header> <out path>
//!   new machine   import-transfer <bundle path> <transfer KEK> <device2 KEK>
//!                 transfer-confirm-deleted <bundle id>
//!
//! Export: the key must pass `check_fob` and `probe_deletion`; a resident
//! credential is made for this move, the key gives an hmac-secret output
//! for a random salt (with the PIN), and the transfer KEK is derived over
//! the new header's vault id and bundle id (`transfer.rs`). Import: the
//! bundle header names the credential and salt; the key must hold that
//! credential. Confirm: the credential must be on the key, is deleted, and
//! must then be gone twice over (silent assertion and credential listing,
//! two rounds) before the confirmation is written. A lost or reset key, a
//! stateless one or a deletion that does not stick leaves the imported data
//! dir blocked: there is no other way to confirm.
//!
//! Lines are built in buffers that are wiped after use; nothing here logs.

use crate::fob::{
    check_fob, probe_deletion, CredentialId, Fob, FobError, FobRefusal, AAGUID_LEN, SALT_LEN,
    TRANSFER_RP_ID,
};
use crate::gateway_unlock::{Key, LineSink, UnlockError, VAULT_ID_LEN};
use crate::transfer::{transfer_kek, BUNDLE_ID_LEN};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use std::path::Path;
use zeroize::Zeroizing;

pub const BUNDLE_MAGIC: &[u8; 4] = b"PXMV";
pub const BUNDLE_VERSION: u8 = 1;
pub const BUNDLE_SUFFIX: &str = ".proxion-move";
/// A bundle opens for a week (user decision: a long trip by car).
pub const LIFETIME_S: u64 = 7 * 24 * 3600;
pub const PENDING_FILE: &str = "transfer-pending.json";
const MAX_HEADER_LEN: usize = 8 * 1024;
const MAX_CRED_ID_LEN: usize = 1023;
/// Rounds of "assertion says no credential, and the listing does not show it".
pub const DELETE_CHECKS: usize = 2;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TransferError {
    /// The key cannot carry a transfer.
    Refused(FobRefusal),
    Fob(FobError),
    /// The credential this transfer needs is not on the key in use.
    CredentialMissing,
    /// A deleted credential still answers or is still listed.
    DeletionNotVerified,
    Unlock(UnlockError),
    BundleUnreadable,
    BundleExpired,
    BadPath,
    NoPending,
    /// The gateway is not in the phase this step needs.
    NotReady,
    /// The gateway refused (its reason word).
    ExportFailed(String),
    ImportFailed(String),
    ConfirmFailed,
    Timeout,
}

fn refusal_code(r: &FobRefusal) -> String {
    match r {
        FobRefusal::NotFido21 => "not_fido21".into(),
        FobRefusal::NoResidentKeys => "no_resident_keys".into(),
        FobRefusal::NoPinSupport => "no_pin_support".into(),
        FobRefusal::PinNotSet => "pin_not_set".into(),
        FobRefusal::NoCredentialManagement => "no_credential_management".into(),
        FobRefusal::NoHmacSecret => "no_hmac_secret".into(),
        FobRefusal::NoCredProtect => "no_cred_protect".into(),
        FobRefusal::NoFreeSlot => "no_free_slot".into(),
        FobRefusal::DeletionNotEnforced => "deletion_not_enforced".into(),
        FobRefusal::Failed(e) => fob_code(e).into(),
    }
}

fn fob_code(e: &FobError) -> &'static str {
    match e {
        FobError::NotFound => "fob_not_found",
        FobError::MultipleKeys => "fob_multiple",
        FobError::PinInvalid => "pin_invalid",
        FobError::PinBlocked => "pin_blocked",
        FobError::PinAuthBlocked => "pin_auth_blocked",
        FobError::NoCredentials => "fob_no_credentials",
        FobError::KeyStoreFull => "fob_full",
        FobError::UvMissing => "fob_uv_missing",
        FobError::Unsupported(_) => "fob_unsupported",
        FobError::Device(_) => "fob_device",
    }
}

impl TransferError {
    /// Stable code the webview maps to a message.
    pub fn code(&self) -> String {
        match self {
            TransferError::Refused(r) => format!("fob_refused:{}", refusal_code(r)),
            TransferError::Fob(e) => fob_code(e).into(),
            TransferError::CredentialMissing => "credential_missing".into(),
            TransferError::DeletionNotVerified => "deletion_not_verified".into(),
            TransferError::Unlock(u) => u.code().into(),
            TransferError::BundleUnreadable => "bundle_unreadable".into(),
            TransferError::BundleExpired => "bundle_expired".into(),
            TransferError::BadPath => "bad_path".into(),
            TransferError::NoPending => "no_pending".into(),
            TransferError::NotReady => "not_ready".into(),
            TransferError::ExportFailed(r) => format!("export_failed:{r}"),
            TransferError::ImportFailed(r) => format!("import_failed:{r}"),
            TransferError::ConfirmFailed => "confirm_failed".into(),
            TransferError::Timeout => "timeout".into(),
        }
    }
}

impl From<FobError> for TransferError {
    fn from(e: FobError) -> Self {
        TransferError::Fob(e)
    }
}

impl From<UnlockError> for TransferError {
    fn from(e: UnlockError) -> Self {
        TransferError::Unlock(e)
    }
}

fn b64(data: &[u8]) -> Zeroizing<String> {
    Zeroizing::new(URL_SAFE_NO_PAD.encode(data))
}

fn unb64(text: &str, min: usize, max: usize) -> Option<Vec<u8>> {
    let v = URL_SAFE_NO_PAD.decode(text.as_bytes()).ok()?;
    (min..=max).contains(&v.len()).then_some(v)
}

fn fixed<const N: usize>(text: &str) -> Option<[u8; N]> {
    unb64(text, N, N).map(|v| v.try_into().expect("length checked"))
}

fn random<const N: usize>() -> Result<[u8; N], TransferError> {
    let mut out = [0u8; N];
    getrandom::getrandom(&mut out).map_err(|e| TransferError::Fob(FobError::Device(e.to_string())))?;
    Ok(out)
}

/// One stdin line from its space-separated words, in a buffer wiped on drop.
fn line(words: &[&str]) -> Zeroizing<Vec<u8>> {
    let mut out = Zeroizing::new(Vec::with_capacity(words.iter().map(|w| w.len() + 1).sum()));
    for (i, w) in words.iter().enumerate() {
        if i > 0 {
            out.push(b' ');
        }
        out.extend_from_slice(w.as_bytes());
    }
    out.push(b'\n');
    out
}

fn path_text(path: &Path) -> Result<&str, TransferError> {
    let s = path.to_str().ok_or(TransferError::BadPath)?;
    if !path.is_absolute() || s.is_empty() || s.len() > 4096 || s.contains('\0') {
        return Err(TransferError::BadPath);
    }
    Ok(s)
}

// ── The bundle header ───────────────────────────────────────────────────────

/// `transfer_bundle.BundleHeader`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BundleHeader {
    pub bundle_id: [u8; BUNDLE_ID_LEN],
    pub vault_id: [u8; VAULT_ID_LEN],
    pub rp_id: String,
    pub cred: Vec<u8>,
    pub salt: [u8; SALT_LEN],
    pub created: u64,
    pub expires: u64,
    pub aaguid: [u8; AAGUID_LEN],
}

impl BundleHeader {
    /// The canonical JSON the gateway parses (sorted keys, no spaces, ASCII).
    pub fn canonical_json(&self) -> String {
        format!(
            "{{\"aaguid\":\"{}\",\"bundle_id\":\"{}\",\"created\":{},\"cred\":\"{}\",\"expires\":{},\
             \"rp_id\":\"{}\",\"salt\":\"{}\",\"v\":1,\"vault_id\":\"{}\"}}",
            *b64(&self.aaguid),
            *b64(&self.bundle_id),
            self.created,
            *b64(&self.cred),
            self.expires,
            self.rp_id,
            *b64(&self.salt),
            *b64(&self.vault_id),
        )
    }

    pub fn bundle_id_text(&self) -> String {
        URL_SAFE_NO_PAD.encode(self.bundle_id)
    }

    pub fn credential(&self) -> CredentialId {
        CredentialId { rp_id: self.rp_id.clone(), id: self.cred.clone() }
    }
}

/// The header of a bundle file. Unauthenticated (the gateway checks it), so
/// only used to know which credential and salt to ask the key for; a header
/// for any relying party but ours is refused.
pub fn read_bundle_header(path: &Path) -> Result<BundleHeader, TransferError> {
    use std::io::Read;
    let mut f = std::fs::File::open(path).map_err(|_| TransferError::BundleUnreadable)?;
    let mut head = [0u8; 9];
    f.read_exact(&mut head).map_err(|_| TransferError::BundleUnreadable)?;
    if &head[..4] != BUNDLE_MAGIC || head[4] != BUNDLE_VERSION {
        return Err(TransferError::BundleUnreadable);
    }
    let n = u32::from_be_bytes([head[5], head[6], head[7], head[8]]) as usize;
    if n == 0 || n > MAX_HEADER_LEN {
        return Err(TransferError::BundleUnreadable);
    }
    let mut body = vec![0u8; n];
    f.read_exact(&mut body).map_err(|_| TransferError::BundleUnreadable)?;
    parse_header(&body).ok_or(TransferError::BundleUnreadable)
}

fn parse_header(body: &[u8]) -> Option<BundleHeader> {
    let doc: serde_json::Value = serde_json::from_slice(body).ok()?;
    let obj = doc.as_object()?;
    if obj.len() != 9 || obj.get("v")?.as_u64()? != 1 {
        return None;
    }
    let s = |k: &str| obj.get(k).and_then(|v| v.as_str());
    let aaguid: [u8; AAGUID_LEN] = fixed(s("aaguid")?)?;
    let h = BundleHeader {
        bundle_id: fixed(s("bundle_id")?)?,
        vault_id: fixed(s("vault_id")?)?,
        rp_id: s("rp_id")?.to_string(),
        cred: unb64(s("cred")?, 1, MAX_CRED_ID_LEN)?,
        salt: fixed(s("salt")?)?,
        created: obj.get("created")?.as_u64()?,
        expires: obj.get("expires")?.as_u64()?,
        aaguid,
    };
    let ok = h.rp_id == TRANSFER_RP_ID && h.created < h.expires && h.expires <= h.created + LIFETIME_S;
    // One encoding only, as the gateway requires.
    (ok && h.canonical_json().as_bytes() == body).then_some(h)
}

// ── Old machine: export ─────────────────────────────────────────────────────

/// What `prepare_export` made: the credential (deleted again if the export
/// does not go through), the bundle id and the line to send.
pub struct ExportPrepared {
    pub cred: CredentialId,
    pub header: BundleHeader,
    pub line: Zeroizing<Vec<u8>>,
}

/// Check the key, make the transfer credential, derive the transfer KEK and
/// build the `export-transfer` line. `device2_kek` is the live vault's KEK
/// (App Lock and keychain), `vault_id` its id. On failure after the
/// credential was made, the credential is deleted again.
pub fn prepare_export(
    fob: &dyn Fob,
    pin: &str,
    vault_id: &[u8; VAULT_ID_LEN],
    device2_kek: &Key,
    now: u64,
    out_path: &Path,
) -> Result<ExportPrepared, TransferError> {
    let out = path_text(out_path)?;
    if !out.ends_with(BUNDLE_SUFFIX) {
        return Err(TransferError::BadPath);
    }
    check_fob(fob).map_err(TransferError::Refused)?;
    probe_deletion(fob, pin).map_err(TransferError::Refused)?;
    let info = fob.info()?;
    let aaguid: [u8; AAGUID_LEN] = info.aaguid.as_slice().try_into().unwrap_or([0u8; AAGUID_LEN]);
    let bundle_id: [u8; BUNDLE_ID_LEN] = random()?;
    let salt: [u8; SALT_LEN] = random()?;
    let handle: [u8; 16] = random()?;
    let cred = fob.make_resident(TRANSFER_RP_ID, &handle, pin)?;
    let header = BundleHeader {
        bundle_id,
        vault_id: *vault_id,
        rp_id: TRANSFER_RP_ID.to_string(),
        cred: cred.id.clone(),
        salt,
        created: now,
        expires: now + LIFETIME_S,
        aaguid,
    };
    let hmac = match fob.hmac(&cred, &salt, pin) {
        Ok(h) => h,
        Err(e) => {
            let _ = fob.delete(&cred, pin);
            return Err(e.into());
        }
    };
    let kek = transfer_kek(&hmac, vault_id, &bundle_id);
    drop(hmac);
    let (d2, tk, hdr) = (b64(&device2_kek[..]), b64(&kek[..]), b64(header.canonical_json().as_bytes()));
    let out_b64 = b64(out.as_bytes());
    let line = line(&["export-transfer", &d2, &tk, &hdr, &out_b64]);
    Ok(ExportPrepared { cred, header, line })
}

/// The export did not go through: delete the credential it made (best effort).
pub fn abort_export(fob: &dyn Fob, cred: &CredentialId, pin: &str) {
    let _ = fob.delete(cred, pin);
}

// ── New machine: import ─────────────────────────────────────────────────────

pub struct ImportPrepared {
    pub header: BundleHeader,
    pub line: Zeroizing<Vec<u8>>,
}

/// Read the bundle header, check the key holds its credential, derive the
/// transfer KEK and build the `import-transfer` line. `device2_kek` is the
/// new vault's KEK over the vault id the gateway announced.
pub fn prepare_import(
    fob: &dyn Fob,
    pin: &str,
    bundle_path: &Path,
    device2_kek: &Key,
    now: u64,
) -> Result<ImportPrepared, TransferError> {
    let path = path_text(bundle_path)?;
    let header = read_bundle_header(bundle_path)?;
    if now >= header.expires {
        return Err(TransferError::BundleExpired);
    }
    check_fob(fob).map_err(TransferError::Refused)?;
    probe_deletion(fob, pin).map_err(TransferError::Refused)?;
    let cred = header.credential();
    if !fob.assert_exists(&cred, pin)? {
        return Err(TransferError::CredentialMissing);
    }
    let hmac = fob.hmac(&cred, &header.salt, pin).map_err(|e| match e {
        FobError::NoCredentials => TransferError::CredentialMissing,
        other => other.into(),
    })?;
    let kek = transfer_kek(&hmac, &header.vault_id, &header.bundle_id);
    drop(hmac);
    let (p, tk, d2) = (b64(path.as_bytes()), b64(&kek[..]), b64(&device2_kek[..]));
    let line = line(&["import-transfer", &p, &tk, &d2]);
    Ok(ImportPrepared { header, line })
}

// ── New machine: deleting the credential ────────────────────────────────────

/// What `transfer-pending.json` names.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Pending {
    pub bundle_id: String,
    pub cred: CredentialId,
}

pub fn read_pending(data_dir: &Path) -> Result<Pending, TransferError> {
    let raw = std::fs::read(data_dir.join(PENDING_FILE)).map_err(|_| TransferError::NoPending)?;
    if raw.len() > 64 * 1024 {
        return Err(TransferError::NoPending);
    }
    let doc: serde_json::Value = serde_json::from_slice(&raw).map_err(|_| TransferError::NoPending)?;
    let s = |k: &str| doc.get(k).and_then(|v| v.as_str());
    let bundle_id = s("bundle_id").filter(|b| fixed::<BUNDLE_ID_LEN>(b).is_some());
    let cred = s("cred").and_then(|c| unb64(c, 1, MAX_CRED_ID_LEN));
    match (bundle_id, cred, s("rp_id")) {
        (Some(b), Some(id), Some(rp)) if rp == TRANSFER_RP_ID => Ok(Pending {
            bundle_id: b.to_string(),
            cred: CredentialId { rp_id: rp.to_string(), id },
        }),
        _ => Err(TransferError::NoPending),
    }
}

/// Delete the transfer credential and prove it is gone. Returns the
/// confirmation line; nothing is returned unless the credential was on this
/// key first and is then gone in `DELETE_CHECKS` rounds of checks.
pub fn verify_deleted(fob: &dyn Fob, pin: &str, pending: &Pending) -> Result<Zeroizing<Vec<u8>>, TransferError> {
    // A key without the credential proves nothing: it may be another key, or
    // one that was reset. The import then stays blocked.
    if !fob.assert_exists(&pending.cred, pin)? {
        return Err(TransferError::CredentialMissing);
    }
    match fob.delete(&pending.cred, pin) {
        Ok(()) => {}
        Err(FobError::NoCredentials) => return Err(TransferError::DeletionNotVerified),
        Err(e) => return Err(e.into()),
    }
    for _ in 0..DELETE_CHECKS {
        if fob.assert_exists(&pending.cred, pin)? {
            return Err(TransferError::DeletionNotVerified);
        }
        if fob.enumerate(&pending.cred.rp_id, pin)?.contains(&pending.cred) {
            return Err(TransferError::DeletionNotVerified);
        }
    }
    Ok(line(&["transfer-confirm-deleted", &pending.bundle_id]))
}

/// `verify_deleted`, then write the confirmation to the gateway.
pub fn confirm_deleted(
    fob: &dyn Fob,
    pin: &str,
    pending: &Pending,
    sink: &mut dyn LineSink,
) -> Result<(), TransferError> {
    let line = verify_deleted(fob, pin, pending)?;
    sink.send(&line)?;
    Ok(())
}

/// Seconds since the epoch.
pub fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

// ── Tests ───────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gateway_unlock::KEY_LEN;
    use crate::fob::fake::{FakeFob, Quirks, MAX_PIN_RETRIES};
    use crate::gateway_unlock::tests::{FakeSink, FakeStore};
    use crate::gateway_unlock::{
        existing_device2_kek, init_device2_kek, parse_status_line, LockState, Phase, StatusLine,
        VAULT_FILE,
    };

    const PIN: &str = "123456";
    const NOW: u64 = 1_800_000_000;

    fn tmp(tag: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("proxion-transfer-flow-{tag}-{}", std::process::id()));
        std::fs::remove_dir_all(&d).ok();
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn words(line: &[u8]) -> Vec<String> {
        let s = std::str::from_utf8(line).unwrap();
        assert!(s.ends_with('\n') && !s[..s.len() - 1].contains('\n'));
        s.trim_end().split(' ').map(str::to_string).collect()
    }

    /// The gateway side of a move, enough for the tests: writes a bundle file
    /// with the header from an export line and keeps what it was sent.
    fn write_bundle(dir: &Path, header_b64: &str) -> std::path::PathBuf {
        let header = URL_SAFE_NO_PAD.decode(header_b64).unwrap();
        let path = dir.join("moved.proxion-move");
        let mut raw = Vec::new();
        raw.extend_from_slice(BUNDLE_MAGIC);
        raw.push(BUNDLE_VERSION);
        raw.extend_from_slice(&(header.len() as u32).to_be_bytes());
        raw.extend_from_slice(&header);
        raw.extend_from_slice(&[0u8; 64]);
        std::fs::write(&path, raw).unwrap();
        path
    }

    fn write_pending(dir: &Path, header: &BundleHeader) {
        let doc = serde_json::json!({
            "bundle_id": header.bundle_id_text(),
            "cred": URL_SAFE_NO_PAD.encode(&header.cred),
            "rp_id": header.rp_id,
            "v": 1,
        });
        std::fs::write(dir.join(PENDING_FILE), doc.to_string()).unwrap();
    }

    struct Moved {
        header: BundleHeader,
        export_kek: [u8; 32],
        bundle: std::path::PathBuf,
    }

    /// Export with `fob`: the line's transfer KEK, the header and a bundle file.
    fn export(fob: &FakeFob, dir: &Path) -> Moved {
        let d2 = Zeroizing::new([7u8; 32]);
        let out = dir.join("moved.proxion-move");
        let prep = prepare_export(fob, PIN, &[3u8; 16], &d2, NOW, &out).unwrap();
        let w = words(&prep.line);
        assert_eq!(w.len(), 5);
        assert_eq!(w[0], "export-transfer");
        assert_eq!(w[1], URL_SAFE_NO_PAD.encode([7u8; 32]));
        assert_eq!(URL_SAFE_NO_PAD.decode(&w[4]).unwrap(), out.to_str().unwrap().as_bytes());
        let export_kek: [u8; 32] = URL_SAFE_NO_PAD.decode(&w[2]).unwrap().try_into().unwrap();
        let bundle = write_bundle(dir, &w[3]);
        Moved { header: prep.header, export_kek, bundle }
    }

    #[test]
    fn header_json_is_what_the_gateway_writes() {
        // gateway_vault._canonical(transfer_bundle.BundleHeader(...).to_json())
        let h = BundleHeader {
            bundle_id: core::array::from_fn(|i| i as u8),
            vault_id: core::array::from_fn(|i| 16 + i as u8),
            rp_id: TRANSFER_RP_ID.into(),
            cred: vec![0x5a; 40],
            salt: core::array::from_fn(|i| 32 + i as u8),
            created: 1_800_000_000,
            expires: 1_800_000_000 + LIFETIME_S,
            aaguid: core::array::from_fn(|i| 64 + i as u8),
        };
        let want = r#"{"aaguid":"QEFCQ0RFRkdISUpLTE1OTw","bundle_id":"AAECAwQFBgcICQoLDA0ODw","created":1800000000,"cred":"WlpaWlpaWlpaWlpaWlpaWlpaWlpaWlpaWlpaWlpaWlpaWlpaWlpaWg","expires":1800604800,"rp_id":"proxion-transfer","salt":"ICEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj8","v":1,"vault_id":"EBESExQVFhcYGRobHB0eHw"}"#;
        assert_eq!(h.canonical_json(), want);
        assert_eq!(parse_header(want.as_bytes()), Some(h.clone()));
        // Another relying party, spacing or a long lifetime: refused.
        assert!(parse_header(want.replace("proxion-transfer", "example.com").as_bytes()).is_none());
        assert!(parse_header(want.replace(",\"v\"", ", \"v\"").as_bytes()).is_none());
        assert!(parse_header(want.replace("1800604800", "1800604801").as_bytes()).is_none());
    }

    #[test]
    fn export_then_import_give_the_same_transfer_kek() {
        let d = tmp("roundtrip");
        let fob = FakeFob::new();
        let moved = export(&fob, &d);
        assert_eq!(fob.stored(), 1, "the transfer credential, the probe left nothing");
        assert_eq!(moved.header.created, NOW);
        assert_eq!(moved.header.expires, NOW + LIFETIME_S);
        assert_eq!(moved.header.aaguid.to_vec(), fob.info.aaguid);

        let d2_new = Zeroizing::new([9u8; 32]);
        let prep = prepare_import(&fob, PIN, &moved.bundle, &d2_new, NOW + 60).unwrap();
        let w = words(&prep.line);
        assert_eq!(w[0], "import-transfer");
        assert_eq!(URL_SAFE_NO_PAD.decode(&w[1]).unwrap(), moved.bundle.to_str().unwrap().as_bytes());
        assert_eq!(URL_SAFE_NO_PAD.decode(&w[2]).unwrap(), moved.export_kek.to_vec());
        assert_eq!(w[3], URL_SAFE_NO_PAD.encode([9u8; 32]));
        assert_eq!(prep.header, moved.header);
        std::fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn confirm_deletes_and_checks_twice_before_writing() {
        let d = tmp("confirm");
        let fob = FakeFob::new();
        let moved = export(&fob, &d);
        write_pending(&d, &moved.header);
        let pending = read_pending(&d).unwrap();
        assert_eq!(pending.bundle_id, moved.header.bundle_id_text());
        let mut sink = FakeSink::default();
        confirm_deleted(&fob, PIN, &pending, &mut sink).unwrap();
        assert_eq!(fob.stored(), 0);
        assert_eq!(sink.0, vec![format!("transfer-confirm-deleted {}\n", pending.bundle_id).into_bytes()]);
        // The credential is gone: the bundle cannot be opened again, and a
        // second confirmation cannot be produced from this key.
        assert_eq!(
            prepare_import(&fob, PIN, &moved.bundle, &Zeroizing::new([9u8; 32]), NOW).err(),
            Some(TransferError::CredentialMissing)
        );
        let mut again = FakeSink::default();
        assert_eq!(confirm_deleted(&fob, PIN, &pending, &mut again), Err(TransferError::CredentialMissing));
        assert!(again.0.is_empty());
        std::fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn a_lost_key_can_never_confirm() {
        let d = tmp("lost");
        let fob = FakeFob::new();
        let moved = export(&fob, &d);
        write_pending(&d, &moved.header);
        let pending = read_pending(&d).unwrap();
        // Another key (the original was lost) or the same key after a reset.
        let other = FakeFob::new();
        let mut sink = FakeSink::default();
        assert_eq!(confirm_deleted(&other, PIN, &pending, &mut sink), Err(TransferError::CredentialMissing));
        assert!(sink.0.is_empty(), "nothing confirms: the import stays blocked");
        // No key at all.
        struct NoKey;
        impl Fob for NoKey {
            fn info(&self) -> Result<crate::fob::FobInfo, FobError> { Err(FobError::NotFound) }
            fn make_resident(&self, _: &str, _: &[u8], _: &str) -> Result<CredentialId, FobError> { Err(FobError::NotFound) }
            fn hmac(&self, _: &CredentialId, _: &[u8; 32], _: &str) -> Result<crate::fob::HmacOutput, FobError> { Err(FobError::NotFound) }
            fn delete(&self, _: &CredentialId, _: &str) -> Result<(), FobError> { Err(FobError::NotFound) }
            fn enumerate(&self, _: &str, _: &str) -> Result<Vec<CredentialId>, FobError> { Err(FobError::NotFound) }
            fn assert_exists(&self, _: &CredentialId, _: &str) -> Result<bool, FobError> { Err(FobError::NotFound) }
        }
        assert_eq!(confirm_deleted(&NoKey, PIN, &pending, &mut sink), Err(TransferError::Fob(FobError::NotFound)));
        assert!(sink.0.is_empty());
        assert_eq!(fob.stored(), 1, "the credential is still on the lost key");
        std::fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn a_deletion_that_does_not_stick_is_refused() {
        let d = tmp("nostick");
        let fob = FakeFob::new();
        let moved = export(&fob, &d);
        write_pending(&d, &moved.header);
        let pending = read_pending(&d).unwrap();
        // The key starts to report deletions it does not do.
        let noop = FakeFob::new().with_quirks(Quirks { delete_noop: true, ..Quirks::default() });
        let cred = noop.make_resident(TRANSFER_RP_ID, b"user", PIN).unwrap();
        let pending_noop = Pending { bundle_id: pending.bundle_id.clone(), cred };
        let mut sink = FakeSink::default();
        assert_eq!(confirm_deleted(&noop, PIN, &pending_noop, &mut sink), Err(TransferError::DeletionNotVerified));
        // Deleted from the list, still answering (stateless ids).
        let stateless = FakeFob::new().with_quirks(Quirks { stateless: true, ..Quirks::default() });
        let cred = stateless.make_resident(TRANSFER_RP_ID, b"user", PIN).unwrap();
        let pending_sl = Pending { bundle_id: pending.bundle_id.clone(), cred };
        assert_eq!(confirm_deleted(&stateless, PIN, &pending_sl, &mut sink), Err(TransferError::DeletionNotVerified));
        assert!(sink.0.is_empty());
        std::fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn a_stateless_key_is_refused_for_export_and_import() {
        let d = tmp("stateless");
        let stateless = FakeFob::new().with_quirks(Quirks { stateless: true, ..Quirks::default() });
        let out = d.join("moved.proxion-move");
        assert_eq!(
            prepare_export(&stateless, PIN, &[3; 16], &Zeroizing::new([7; 32]), NOW, &out).err(),
            Some(TransferError::Refused(FobRefusal::DeletionNotEnforced))
        );
        assert_eq!(stateless.stored(), 0, "no transfer credential was made");
        let moved = export(&FakeFob::new(), &d);
        assert_eq!(
            prepare_import(&stateless, PIN, &moved.bundle, &Zeroizing::new([9; 32]), NOW).err(),
            Some(TransferError::Refused(FobRefusal::DeletionNotEnforced))
        );
        let no_mgmt = FakeFob::new().with_info(|i| {
            i.cred_mgmt = false;
            i.cred_mgmt_preview = false;
        });
        assert_eq!(
            prepare_export(&no_mgmt, PIN, &[3; 16], &Zeroizing::new([7; 32]), NOW, &out).err(),
            Some(TransferError::Refused(FobRefusal::NoCredentialManagement))
        );
        std::fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn pin_lockout_stops_every_step_and_confirms_nothing() {
        let d = tmp("pin");
        let fob = FakeFob::new();
        let moved = export(&fob, &d);
        write_pending(&d, &moved.header);
        let pending = read_pending(&d).unwrap();
        let mut sink = FakeSink::default();
        assert_eq!(confirm_deleted(&fob, "000000", &pending, &mut sink), Err(TransferError::Fob(FobError::PinInvalid)));
        assert_eq!(confirm_deleted(&fob, "111111", &pending, &mut sink), Err(TransferError::Fob(FobError::PinInvalid)));
        assert_eq!(confirm_deleted(&fob, "222222", &pending, &mut sink), Err(TransferError::Fob(FobError::PinAuthBlocked)));
        // Even the right PIN needs a power cycle now.
        assert_eq!(confirm_deleted(&fob, PIN, &pending, &mut sink), Err(TransferError::Fob(FobError::PinAuthBlocked)));
        assert!(sink.0.is_empty());
        // Blocked for good: the key needs a reset, which loses the credential.
        for _ in 0..MAX_PIN_RETRIES {
            fob.power_cycle();
            let _ = fob.assert_exists(&pending.cred, "bad");
        }
        fob.power_cycle();
        assert_eq!(confirm_deleted(&fob, PIN, &pending, &mut sink), Err(TransferError::Fob(FobError::PinBlocked)));
        assert_eq!(
            prepare_export(&fob, PIN, &[3; 16], &Zeroizing::new([7; 32]), NOW, &d.join("x.proxion-move")).err(),
            Some(TransferError::Refused(FobRefusal::Failed(FobError::PinBlocked)))
        );
        assert!(sink.0.is_empty());
        assert_eq!(fob.stored(), 1);
        std::fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn bundles_that_do_not_fit_are_refused_before_the_key() {
        let d = tmp("bundles");
        let fob = FakeFob::new();
        let moved = export(&fob, &d);
        let d2 = Zeroizing::new([9u8; 32]);
        assert_eq!(
            prepare_import(&fob, PIN, &moved.bundle, &d2, moved.header.expires).err(),
            Some(TransferError::BundleExpired)
        );
        assert_eq!(
            prepare_import(&fob, PIN, &d.join("missing.proxion-move"), &d2, NOW).err(),
            Some(TransferError::BundleUnreadable)
        );
        let junk = d.join("junk.proxion-move");
        std::fs::write(&junk, b"PXMV\x01\x00\x00\x00\x02{}").unwrap();
        assert_eq!(prepare_import(&fob, PIN, &junk, &d2, NOW).err(), Some(TransferError::BundleUnreadable));
        assert_eq!(
            prepare_import(&fob, PIN, Path::new("relative.proxion-move"), &d2, NOW).err(),
            Some(TransferError::BadPath)
        );
        assert_eq!(
            prepare_export(&fob, PIN, &[3; 16], &Zeroizing::new([7; 32]), NOW, &d.join("x.zip")).err(),
            Some(TransferError::BadPath)
        );
        std::fs::remove_dir_all(&d).ok();
    }

    /// A key whose hmac-secret step fails after the credential was made.
    struct NoHmac(FakeFob);
    impl Fob for NoHmac {
        fn info(&self) -> Result<crate::fob::FobInfo, FobError> { self.0.info() }
        fn make_resident(&self, rp: &str, u: &[u8], pin: &str) -> Result<CredentialId, FobError> { self.0.make_resident(rp, u, pin) }
        fn hmac(&self, _: &CredentialId, _: &[u8; 32], _: &str) -> Result<crate::fob::HmacOutput, FobError> {
            Err(FobError::Unsupported("no hmac-secret output"))
        }
        fn delete(&self, c: &CredentialId, pin: &str) -> Result<(), FobError> { self.0.delete(c, pin) }
        fn enumerate(&self, rp: &str, pin: &str) -> Result<Vec<CredentialId>, FobError> { self.0.enumerate(rp, pin) }
        fn assert_exists(&self, c: &CredentialId, pin: &str) -> Result<bool, FobError> { self.0.assert_exists(c, pin) }
    }

    #[test]
    fn a_failed_export_leaves_no_credential() {
        let d = tmp("hmacfail");
        let fob = NoHmac(FakeFob::new());
        let out = d.join("m.proxion-move");
        assert_eq!(
            prepare_export(&fob, PIN, &[3; 16], &Zeroizing::new([7; 32]), NOW, &out).err(),
            Some(TransferError::Fob(FobError::Unsupported("no hmac-secret output")))
        );
        assert_eq!(fob.0.stored(), 0);
        // And after the gateway refused the export, abort_export deletes it.
        let good = FakeFob::new();
        let moved = export(&good, &d);
        abort_export(&good, &moved.header.credential(), PIN);
        assert_eq!(good.stored(), 0);
        std::fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn pending_file_is_read_strictly() {
        let d = tmp("pending");
        assert_eq!(read_pending(&d), Err(TransferError::NoPending));
        std::fs::write(d.join(PENDING_FILE), "{broken").unwrap();
        assert_eq!(read_pending(&d), Err(TransferError::NoPending));
        let bid = URL_SAFE_NO_PAD.encode([1u8; 16]);
        let doc = format!(r#"{{"bundle_id":"{bid}","cred":"AQID","rp_id":"example.com","v":1}}"#);
        std::fs::write(d.join(PENDING_FILE), doc).unwrap();
        assert_eq!(read_pending(&d), Err(TransferError::NoPending), "only our relying party");
        let doc = format!(r#"{{"bundle_id":"{bid}","cred":"AQID","rp_id":"proxion-transfer","v":1}}"#);
        std::fs::write(d.join(PENDING_FILE), doc).unwrap();
        assert_eq!(read_pending(&d).unwrap().cred.id, vec![1, 2, 3]);
        std::fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn transfer_status_lines_drive_the_phase() {
        let bid = URL_SAFE_NO_PAD.encode([1u8; 16]);
        assert_eq!(parse_status_line("PROXION_IMPORTING"), Some(StatusLine::Importing));
        assert_eq!(parse_status_line(&format!("PROXION_IMPORTED {bid}")), Some(StatusLine::Imported(bid.clone())));
        assert_eq!(parse_status_line("PROXION_IMPORT_FAILED bundle"), Some(StatusLine::ImportFailed("bundle".into())));
        assert_eq!(parse_status_line(&format!("PROXION_EXPORTED {bid}")), Some(StatusLine::Exported(bid.clone())));
        assert_eq!(parse_status_line("PROXION_EXPORT_FAILED wrong_key"), Some(StatusLine::ExportFailed("wrong_key".into())));
        assert_eq!(parse_status_line("PROXION_TRANSFER_CONFIRMED"), Some(StatusLine::TransferConfirmed));
        assert_eq!(parse_status_line("PROXION_TRANSFER_CONFIRM_FAILED"), Some(StatusLine::TransferConfirmFailed));
        assert_eq!(parse_status_line("PROXION_EXPORT_FAILED a b"), None);
        assert_eq!(parse_status_line("PROXION_EXPORT_FAILED <script>"), None);
        assert_eq!(parse_status_line("PROXION_TRANSFER_PENDING"), None);

        let mut st = LockState::default();
        let init = Phase::LockedInit(Some("QEFCQ0RFRkdISUpLTE1OTw".into()));
        st.phase = Phase::Unlocking(Box::new(init.clone()));
        st.apply(&StatusLine::Importing);
        st.apply(&StatusLine::ImportFailed("bundle".into()));
        assert_eq!(st.phase, init, "a refused import returns to LOCKED init");
        assert_eq!(st.last_transfer, Some(StatusLine::ImportFailed("bundle".into())));
        st.phase = Phase::Unlocking(Box::new(init));
        st.apply(&StatusLine::Imported(bid.clone()));
        st.apply(&StatusLine::TransferPending(bid.clone()));
        assert_eq!(st.phase, Phase::TransferPending(bid.clone()));
        assert!(!st.phase.is_locked(), "no automatic unlock while pending");
        assert_eq!(st.phase.name(), "transfer_pending");
        st.apply(&StatusLine::TransferConfirmed);
        st.apply(&StatusLine::Ready);
        assert_eq!(st.phase, Phase::Ready);
    }

    #[test]
    fn device2_keks_for_init_and_for_the_live_vault() {
        let d = tmp("d2");
        let store = FakeStore::new(None);
        let id = "QEFCQ0RFRkdISUpLTE1OTw";
        let k = init_device2_kek(Some(id), &[1; 32], &store).unwrap();
        assert!(store.value.borrow().is_some());
        std::fs::write(d.join(VAULT_FILE), format!(r#"{{"vault_id":"{id}"}}"#)).unwrap();
        let (k2, vid) = existing_device2_kek(&[1; 32], &d, &store).unwrap();
        assert_eq!(*k, *k2);
        assert_eq!(vid.to_vec(), URL_SAFE_NO_PAD.decode(id).unwrap());
        assert_eq!(init_device2_kek(None, &[1; 32], &store).err(), Some(UnlockError::InitNeedsVaultId));
        std::fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn lines_never_carry_secrets_in_the_clear() {
        let d = tmp("lines");
        let fob = FakeFob::new();
        let d2 = Zeroizing::new([0xabu8; 32]);
        let prep = prepare_export(&fob, PIN, &[3; 16], &d2, NOW, &d.join("m.proxion-move")).unwrap();
        let text = String::from_utf8(prep.line.to_vec()).unwrap();
        assert!(!text.contains(PIN));
        assert_eq!(words(&prep.line)[1].len(), (KEY_LEN * 4).div_ceil(3));
        std::fs::remove_dir_all(&d).ok();
    }
}
