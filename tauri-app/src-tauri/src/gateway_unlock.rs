//! Unlocking the gateway sidecar's vault from the desktop app.
//!
//! The sidecar starts locked (PROXION_REQUIRE_VAULT=1) and prints a status
//! line; it opens only with a `device2` key encryption key written to its
//! stdin. That KEK needs two factors:
//!
//!   app_lock_kek   32 bytes the webview derives from its App Lock data key
//!   device_secret  32 random bytes kept in the OS keychain, never in a file
//!
//!   KEK = HKDF-SHA-384(ikm = app_lock_kek || device_secret,
//!                      salt = vault_id (16 bytes), info = "proxion-gateway-kek-v1")
//!
//! which is `gateway_vault.derive_device2_kek` byte for byte (the tests hold a
//! vector produced by that Python function). The vault id comes from
//! gateway-vault.json once the vault exists; for the first start the gateway
//! has to announce the id it will use on its `PROXION_GATEWAY_LOCKED init`
//! line, because the slot KEK is bound to it.
//!
//! Everything here is pure or works through the `SecretStore` and `LineSink`
//! traits, so the tests run without a keychain or a real sidecar.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use hkdf::Hkdf;
use sha2::Sha384;
use std::path::Path;
use zeroize::{Zeroize, Zeroizing};

pub const KEY_LEN: usize = 32;
pub const VAULT_ID_LEN: usize = 16;
pub const KEK_INFO: &[u8] = b"proxion-gateway-kek-v1";
pub const VAULT_FILE: &str = "gateway-vault.json";
const MAX_VAULT_BYTES: u64 = 64 * 1024;

pub type Key = Zeroizing<[u8; KEY_LEN]>;

// ── Status lines ────────────────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StatusLine {
    /// A vault exists: send `unlock-kek`.
    Locked,
    /// No vault yet: send `init-kek`. Carries the vault id the gateway will
    /// create the vault with, when it says so.
    LockedInit(Option<String>),
    UnlockFailed,
    /// An init is converting an unvaulted data dir; can take a long time.
    Migrating,
    Migrated,
    /// Full-disk encryption is clearly off on the data dir's volume.
    FdeOff,
    Ready,
    SpoolDrained(u64),
    // Moving the data dir (transfer_flow.rs, vault_transfer.py).
    Importing,
    Imported(String),
    ImportFailed(String),
    TransferPending(String),
    TransferConfirmed,
    TransferConfirmFailed,
    Exported(String),
    ExportFailed(String),
    /// The locked-delivery key was swapped on disk while the gateway was
    /// locked; this many deliveries were set aside unread.
    SpoolTampered(u64),
}

impl StatusLine {
    /// A line about a data dir move, which the transfer commands wait for.
    pub fn is_transfer(&self) -> bool {
        matches!(
            self,
            StatusLine::Importing
                | StatusLine::Imported(_)
                | StatusLine::ImportFailed(_)
                | StatusLine::TransferPending(_)
                | StatusLine::TransferConfirmed
                | StatusLine::TransferConfirmFailed
                | StatusLine::Exported(_)
                | StatusLine::ExportFailed(_)
        )
    }
}

/// A word the gateway puts after a transfer status line: a b64u bundle id
/// or a reason, never anything long or odd.
fn status_word(w: &str) -> Option<String> {
    let ok = !w.is_empty()
        && w.len() <= 64
        && w.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    ok.then(|| w.to_string())
}

pub fn parse_status_line(line: &str) -> Option<StatusLine> {
    let t = line.trim();
    if t.contains("PROXION_GATEWAY_READY") {
        return Some(StatusLine::Ready);
    }
    let mut parts = t.split_whitespace();
    let head = parts.next()?;
    let rest: Vec<&str> = parts.collect();
    match (head, rest.as_slice()) {
        ("PROXION_GATEWAY_LOCKED", []) => Some(StatusLine::Locked),
        ("PROXION_GATEWAY_LOCKED", ["init"]) => Some(StatusLine::LockedInit(None)),
        ("PROXION_GATEWAY_LOCKED", ["init", id]) => {
            decode_vault_id(id).map(|_| StatusLine::LockedInit(Some((*id).to_string())))
        }
        ("PROXION_UNLOCK_FAILED", []) => Some(StatusLine::UnlockFailed),
        ("PROXION_MIGRATING", []) => Some(StatusLine::Migrating),
        ("PROXION_MIGRATED", []) => Some(StatusLine::Migrated),
        ("PROXION_FDE_OFF", []) => Some(StatusLine::FdeOff),
        ("PROXION_SPOOL_DRAINED", [n]) => n.parse().ok().map(StatusLine::SpoolDrained),
        ("PROXION_IMPORTING", []) => Some(StatusLine::Importing),
        ("PROXION_IMPORTED", [w]) => status_word(w).map(StatusLine::Imported),
        ("PROXION_IMPORT_FAILED", [w]) => status_word(w).map(StatusLine::ImportFailed),
        ("PROXION_TRANSFER_PENDING", [w]) => status_word(w).map(StatusLine::TransferPending),
        ("PROXION_TRANSFER_CONFIRMED", []) => Some(StatusLine::TransferConfirmed),
        ("PROXION_TRANSFER_CONFIRM_FAILED", []) => Some(StatusLine::TransferConfirmFailed),
        ("PROXION_EXPORTED", [w]) => status_word(w).map(StatusLine::Exported),
        ("PROXION_EXPORT_FAILED", [w]) => status_word(w).map(StatusLine::ExportFailed),
        ("PROXION_SPOOL_TAMPERED", [n]) => n.parse().ok().map(StatusLine::SpoolTampered),
        _ => None,
    }
}

// ── Phase tracking ──────────────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Phase {
    /// Spawned, no status line yet.
    Starting,
    Locked,
    LockedInit(Option<String>),
    /// A command was written; waiting for READY or UNLOCK_FAILED. Holds the
    /// locked phase it was sent from (the gateway does not repeat it).
    Unlocking(Box<Phase>),
    Migrating,
    /// An imported data dir waits until the transfer credential is deleted
    /// from the security key (`transfer_confirm_deleted`). Holds the bundle id.
    TransferPending(String),
    Ready,
    Stopped,
}

impl Phase {
    pub fn name(&self) -> &'static str {
        match self {
            Phase::Starting => "starting",
            Phase::Locked => "locked",
            Phase::LockedInit(_) => "locked_init",
            Phase::Unlocking(_) => "unlocking",
            Phase::Migrating => "migrating",
            Phase::TransferPending(_) => "transfer_pending",
            Phase::Ready => "ready",
            Phase::Stopped => "stopped",
        }
    }
    pub fn is_locked(&self) -> bool {
        matches!(self, Phase::Locked | Phase::LockedInit(_))
    }
}

/// The app's view of the sidecar's lock state.
pub struct LockState {
    pub phase: Phase,
    /// Consecutive UNLOCK_FAILED lines since the last READY.
    pub failures: u64,
    /// The webview's App Lock KEK, kept while the app runs so a sidecar that
    /// is restarted after a crash opens again without the user. The gateway
    /// itself stays unlocked when the UI relocks, so this exposes nothing the
    /// running gateway does not already hold. Dropped (and wiped) after a
    /// failed attempt so a wrong key is not retried in a loop.
    pub app_lock_kek: Option<Key>,
    pub fde_off: bool,
    /// The last data dir move status line, for the transfer commands.
    pub last_transfer: Option<StatusLine>,
    /// Deliveries set aside unread because the locked-delivery key was swapped.
    pub spool_tampered: Option<u64>,
}

impl Default for LockState {
    fn default() -> Self {
        LockState {
            phase: Phase::Starting,
            failures: 0,
            app_lock_kek: None,
            fde_off: false,
            last_transfer: None,
            spool_tampered: None,
        }
    }
}

impl LockState {
    /// Apply one status line. Returns true when the phase changed.
    pub fn apply(&mut self, line: &StatusLine) -> bool {
        let before = self.phase.clone();
        match line {
            StatusLine::Locked => self.phase = Phase::Locked,
            StatusLine::LockedInit(id) => self.phase = Phase::LockedInit(id.clone()),
            StatusLine::UnlockFailed => {
                self.failures += 1;
                self.app_lock_kek = None;
                // Back to the locked phase the attempt started from.
                if let Phase::Unlocking(from) = &self.phase {
                    self.phase = (**from).clone();
                }
            }
            StatusLine::Migrating => self.phase = Phase::Migrating,
            StatusLine::FdeOff => self.fde_off = true,
            StatusLine::SpoolTampered(n) => self.spool_tampered = Some(*n),
            StatusLine::Ready => {
                self.phase = Phase::Ready;
                self.failures = 0;
            }
            StatusLine::Migrated | StatusLine::SpoolDrained(_) => {}
            StatusLine::ImportFailed(_) => {
                // Back to LOCKED init: the gateway does not announce it again.
                if let Phase::Unlocking(from) = &self.phase {
                    self.phase = (**from).clone();
                }
            }
            StatusLine::TransferPending(id) => self.phase = Phase::TransferPending(id.clone()),
            StatusLine::Importing
            | StatusLine::Imported(_)
            | StatusLine::TransferConfirmed
            | StatusLine::TransferConfirmFailed
            | StatusLine::Exported(_)
            | StatusLine::ExportFailed(_) => {}
        }
        if line.is_transfer() {
            self.last_transfer = Some(line.clone());
        }
        self.phase != before
    }
}

// ── Key derivation ──────────────────────────────────────────────────────────

/// `gateway_vault.derive_device2_kek`.
pub fn derive_gateway_kek(
    app_lock_kek: &[u8; KEY_LEN],
    device_secret: &[u8; KEY_LEN],
    vault_id: &[u8; VAULT_ID_LEN],
) -> Key {
    let mut ikm = Zeroizing::new([0u8; 2 * KEY_LEN]);
    ikm[..KEY_LEN].copy_from_slice(app_lock_kek);
    ikm[KEY_LEN..].copy_from_slice(device_secret);
    let hk = Hkdf::<Sha384>::new(Some(vault_id), &ikm[..]);
    let mut out = Zeroizing::new([0u8; KEY_LEN]);
    hk.expand(KEK_INFO, &mut out[..]).expect("32 bytes is a valid HKDF-SHA-384 length");
    out
}

fn decode_exact<const N: usize>(text: &str) -> Option<Zeroizing<[u8; N]>> {
    if text.is_empty() || text.len() > 4 * N / 3 + 4 {
        return None;
    }
    let mut buf = Zeroizing::new(vec![0u8; N + 3]);
    let n = URL_SAFE_NO_PAD.decode_slice(text.as_bytes(), &mut buf[..]).ok()?;
    if n != N {
        return None;
    }
    let mut out = Zeroizing::new([0u8; N]);
    out.copy_from_slice(&buf[..N]);
    Some(out)
}

pub fn decode_key(text: &str) -> Option<Key> {
    decode_exact::<KEY_LEN>(text)
}

pub fn decode_vault_id(text: &str) -> Option<[u8; VAULT_ID_LEN]> {
    decode_exact::<VAULT_ID_LEN>(text).map(|z| *z)
}

/// The vault id from `<data_dir>/gateway-vault.json`.
pub fn read_vault_id(data_dir: &Path) -> Result<[u8; VAULT_ID_LEN], UnlockError> {
    use std::io::Read;
    let file = std::fs::File::open(data_dir.join(VAULT_FILE)).map_err(|_| UnlockError::VaultUnreadable)?;
    let mut raw = Vec::new();
    file.take(MAX_VAULT_BYTES + 1).read_to_end(&mut raw).map_err(|_| UnlockError::VaultUnreadable)?;
    if raw.len() as u64 > MAX_VAULT_BYTES {
        return Err(UnlockError::VaultUnreadable);
    }
    let doc: serde_json::Value = serde_json::from_slice(&raw).map_err(|_| UnlockError::VaultUnreadable)?;
    doc.get("vault_id")
        .and_then(|v| v.as_str())
        .and_then(decode_vault_id)
        .ok_or(UnlockError::VaultUnreadable)
}

// ── Errors ──────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UnlockError {
    /// No usable OS keychain. The device secret is never written to a file.
    KeychainUnavailable,
    /// The vault exists but this device's keychain has no secret for it.
    DeviceSecretMissing,
    VaultUnreadable,
    /// The gateway asked for an init without saying which vault id it uses.
    InitNeedsVaultId,
    NotLocked,
    NoGateway,
    StdinFailed,
    BadKey,
    UnlockFailed,
}

impl UnlockError {
    /// Stable code the webview maps to a message.
    pub fn code(self) -> &'static str {
        match self {
            UnlockError::KeychainUnavailable => "keychain_unavailable",
            UnlockError::DeviceSecretMissing => "device_secret_missing",
            UnlockError::VaultUnreadable => "vault_unreadable",
            UnlockError::InitNeedsVaultId => "init_needs_vault_id",
            UnlockError::NotLocked => "not_locked",
            UnlockError::NoGateway => "no_gateway",
            UnlockError::StdinFailed => "stdin_failed",
            UnlockError::BadKey => "bad_key",
            UnlockError::UnlockFailed => "unlock_failed",
        }
    }
}

// ── Device secret store ─────────────────────────────────────────────────────

pub trait SecretStore {
    fn get(&self) -> Result<Option<Key>, UnlockError>;
    fn set(&self, secret: &[u8; KEY_LEN]) -> Result<(), UnlockError>;
}

/// The OS keychain, under the same service as the pod sign-in.
pub struct KeyringStore {
    pub service: &'static str,
    pub account: &'static str,
}

pub const DEVICE_SECRET_ACCOUNT: &str = "gateway_device_secret";

fn keychain_err(e: keyring::Error) -> UnlockError {
    match e {
        keyring::Error::NoEntry => UnlockError::DeviceSecretMissing,
        _ => UnlockError::KeychainUnavailable,
    }
}

impl SecretStore for KeyringStore {
    fn get(&self) -> Result<Option<Key>, UnlockError> {
        let entry = keyring::Entry::new(self.service, self.account).map_err(keychain_err)?;
        match entry.get_password() {
            Ok(text) => {
                let mut text = Zeroizing::new(text);
                let key = decode_key(&text).ok_or(UnlockError::DeviceSecretMissing);
                text.zeroize();
                key.map(Some)
            }
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(keychain_err(e)),
        }
    }

    fn set(&self, secret: &[u8; KEY_LEN]) -> Result<(), UnlockError> {
        let entry = keyring::Entry::new(self.service, self.account).map_err(keychain_err)?;
        let text = Zeroizing::new(URL_SAFE_NO_PAD.encode(secret));
        entry.set_password(&text).map_err(|_| UnlockError::KeychainUnavailable)
    }
}

// ── Writing commands to the sidecar ─────────────────────────────────────────

pub trait LineSink {
    fn send(&mut self, buf: &[u8]) -> Result<(), UnlockError>;
}

impl LineSink for tauri_plugin_shell::process::CommandChild {
    fn send(&mut self, buf: &[u8]) -> Result<(), UnlockError> {
        self.write(buf).map_err(|_| UnlockError::StdinFailed)
    }
}

/// Write "<verb> <b64u key>\n" in one write, from a buffer that is wiped after.
pub fn write_key_command(sink: &mut dyn LineSink, verb: &str, key: &[u8; KEY_LEN]) -> Result<(), UnlockError> {
    let mut b64 = Zeroizing::new([0u8; 43]);
    let n = URL_SAFE_NO_PAD.encode_slice(key, &mut b64[..]).map_err(|_| UnlockError::BadKey)?;
    let mut line = Zeroizing::new(Vec::with_capacity(verb.len() + 1 + n + 1));
    line.extend_from_slice(verb.as_bytes());
    line.push(b' ');
    line.extend_from_slice(&b64[..n]);
    line.push(b'\n');
    sink.send(&line)
}

/// Longest pod password the gateway accepts (bytes of UTF-8).
pub const MAX_POD_PASSWORD_BYTES: usize = 4096;

/// Write "pod-password <b64u utf-8>\n", so the pod password reaches the
/// gateway on stdin instead of in its environment (readable by other
/// processes of the user on some systems, and inherited by children). Send it
/// right after spawn: the gateway takes it while locked, before any unlock
/// command. Returns false, writing nothing, for an empty password; a password
/// too long for the gateway is refused.
pub fn write_pod_password(sink: &mut dyn LineSink, password: &str) -> Result<bool, UnlockError> {
    if password.is_empty() {
        return Ok(false);
    }
    if password.len() > MAX_POD_PASSWORD_BYTES {
        return Err(UnlockError::BadKey);
    }
    let b64 = Zeroizing::new(URL_SAFE_NO_PAD.encode(password.as_bytes()));
    let mut line = Zeroizing::new(Vec::with_capacity("pod-password ".len() + b64.len() + 1));
    line.extend_from_slice(b"pod-password ");
    line.extend_from_slice(b64.as_bytes());
    line.push(b'\n');
    sink.send(&line)?;
    Ok(true)
}

fn random_key() -> Result<Key, UnlockError> {
    let mut k = Zeroizing::new([0u8; KEY_LEN]);
    getrandom::getrandom(&mut k[..]).map_err(|_| UnlockError::BadKey)?;
    Ok(k)
}

/// Write the command that opens (or creates) the vault for `phase`. Returns
/// whether it was an init. Creates and stores the device secret on init, and
/// reads it back before use: a keychain that silently drops it would lock the
/// data away for good at the next start.
pub fn send_unlock(
    phase: &Phase,
    app_lock_kek: &[u8; KEY_LEN],
    data_dir: &Path,
    store: &dyn SecretStore,
    sink: &mut dyn LineSink,
) -> Result<bool, UnlockError> {
    match phase {
        Phase::Locked => {
            let (kek, _vault_id) = existing_device2_kek(app_lock_kek, data_dir, store)?;
            write_key_command(sink, "unlock-kek", &kek)?;
            Ok(false)
        }
        Phase::LockedInit(id) => {
            let kek = init_device2_kek(id.as_deref(), app_lock_kek, store)?;
            write_key_command(sink, "init-kek", &kek)?;
            Ok(true)
        }
        _ => Err(UnlockError::NotLocked),
    }
}

/// The device2 KEK for a vault about to be created with the announced
/// `vault_id` (an init, or an import of a moved data dir). Creates and stores
/// a new device secret and reads it back before use: a keychain that silently
/// drops it would lock the data away for good at the next start.
pub fn init_device2_kek(
    vault_id: Option<&str>,
    app_lock_kek: &[u8; KEY_LEN],
    store: &dyn SecretStore,
) -> Result<Key, UnlockError> {
    let vault_id = vault_id.and_then(decode_vault_id).ok_or(UnlockError::InitNeedsVaultId)?;
    // No vault exists, so nothing depends on an older secret.
    let secret = random_key()?;
    store.set(&secret)?;
    let stored = store.get()?.ok_or(UnlockError::KeychainUnavailable)?;
    if stored[..] != secret[..] {
        return Err(UnlockError::KeychainUnavailable);
    }
    Ok(derive_gateway_kek(app_lock_kek, &secret, &vault_id))
}

/// The device2 KEK of the existing vault in `data_dir` and its vault id.
pub fn existing_device2_kek(
    app_lock_kek: &[u8; KEY_LEN],
    data_dir: &Path,
    store: &dyn SecretStore,
) -> Result<(Key, [u8; VAULT_ID_LEN]), UnlockError> {
    let vault_id = read_vault_id(data_dir)?;
    let secret = store.get()?.ok_or(UnlockError::DeviceSecretMissing)?;
    Ok((derive_gateway_kek(app_lock_kek, &secret, &vault_id), vault_id))
}

// ── Tests ───────────────────────────────────────────────────────────────────

#[cfg(test)]
pub mod tests {
    use super::*;
    use std::cell::RefCell;

    fn hex(b: &[u8]) -> String {
        b.iter().map(|x| format!("{x:02x}")).collect()
    }
    fn seq<const N: usize>(start: u8) -> [u8; N] {
        let mut a = [0u8; N];
        for (i, v) in a.iter_mut().enumerate() {
            *v = start + i as u8;
        }
        a
    }

    // Produced by proxion_messenger_core.gateway_vault.derive_device2_kek.
    #[test]
    fn kek_matches_python_vectors() {
        let k = derive_gateway_kek(&seq(0), &seq(32), &seq(64));
        assert_eq!(hex(&k[..]), "8361503d0e2ac7f6b88aae6132525ae0ba145f6d85e6d1c388715cd27d883555");
        assert_eq!(decode_vault_id("QEFCQ0RFRkdISUpLTE1OTw"), Some(seq::<16>(64)));
        let k = derive_gateway_kek(&[0xa5; 32], &[0x5a; 32], &[0; 16]);
        assert_eq!(hex(&k[..]), "9c397e9b80cff041b4a8ebdb1ff099ebf68037b4ae6e39431c38cb021969287d");
    }

    #[test]
    fn status_lines_are_parsed() {
        assert_eq!(parse_status_line("PROXION_GATEWAY_LOCKED\n"), Some(StatusLine::Locked));
        assert_eq!(parse_status_line("PROXION_GATEWAY_LOCKED init"), Some(StatusLine::LockedInit(None)));
        assert_eq!(
            parse_status_line("PROXION_GATEWAY_LOCKED init QEFCQ0RFRkdISUpLTE1OTw"),
            Some(StatusLine::LockedInit(Some("QEFCQ0RFRkdISUpLTE1OTw".into())))
        );
        assert_eq!(parse_status_line("PROXION_GATEWAY_LOCKED init short"), None);
        assert_eq!(parse_status_line("PROXION_GATEWAY_LOCKED now"), None);
        assert_eq!(parse_status_line("PROXION_UNLOCK_FAILED\r"), Some(StatusLine::UnlockFailed));
        assert_eq!(parse_status_line("PROXION_MIGRATING"), Some(StatusLine::Migrating));
        assert_eq!(parse_status_line("PROXION_MIGRATED"), Some(StatusLine::Migrated));
        assert_eq!(parse_status_line("PROXION_FDE_OFF"), Some(StatusLine::FdeOff));
        assert_eq!(parse_status_line("PROXION_GATEWAY_READY"), Some(StatusLine::Ready));
        assert_eq!(parse_status_line("PROXION_SPOOL_DRAINED 4"), Some(StatusLine::SpoolDrained(4)));
        assert_eq!(parse_status_line("PROXION_SPOOL_DRAINED x"), None);
        assert_eq!(parse_status_line("PROXION_SPOOL_TAMPERED 3"), Some(StatusLine::SpoolTampered(3)));
        assert_eq!(parse_status_line("PROXION_SPOOL_TAMPERED 0\r"), Some(StatusLine::SpoolTampered(0)));
        assert_eq!(parse_status_line("PROXION_SPOOL_TAMPERED"), None);
        assert_eq!(parse_status_line("PROXION_SPOOL_TAMPERED x"), None);
        assert_eq!(parse_status_line("PROXION_SPOOL_TAMPERED -1"), None);
        assert_eq!(parse_status_line("  Web UI  : http://127.0.0.1:8080"), None);
        assert_eq!(parse_status_line(""), None);
    }

    #[test]
    fn phase_follows_lines() {
        let mut s = LockState::default();
        assert!(s.apply(&StatusLine::Locked));
        s.phase = Phase::Unlocking(Box::new(Phase::Locked));
        s.app_lock_kek = Some(Zeroizing::new([1; 32]));
        s.apply(&StatusLine::UnlockFailed);
        assert_eq!(s.phase, Phase::Locked);
        assert_eq!(s.failures, 1);
        assert!(s.app_lock_kek.is_none(), "a failed key is not kept for retries");
        let init = Phase::LockedInit(Some("QEFCQ0RFRkdISUpLTE1OTw".into()));
        s.phase = Phase::Unlocking(Box::new(init.clone()));
        s.apply(&StatusLine::UnlockFailed);
        assert_eq!(s.phase, init, "a failed init keeps the announced vault id");
        s.phase = Phase::Unlocking(Box::new(init));
        s.apply(&StatusLine::Migrating);
        s.apply(&StatusLine::FdeOff);
        s.apply(&StatusLine::Migrated);
        assert_eq!(s.phase, Phase::Migrating);
        assert!(s.fde_off);
        s.apply(&StatusLine::Ready);
        assert_eq!(s.phase, Phase::Ready);
        assert_eq!(s.failures, 0);
    }

    #[derive(Default)]
    pub struct FakeSink(pub Vec<Vec<u8>>, pub bool);
    impl LineSink for FakeSink {
        fn send(&mut self, buf: &[u8]) -> Result<(), UnlockError> {
            if self.1 {
                return Err(UnlockError::StdinFailed);
            }
            self.0.push(buf.to_vec());
            Ok(())
        }
    }

    pub struct FakeStore {
        pub value: RefCell<Option<[u8; 32]>>,
        pub available: bool,
        pub drops_writes: bool,
    }
    impl FakeStore {
        pub fn new(v: Option<[u8; 32]>) -> Self {
            FakeStore { value: RefCell::new(v), available: true, drops_writes: false }
        }
    }
    impl SecretStore for FakeStore {
        fn get(&self) -> Result<Option<Key>, UnlockError> {
            if !self.available {
                return Err(UnlockError::KeychainUnavailable);
            }
            Ok(self.value.borrow().map(Zeroizing::new))
        }
        fn set(&self, s: &[u8; 32]) -> Result<(), UnlockError> {
            if !self.available {
                return Err(UnlockError::KeychainUnavailable);
            }
            if !self.drops_writes {
                *self.value.borrow_mut() = Some(*s);
            }
            Ok(())
        }
    }

    fn tmp(tag: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("proxion-unlock-test-{tag}-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn command_line_is_written_once_and_exactly() {
        let mut sink = FakeSink::default();
        write_key_command(&mut sink, "unlock-kek", &seq(0)).unwrap();
        assert_eq!(sink.0.len(), 1);
        let line = String::from_utf8(sink.0[0].clone()).unwrap();
        assert_eq!(line, format!("unlock-kek {}\n", URL_SAFE_NO_PAD.encode(seq::<32>(0))));
        assert_eq!(line.len(), "unlock-kek ".len() + 43 + 1);
    }

    #[test]
    fn pod_password_line_is_b64u_and_skipped_when_empty() {
        let mut sink = FakeSink::default();
        assert_eq!(write_pod_password(&mut sink, ""), Ok(false));
        assert!(sink.0.is_empty());
        assert_eq!(write_pod_password(&mut sink, "p\u{e4}ss w/rd+"), Ok(true));
        assert_eq!(sink.0.len(), 1);
        let line = String::from_utf8(sink.0[0].clone()).unwrap();
        assert_eq!(line, format!("pod-password {}\n", URL_SAFE_NO_PAD.encode("p\u{e4}ss w/rd+")));
        assert!(!line.contains("w/rd"), "the password is never written in the clear");
        let too_long = "x".repeat(MAX_POD_PASSWORD_BYTES + 1);
        assert_eq!(write_pod_password(&mut sink, &too_long), Err(UnlockError::BadKey));
        assert_eq!(write_pod_password(&mut sink, &too_long[1..]), Ok(true));
        let mut broken = FakeSink(vec![], true);
        assert_eq!(write_pod_password(&mut broken, "pw"), Err(UnlockError::StdinFailed));
    }

    #[test]
    fn unlock_reads_vault_id_and_keychain_secret() {
        let d = tmp("unlock");
        std::fs::write(
            d.join(VAULT_FILE),
            r#"{"@type":"ProxionGatewayVault","v":1,"vault_id":"QEFCQ0RFRkdISUpLTE1OTw","slots":[]}"#,
        )
        .unwrap();
        let store = FakeStore::new(Some(seq(32)));
        let mut sink = FakeSink::default();
        assert_eq!(send_unlock(&Phase::Locked, &seq(0), &d, &store, &mut sink), Ok(false));
        let want = derive_gateway_kek(&seq(0), &seq(32), &seq(64));
        assert_eq!(sink.0[0], format!("unlock-kek {}\n", URL_SAFE_NO_PAD.encode(&want[..])).into_bytes());

        // No device secret: refuse, write nothing.
        let mut sink = FakeSink::default();
        let none = FakeStore::new(None);
        assert_eq!(send_unlock(&Phase::Locked, &seq(0), &d, &none, &mut sink), Err(UnlockError::DeviceSecretMissing));
        assert!(sink.0.is_empty());
        std::fs::remove_dir_all(&d).ok();

        let empty = tmp("novault");
        assert_eq!(
            send_unlock(&Phase::Locked, &seq(0), &empty, &store, &mut FakeSink::default()),
            Err(UnlockError::VaultUnreadable)
        );
        std::fs::remove_dir_all(&empty).ok();
    }

    #[test]
    fn init_creates_and_stores_a_device_secret() {
        let d = tmp("init");
        let store = FakeStore::new(None);
        let mut sink = FakeSink::default();
        let phase = Phase::LockedInit(Some("QEFCQ0RFRkdISUpLTE1OTw".into()));
        assert_eq!(send_unlock(&phase, &seq(0), &d, &store, &mut sink), Ok(true));
        let secret = store.value.borrow().unwrap();
        let want = derive_gateway_kek(&seq(0), &secret, &seq(64));
        assert_eq!(sink.0[0], format!("init-kek {}\n", URL_SAFE_NO_PAD.encode(&want[..])).into_bytes());
        std::fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn init_refuses_without_vault_id_or_keychain() {
        let d = tmp("initno");
        let mut sink = FakeSink::default();
        let store = FakeStore::new(None);
        assert_eq!(
            send_unlock(&Phase::LockedInit(None), &seq(0), &d, &store, &mut sink),
            Err(UnlockError::InitNeedsVaultId)
        );
        let phase = Phase::LockedInit(Some("QEFCQ0RFRkdISUpLTE1OTw".into()));
        let gone = FakeStore { value: RefCell::new(None), available: false, drops_writes: false };
        assert_eq!(send_unlock(&phase, &seq(0), &d, &gone, &mut sink), Err(UnlockError::KeychainUnavailable));
        let lossy = FakeStore { value: RefCell::new(None), available: true, drops_writes: true };
        assert_eq!(send_unlock(&phase, &seq(0), &d, &lossy, &mut sink), Err(UnlockError::KeychainUnavailable));
        assert!(sink.0.is_empty(), "nothing is sent unless the secret is safely stored");
        assert_eq!(send_unlock(&Phase::Ready, &seq(0), &d, &store, &mut sink), Err(UnlockError::NotLocked));
        std::fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn keys_decode_strictly() {
        let k = URL_SAFE_NO_PAD.encode([7u8; 32]);
        assert_eq!(decode_key(&k).map(|z| *z), Some([7u8; 32]));
        assert!(decode_key(&URL_SAFE_NO_PAD.encode([7u8; 31])).is_none());
        assert!(decode_key(&URL_SAFE_NO_PAD.encode([7u8; 33])).is_none());
        assert!(decode_key(&format!("{k}=")).is_none());
        assert!(decode_key("not+base64/url").is_none());
        assert!(decode_key("").is_none());
    }

    // ── Against a real gateway ──────────────────────────────────────────────
    //
    // Ignored by default. Run with
    //   PROXION_E2E_PYTHON=<python with the gateway installed>
    //   PROXION_E2E_GATEWAY=<run_gateway.py, or a wrapper taking the repo root>
    //   cargo test -- --ignored real_gateway
    // Drives LOCKED init <id> -> pod-password, init-kek -> READY -> restart -> unlock-kek -> READY,
    // and checks a wrong App Lock KEK gets PROXION_UNLOCK_FAILED.

    impl LineSink for std::process::ChildStdin {
        fn send(&mut self, buf: &[u8]) -> Result<(), UnlockError> {
            use std::io::Write;
            self.write_all(buf).and_then(|_| self.flush()).map_err(|_| UnlockError::StdinFailed)
        }
    }

    struct Gw {
        child: std::process::Child,
        lines: std::sync::mpsc::Receiver<String>,
    }

    fn free_port() -> u16 {
        std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port()
    }

    fn start_gateway(data_dir: &Path) -> Gw {
        use std::io::BufRead;
        use std::process::{Command, Stdio};
        let py = std::env::var("PROXION_E2E_PYTHON").expect("PROXION_E2E_PYTHON");
        let script = std::env::var("PROXION_E2E_GATEWAY").expect("PROXION_E2E_GATEWAY");
        let repo = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let mut cmd = Command::new(py);
        cmd.arg(&script);
        if !script.ends_with("run_gateway.py") {
            cmd.arg(&repo);
        }
        let mut child = cmd
            .env("PROXION_DATA_DIR", data_dir)
            .env("PROXION_REQUIRE_VAULT", "1")
            .env("PROXION_SHUTDOWN_ON_STDIN_EOF", "1")
            .env("PROXION_AUTO_TLS", "0")
            .env("PROXION_HOST", "127.0.0.1")
            .env("PROXION_HTTP_PORT", free_port().to_string())
            .env("PROXION_WS_PORT", free_port().to_string())
            .env("PROXION_PUBLIC_URL", "http://127.0.0.1:1")
            .env("PROXION_CSS_URL", "")
            .env("PROXION_CSS_EMAIL", "")
            .env("PROXION_CSS_PASSWORD", "")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn gateway");
        let out = child.stdout.take().unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            for line in std::io::BufReader::new(out).lines().map_while(Result::ok) {
                if tx.send(line).is_err() {
                    break;
                }
            }
        });
        Gw { child, lines: rx }
    }

    fn wait_status(gw: &Gw, secs: u64) -> StatusLine {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(secs);
        loop {
            let left = deadline.saturating_duration_since(std::time::Instant::now());
            let line = gw.lines.recv_timeout(left).expect("gateway status line");
            if let Some(s) = parse_status_line(&line) {
                if !matches!(s, StatusLine::SpoolDrained(_) | StatusLine::SpoolTampered(_) | StatusLine::FdeOff | StatusLine::Migrated) {
                    return s;
                }
            }
        }
    }

    fn stop(mut gw: Gw) {
        let mut stdin = gw.child.stdin.take().unwrap();
        stdin.send(b"shutdown\n").ok();
        drop(stdin);
        let _ = gw.child.wait();
    }

    #[test]
    #[ignore]
    fn real_gateway_init_restart_unlock() {
        let d = tmp("e2e");
        std::fs::remove_dir_all(&d).ok();
        std::fs::create_dir_all(&d).unwrap();
        let store = FakeStore::new(None);
        let app_kek = random_key().unwrap();

        let mut gw = start_gateway(&d);
        let phase = match wait_status(&gw, 60) {
            StatusLine::LockedInit(id) => Phase::LockedInit(id),
            other => panic!("expected LOCKED init, got {other:?}"),
        };
        let mut stdin = gw.child.stdin.take().unwrap();
        // What main.rs sends first; it is not an unlock attempt.
        assert_eq!(write_pod_password(&mut stdin, "not used without a pod URL"), Ok(true));
        assert_eq!(send_unlock(&phase, &app_kek, &d, &store, &mut stdin), Ok(true));
        assert_eq!(wait_status(&gw, 120), StatusLine::Ready);
        gw.child.stdin = Some(stdin);
        stop(gw);

        // Restart: the vault exists now.
        let mut gw = start_gateway(&d);
        assert_eq!(wait_status(&gw, 60), StatusLine::Locked);
        let mut stdin = gw.child.stdin.take().unwrap();
        let wrong = random_key().unwrap();
        assert_eq!(send_unlock(&Phase::Locked, &wrong, &d, &store, &mut stdin), Ok(false));
        assert_eq!(wait_status(&gw, 60), StatusLine::UnlockFailed);
        assert_eq!(send_unlock(&Phase::Locked, &app_kek, &d, &store, &mut stdin), Ok(false));
        assert_eq!(wait_status(&gw, 120), StatusLine::Ready);
        gw.child.stdin = Some(stdin);
        stop(gw);
        std::fs::remove_dir_all(&d).ok();
    }
}
