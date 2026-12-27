// The desktop app: tray, autostart, single instance, the gateway sidecar and
// its vault unlock, the updater and the proxion:// registration. Compiled only
// for desktop targets (lib.rs).

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, State, Wry};
use tauri_plugin_autostart::MacosLauncher;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_shell::process::{CommandChild, CommandEvent};
use tauri_plugin_shell::ShellExt;
use serde::{Deserialize, Serialize};

use crate::{fob, gateway_unlock, transfer_flow};
use gateway_unlock::{LockState, Phase, StatusLine, UnlockError};

// ── Shared state ─────────────────────────────────────────────────────────────

struct GatewayChild(Mutex<Option<CommandChild>>);

#[derive(Default)]
struct GatewayFlags {
    /// The sidecar process is alive (cleared on its Terminated event).
    running: AtomicBool,
    /// We asked it to stop, so its exit is not a crash.
    stopping: AtomicBool,
    /// When the sidecar was restarted after a crash, for the crash-loop cap.
    restarts: Mutex<Vec<Instant>>,
}

/// A crashed gateway is started again this many times per window; past that it
/// is left down and the app says so (a crash loop would only spin the CPU).
const MAX_RESTARTS: usize = 3;
const RESTART_WINDOW: Duration = Duration::from_secs(300);

/// Record a restart at `now` if the cap allows one. Pure apart from `log`.
fn allow_restart(log: &mut Vec<Instant>, now: Instant) -> bool {
    log.retain(|t| now.duration_since(*t) < RESTART_WINDOW);
    if log.len() >= MAX_RESTARTS {
        return false;
    }
    log.push(now);
    true
}
struct PendingDeepLink(Mutex<Option<String>>);
struct TrayUnreadState(Mutex<Vec<UnreadContact>>);

#[derive(Clone, Serialize, Deserialize, Debug)]
struct UnreadContact {
    name: String,
    count: u32,
    thread_id: String,
}

// ── Keychain helpers ──────────────────────────────────────────────────────────

fn kentry(key: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new("dev.proxion.app", key).map_err(|e| e.to_string())
}

fn kread(key: &str) -> Option<String> {
    kentry(key).ok().and_then(|e| e.get_password().ok())
}

// The gateway starts with these at every launch, so a script in the webview
// must not be able to repoint them silently: a new pod or account needs a
// native yes from the user. Async so the blocking dialog is off the main thread.
#[tauri::command]
async fn store_pod_credentials(
    app: AppHandle,
    css_url: String,
    email: String,
    password: String,
) -> Result<(), String> {
    let same = kread("pod_css_url").as_deref() == Some(css_url.as_str())
        && kread("pod_email").as_deref() == Some(email.as_str());
    if !same {
        let msg = format!(
            "Save the sign-in for {email} on {css_url}? Proxion will connect to this pod each time it starts."
        );
        let mut ask = app
            .dialog()
            .message(msg)
            .title("Save pod sign-in")
            .buttons(MessageDialogButtons::OkCancel);
        if let Some(win) = app.get_webview_window("main") {
            ask = ask.parent(&win);
        }
        if !ask.blocking_show() {
            return Err("declined".into());
        }
    }
    kentry("pod_css_url")?.set_password(&css_url).map_err(|e| e.to_string())?;
    kentry("pod_email")?.set_password(&email).map_err(|e| e.to_string())?;
    kentry("pod_password")?.set_password(&password).map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
fn clear_pod_credentials() -> Result<(), String> {
    for key in &["pod_css_url", "pod_email", "pod_password"] {
        let entry = kentry(key)?;
        match entry.delete_password() {
            Ok(()) | Err(keyring::Error::NoEntry) => {}
            Err(e) => return Err(e.to_string()),
        }
    }
    Ok(())
}

// ── Gateway vault unlock ──────────────────────────────────────────────────────

struct GatewayLock(Mutex<LockState>);

const KEYCHAIN_SERVICE: &str = "dev.proxion.app";

fn device_secret_store() -> gateway_unlock::KeyringStore {
    gateway_unlock::KeyringStore {
        service: KEYCHAIN_SERVICE,
        account: gateway_unlock::DEVICE_SECRET_ACCOUNT,
    }
}

fn emit_gateway_status(app: &AppHandle, st: &LockState) {
    app.emit("gateway-status", serde_json::json!({
        "phase": st.phase.name(),
        "failures": st.failures,
        "fdeOff": st.fde_off,
        "spoolTampered": st.spool_tampered,
    }))
    .ok();
}

/// Send the unlock (or init) command for the current phase with the cached
/// App Lock KEK. Lock order: GatewayLock, then GatewayChild.
fn try_send_unlock(app: &AppHandle, st: &mut LockState) -> Result<(), UnlockError> {
    let Some(app_kek) = st.app_lock_kek.as_ref() else { return Err(UnlockError::NotLocked) };
    let data_dir = app.path().app_data_dir().map_err(|_| UnlockError::VaultUnreadable)?;
    let child_state = app.state::<GatewayChild>();
    let mut guard = child_state.0.lock().unwrap();
    let child = guard.as_mut().ok_or(UnlockError::NoGateway)?;
    let from = st.phase.clone();
    let res = gateway_unlock::send_unlock(&from, app_kek, &data_dir, &device_secret_store(), child);
    match res {
        Ok(_) => {
            st.phase = Phase::Unlocking(Box::new(from));
            Ok(())
        }
        Err(e) => {
            // A key that cannot be used now is not kept for later.
            st.app_lock_kek = None;
            Err(e)
        }
    }
}

/// The webview calls this after its App Lock opens. `app_lock_kek` is b64u of
/// the 32 bytes it derived from its data key (gateway-unlock.js). Resolves to
/// "ready", or "pending" when the gateway has not answered yet (it is still
/// starting or converting a data folder); `gateway-status` events follow.
/// Errors are stable codes (UnlockError::code).
#[tauri::command]
async fn unlock_gateway(app: AppHandle, app_lock_kek: String) -> Result<String, String> {
    let app_lock_kek = zeroize::Zeroizing::new(app_lock_kek);
    let key = gateway_unlock::decode_key(&app_lock_kek).ok_or("bad_key")?;
    drop(app_lock_kek);
    let failures_before;
    {
        let lock = app.state::<GatewayLock>();
        let mut st = lock.0.lock().unwrap();
        if st.phase == Phase::Ready {
            return Ok("ready".into());
        }
        failures_before = st.failures;
        st.app_lock_kek = Some(key);
        if st.phase.is_locked() {
            let r = try_send_unlock(&app, &mut st);
            emit_gateway_status(&app, &st);
            r.map_err(|e| e.code().to_string())?;
        }
        // Starting / Unlocking / Migrating: the cached key is used when the
        // gateway announces it is locked.
    }
    let h = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let deadline = Instant::now() + Duration::from_secs(60);
        loop {
            {
                let lock = h.state::<GatewayLock>();
                let st = lock.0.lock().unwrap();
                if st.phase == Phase::Ready {
                    return Ok("ready".to_string());
                }
                // An imported data dir: transfer_confirm_deleted comes next.
                if matches!(st.phase, Phase::TransferPending(_)) {
                    return Ok("transfer_pending".to_string());
                }
                if st.failures != failures_before {
                    return Err(UnlockError::UnlockFailed.code().to_string());
                }
                // A conversion has no deadline: report and let events follow.
                if st.phase == Phase::Migrating || st.phase == Phase::Stopped {
                    return Ok("pending".to_string());
                }
            }
            if Instant::now() >= deadline {
                return Ok("pending".to_string());
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    })
    .await
    .map_err(|_| "unlock_failed".to_string())?
}

/// The gateway's lock phase now, for a webview that missed the events.
#[tauri::command]
fn gateway_status(state: State<'_, GatewayLock>) -> serde_json::Value {
    let st = state.0.lock().unwrap();
    serde_json::json!({ "phase": st.phase.name(), "failures": st.failures, "fdeOff": st.fde_off, "spoolTampered": st.spool_tampered })
}

/// Track one sidecar stdout line; on a locked announcement with a cached
/// App Lock KEK (a restart after a crash), unlock again.
fn on_gateway_status_line(app: &AppHandle, line: &StatusLine) {
    let lock = app.state::<GatewayLock>();
    let mut st = lock.0.lock().unwrap();
    st.apply(line);
    if st.phase.is_locked() && st.app_lock_kek.is_some() && !matches!(line, StatusLine::UnlockFailed) {
        if let Err(e) = try_send_unlock(app, &mut st) {
            app.emit("gateway-unlock-error", e.code()).ok();
        }
    }
    if matches!(line, StatusLine::UnlockFailed) {
        app.emit("gateway-unlock-error", UnlockError::UnlockFailed.code()).ok();
    }
    emit_gateway_status(app, &st);
}

// ── Moving the data dir to a new machine (D12) ────────────────────────────────
//
// The security key work is in transfer_flow.rs (with fob.rs and transfer.rs);
// the gateway takes the lines on stdin (vault_transfer.py). The PIN and the
// App Lock KEK come from the webview for each step and are never logged.

/// Wait for a transfer status line that `done` maps to a result. Clears the
/// last one first is the caller's job (under the same lock as the send).
fn wait_transfer(
    app: &AppHandle,
    timeout: Duration,
    done: impl Fn(&StatusLine, &Phase) -> Option<Result<String, transfer_flow::TransferError>>,
) -> Result<String, transfer_flow::TransferError> {
    let deadline = Instant::now() + timeout;
    loop {
        {
            let lock = app.state::<GatewayLock>();
            let st = lock.0.lock().unwrap();
            if let Some(line) = st.last_transfer.as_ref() {
                if let Some(r) = done(line, &st.phase) {
                    return r;
                }
            }
            if st.phase == Phase::Stopped && st.last_transfer.is_none() {
                return Err(transfer_flow::TransferError::NotReady);
            }
        }
        if Instant::now() >= deadline {
            return Err(transfer_flow::TransferError::Timeout);
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// Send one transfer line if the gateway is in a phase `ok_phase` accepts;
/// `next` is the phase to record. Lock order: GatewayLock, then GatewayChild.
fn send_transfer_line(
    app: &AppHandle,
    line: &[u8],
    ok_phase: impl Fn(&Phase) -> bool,
    next: impl Fn(&Phase) -> Option<Phase>,
) -> Result<(), transfer_flow::TransferError> {
    let lock = app.state::<GatewayLock>();
    let mut st = lock.0.lock().unwrap();
    if !ok_phase(&st.phase) {
        return Err(transfer_flow::TransferError::NotReady);
    }
    st.last_transfer = None;
    let child_state = app.state::<GatewayChild>();
    let mut guard = child_state.0.lock().unwrap();
    let child = guard.as_mut().ok_or(transfer_flow::TransferError::Unlock(UnlockError::NoGateway))?;
    gateway_unlock::LineSink::send(child, line)?;
    if let Some(p) = next(&st.phase) {
        st.phase = p;
    }
    Ok(())
}

/// Old machine: move this data dir out. Needs a running (unlocked) gateway,
/// the App Lock KEK (re-entered), the security key PIN and where to write the
/// bundle (an absolute path ending in .proxion-move). Resolves to the bundle
/// id; the gateway exits after the export and this data dir never starts
/// again. Errors are stable codes (TransferError::code).
#[tauri::command]
async fn transfer_export(app: AppHandle, app_lock_kek: String, pin: String, out_path: String) -> Result<String, String> {
    let app_lock_kek = zeroize::Zeroizing::new(app_lock_kek);
    let key = gateway_unlock::decode_key(&app_lock_kek).ok_or("bad_key")?;
    drop(app_lock_kek);
    let pin = zeroize::Zeroizing::new(pin);
    tauri::async_runtime::spawn_blocking(move || -> Result<String, transfer_flow::TransferError> {
        use transfer_flow::TransferError as E;
        if app.state::<GatewayLock>().0.lock().unwrap().phase != Phase::Ready {
            return Err(E::NotReady);
        }
        let data_dir = app.path().app_data_dir().map_err(|_| E::Unlock(UnlockError::VaultUnreadable))?;
        let (d2, vault_id) = gateway_unlock::existing_device2_kek(&key, &data_dir, &device_secret_store())?;
        let fob = fob::ctap::CtapFob::open()?;
        let prep = transfer_flow::prepare_export(
            &fob, &pin, &vault_id, &d2, transfer_flow::now_secs(), std::path::Path::new(&out_path),
        )?;
        drop(d2);
        let sent = send_transfer_line(&app, &prep.line, |p| *p == Phase::Ready, |_| None);
        drop(prep.line);
        let result = sent.and_then(|_| {
            wait_transfer(&app, Duration::from_secs(30 * 60), |line, _| match line {
                StatusLine::Exported(id) => Some(Ok(id.clone())),
                StatusLine::ExportFailed(r) => Some(Err(E::ExportFailed(r.clone()))),
                _ => None,
            })
        });
        match result {
            Ok(id) if id == prep.header.bundle_id_text() => Ok(id),
            Ok(_) => Err(E::ExportFailed("bundle_id".into())),
            Err(e) => {
                // Nothing was moved: the credential made for it goes again.
                transfer_flow::abort_export(&fob, &prep.cred, &pin);
                Err(e)
            }
        }
    })
    .await
    .map_err(|_| "export_failed:failed".to_string())?
    .map_err(|e| e.code())
}

/// New machine, first start (the gateway announced LOCKED init): import a
/// bundle instead of creating an empty vault. Needs the App Lock KEK of the
/// new App Lock, the security key that made the bundle and its PIN.
/// Resolves to the bundle id once the import is committed; the gateway then
/// waits for transfer_confirm_deleted.
#[tauri::command]
async fn transfer_import(app: AppHandle, app_lock_kek: String, pin: String, bundle_path: String) -> Result<String, String> {
    let app_lock_kek = zeroize::Zeroizing::new(app_lock_kek);
    let key = gateway_unlock::decode_key(&app_lock_kek).ok_or("bad_key")?;
    drop(app_lock_kek);
    let pin = zeroize::Zeroizing::new(pin);
    tauri::async_runtime::spawn_blocking(move || -> Result<String, transfer_flow::TransferError> {
        use transfer_flow::TransferError as E;
        let vault_id = match &app.state::<GatewayLock>().0.lock().unwrap().phase {
            Phase::LockedInit(Some(id)) => id.clone(),
            _ => return Err(E::NotReady),
        };
        // The header is read and the key opened before a device secret is made.
        let header = transfer_flow::read_bundle_header(std::path::Path::new(&bundle_path))?;
        let fob = fob::ctap::CtapFob::open()?;
        let d2 = gateway_unlock::init_device2_kek(Some(&vault_id), &key, &device_secret_store())?;
        let prep = transfer_flow::prepare_import(
            &fob, &pin, std::path::Path::new(&bundle_path), &d2, transfer_flow::now_secs(),
        )?;
        drop(d2);
        if prep.header != header {
            return Err(E::BundleUnreadable);
        }
        let want = Phase::LockedInit(Some(vault_id));
        send_transfer_line(&app, &prep.line, |p| *p == want, |p| Some(Phase::Unlocking(Box::new(p.clone()))))?;
        drop(prep.line);
        let bundle_id = prep.header.bundle_id_text();
        let id = wait_transfer(&app, Duration::from_secs(60 * 60), |line, _| match line {
            StatusLine::TransferPending(id) => Some(Ok(id.clone())),
            StatusLine::ImportFailed(r) => Some(Err(E::ImportFailed(r.clone()))),
            _ => None,
        })?;
        if id != bundle_id {
            return Err(E::ImportFailed("bundle_id".into()));
        }
        // A gateway restarted before the confirmation unlocks again by itself.
        app.state::<GatewayLock>().0.lock().unwrap().app_lock_kek = Some(key);
        Ok(id)
    })
    .await
    .map_err(|_| "import_failed:failed".to_string())?
    .map_err(|e| e.code())
}

/// New machine, after the import: delete the transfer credential from the
/// security key, check twice that it is gone, then tell the gateway, which
/// goes online. A lost key, a reset key or a deletion that does not stick
/// leaves the import blocked; there is no other way to finish it.
#[tauri::command]
async fn transfer_confirm_deleted(app: AppHandle, pin: String) -> Result<String, String> {
    let pin = zeroize::Zeroizing::new(pin);
    tauri::async_runtime::spawn_blocking(move || -> Result<String, transfer_flow::TransferError> {
        use transfer_flow::TransferError as E;
        let bundle_id = match &app.state::<GatewayLock>().0.lock().unwrap().phase {
            Phase::TransferPending(id) => id.clone(),
            _ => return Err(E::NotReady),
        };
        let data_dir = app.path().app_data_dir().map_err(|_| E::NoPending)?;
        let pending = transfer_flow::read_pending(&data_dir)?;
        if pending.bundle_id != bundle_id {
            return Err(E::NoPending);
        }
        let fob = fob::ctap::CtapFob::open()?;
        // Sent only after the deletion was checked twice, and only while the
        // gateway still waits for this bundle.
        struct PendingSink<'a>(&'a AppHandle, Phase);
        impl gateway_unlock::LineSink for PendingSink<'_> {
            fn send(&mut self, buf: &[u8]) -> Result<(), UnlockError> {
                send_transfer_line(self.0, buf, |p| *p == self.1, |_| None).map_err(|e| match e {
                    transfer_flow::TransferError::Unlock(u) => u,
                    _ => UnlockError::NotLocked,
                })
            }
        }
        let mut sink = PendingSink(&app, Phase::TransferPending(bundle_id));
        transfer_flow::confirm_deleted(&fob, &pin, &pending, &mut sink)?;
        wait_transfer(&app, Duration::from_secs(120), |line, phase| match (line, phase) {
            (_, Phase::Ready) => Some(Ok("ready".to_string())),
            (StatusLine::TransferConfirmFailed, _) => Some(Err(E::ConfirmFailed)),
            _ => None,
        })
    })
    .await
    .map_err(|_| "confirm_failed".to_string())?
    .map_err(|e| e.code())
}

// ── Notifications ─────────────────────────────────────────────────────────────

#[tauri::command]
fn show_notification(app: AppHandle, title: String, body: String) {
    app.notification().builder().title(&title).body(&body).show().ok();
}

// ── Tray ──────────────────────────────────────────────────────────────────────

const TRAY_ID: &str = "main";

fn build_tray_menu(app: &AppHandle, unread: &[UnreadContact]) -> tauri::Result<Menu<Wry>> {
    let menu = Menu::new(app)?;
    for contact in unread.iter().take(3) {
        let label = format!("{} ({})", contact.name, contact.count);
        let id = format!("unread:{}", contact.thread_id);
        menu.append(&MenuItem::with_id(app, id, label, true, None::<&str>)?)?;
    }
    if !unread.is_empty() {
        menu.append(&PredefinedMenuItem::separator(app)?)?;
    }
    let total: u32 = unread.iter().map(|c| c.count).sum();
    let open_label = if total > 0 {
        format!("Open Proxion ({})", total)
    } else {
        "Open Proxion".to_string()
    };
    menu.append(&MenuItem::with_id(app, "open", open_label, true, None::<&str>)?)?;
    menu.append(&PredefinedMenuItem::separator(app)?)?;
    menu.append(&MenuItem::with_id(app, "quit", "Quit Proxion", true, None::<&str>)?)?;
    Ok(menu)
}

fn show_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        win.show().ok();
        win.set_focus().ok();
    }
}

fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let mut tray = TrayIconBuilder::with_id(TRAY_ID)
        .menu(&build_tray_menu(app, &[])?)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "open" => show_main_window(app),
            "quit" => {
                hide_main_window(app);
                shutdown_gateway(app);
                app.exit(0);
            }
            id if id.starts_with("unread:") => {
                let thread_id = id.strip_prefix("unread:").unwrap_or("");
                show_main_window(app);
                if let Some(win) = app.get_webview_window("main") {
                    win.emit("navigate-to-thread", thread_id).ok();
                }
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        // Full color everywhere: a macOS template icon keeps only the alpha
        // channel, which would flatten the logo into a solid hexagon.
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    Ok(())
}

#[tauri::command]
fn update_tray_unread(
    app: AppHandle,
    contacts: Vec<UnreadContact>,
    state: State<'_, TrayUnreadState>,
) -> Result<(), String> {
    *state.0.lock().unwrap() = contacts.clone();
    let menu = build_tray_menu(&app, &contacts).map_err(|e| e.to_string())?;
    match app.tray_by_id(TRAY_ID) {
        Some(tray) => tray.set_menu(Some(menu)).map_err(|e| e.to_string()),
        None => Ok(()),
    }
}

// ── Deep link ─────────────────────────────────────────────────────────────────

#[tauri::command]
fn consume_pending_deep_link(state: State<'_, PendingDeepLink>) -> Option<String> {
    state.0.lock().unwrap().take()
}

const AUTOSTART_FLAG: &str = "--autostart";

/// Pick the deep link out of the launch arguments (argv[0] already removed).
///
/// A "%1"-quoting break in the OS URL-scheme registration can smuggle extra argv
/// tokens, so apart from the known autostart flag the arguments must be exactly
/// one proxion:// URL of sane length with no whitespace, quotes or control chars.
fn parse_deep_link<I, S>(args: I) -> Option<String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut found: Option<String> = None;
    for arg in args {
        let a = arg.as_ref();
        if a == AUTOSTART_FLAG {
            continue;
        }
        if found.is_some() {
            return None;
        }
        found = Some(a.to_string());
    }
    found.filter(|a| {
        a.starts_with("proxion://")
            && a.len() <= 2048
            && !a
                .chars()
                .any(|c| c.is_whitespace() || c.is_control() || c == '"' || c == '\'')
    })
}

fn focus_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        win.show().ok();
        win.unminimize().ok();
        win.set_focus().ok();
    }
}

// ── Install kind + updater target ───────────────────────────────────────────

/// How this copy was installed. Keyed only by OS and arch, the updater would
/// hand every Windows install the manifest's default artifact (an NSIS user
/// gets the MSI, a second install behind a UAC prompt) and offer deb/rpm
/// installs an update it cannot apply.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum InstallKind {
    WindowsNsis,
    WindowsMsi,
    LinuxAppImage,
    /// deb or rpm: updated by the system package manager.
    LinuxPackage,
    Other,
}

fn install_kind(
    os: &str,
    exe_dir: &std::path::Path,
    appimage: Option<&std::ffi::OsStr>,
) -> InstallKind {
    match os {
        // The NSIS installer leaves uninstall.exe next to the app; MSI does not.
        "windows" if exe_dir.join("uninstall.exe").is_file() => InstallKind::WindowsNsis,
        "windows" => InstallKind::WindowsMsi,
        "linux" if appimage.is_some_and(|a| !a.is_empty()) => InstallKind::LinuxAppImage,
        "linux" => InstallKind::LinuxPackage,
        _ => InstallKind::Other,
    }
}

fn current_install_kind() -> InstallKind {
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.to_path_buf()))
        .unwrap_or_default();
    install_kind(
        std::env::consts::OS,
        &exe_dir,
        std::env::var_os("APPIMAGE").as_deref(),
    )
}

/// The updater's default latest.json key, "<os>-<arch>".
fn updater_base_target(os: &str, arch: &str) -> Option<String> {
    let os = match os {
        "linux" => "linux",
        "macos" => "darwin",
        "windows" => "windows",
        _ => return None,
    };
    let arch = match arch {
        "x86_64" => "x86_64",
        "aarch64" => "aarch64",
        "x86" => "i686",
        "arm" => "armv7",
        _ => return None,
    };
    Some(format!("{os}-{arch}"))
}

/// The latest.json platform key for this install ("windows-x86_64-nsis"), from
/// the updater's default "<os>-<arch>". None keeps the default key.
fn updater_target_for(kind: InstallKind, base: Option<String>) -> Option<String> {
    let base = base?;
    match kind {
        InstallKind::WindowsNsis => Some(format!("{base}-nsis")),
        InstallKind::WindowsMsi => Some(format!("{base}-msi")),
        InstallKind::LinuxAppImage => Some(format!("{base}-appimage")),
        InstallKind::LinuxPackage | InstallKind::Other => None,
    }
}

fn self_update_supported(kind: InstallKind) -> bool {
    kind != InstallKind::LinuxPackage
}

#[tauri::command]
fn updates_supported() -> bool {
    self_update_supported(current_install_kind())
}

/// The manifest key the web code passes to the updater's check.
#[tauri::command]
fn updater_target() -> Option<String> {
    updater_target_for(
        current_install_kind(),
        updater_base_target(std::env::consts::OS, std::env::consts::ARCH),
    )
}

// ── proxion:// registration ───────────────────────────────────────────────────

const URL_SCHEME: &str = "proxion";

/// The scheme is not registered at install time on Windows or Linux,
/// so the app points the scheme at its own executable on every launch. That
/// also follows the app when an update or reinstall moves it.
#[cfg(any(target_os = "windows", test))]
fn windows_scheme_command(exe: &str) -> Option<String> {
    if exe.is_empty() || exe.contains('"') || exe.chars().any(|c| c.is_control()) {
        return None;
    }
    Some(format!("\"{exe}\" \"%1\""))
}

#[cfg(target_os = "windows")]
fn register_url_scheme() {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let Some(cmd) = std::env::current_exe()
        .ok()
        .and_then(|e| e.to_str().and_then(windows_scheme_command))
    else {
        return;
    };
    let base = format!(r"HKCU\Software\Classes\{URL_SCHEME}");
    let open = format!(r"{base}\shell\open\command");
    let entries: [(&str, &str, &str); 3] = [
        (&base, "", "URL:Proxion Protocol"),
        (&base, "URL Protocol", ""),
        (&open, "", &cmd),
    ];
    for (key, name, value) in entries {
        let mut c = std::process::Command::new("reg");
        c.arg("add").arg(key);
        if name.is_empty() {
            c.arg("/ve");
        } else {
            c.arg("/v").arg(name);
        }
        c.args(["/t", "REG_SZ", "/d", value, "/f"])
            .creation_flags(CREATE_NO_WINDOW);
        if let Err(e) = c.output() {
            eprintln!("[deep-link] could not register {URL_SCHEME}://: {e}");
            return;
        }
    }
}

/// Quote a path for a .desktop Exec line, or None if it cannot be written safely.
#[cfg(any(target_os = "linux", test))]
fn desktop_exec_quote(path: &str) -> Option<String> {
    if path.is_empty() || path.chars().any(|c| c.is_control()) {
        return None;
    }
    let mut out = String::from("\"");
    for c in path.chars() {
        match c {
            // Exec quoting escapes these with a backslash, and the desktop-file
            // string escape then doubles every backslash.
            '"' | '`' | '$' => {
                out.push_str("\\\\");
                out.push(c);
            }
            '\\' => out.push_str("\\\\\\\\"),
            '%' => out.push_str("%%"),
            _ => out.push(c),
        }
    }
    out.push('"');
    Some(out)
}

#[cfg(any(target_os = "linux", test))]
fn desktop_handler_entry(exe: &str) -> Option<String> {
    Some(format!(
        "[Desktop Entry]\nType=Application\nName=Proxion\nExec={} %u\nTerminal=false\nNoDisplay=true\nMimeType=x-scheme-handler/{URL_SCHEME};\n",
        desktop_exec_quote(exe)?
    ))
}

#[cfg(target_os = "linux")]
fn register_url_scheme() {
    // An AppImage runs from a temporary mount; register the image itself.
    let exe = std::env::var("APPIMAGE")
        .ok()
        .filter(|a| !a.is_empty())
        .or_else(|| {
            std::env::current_exe()
                .ok()
                .and_then(|e| e.to_str().map(String::from))
        });
    let Some(entry) = exe.as_deref().and_then(desktop_handler_entry) else {
        return;
    };
    let apps = match std::env::var_os("XDG_DATA_HOME").filter(|v| !v.is_empty()) {
        Some(d) => std::path::PathBuf::from(d).join("applications"),
        None => match std::env::var_os("HOME") {
            Some(h) => std::path::PathBuf::from(h).join(".local/share/applications"),
            None => return,
        },
    };
    let name = "proxion-url-handler.desktop";
    if std::fs::create_dir_all(&apps).is_err() || std::fs::write(apps.join(name), entry).is_err() {
        return;
    }
    let mime = format!("x-scheme-handler/{URL_SCHEME}");
    std::process::Command::new("xdg-mime")
        .args(["default", name, mime.as_str()])
        .output()
        .ok();
}

// macOS registers the scheme through Info.plist (CFBundleURLTypes).
#[cfg(not(any(target_os = "windows", target_os = "linux")))]
fn register_url_scheme() {}

// ── Autostart launch detection ────────────────────────────────────────────────

struct IsAutostartLaunch(bool);

#[tauri::command]
fn is_autostart_launch(state: State<'_, IsAutostartLaunch>) -> bool {
    state.0
}

// ── Quit (clean shutdown) ─────────────────────────────────────────────────────

/// Ask the gateway to shut down and wait for it, killing it only if it does not
/// exit in time. A clean exit flushes the
/// database; a bare kill skipped both, and on macOS/Linux it hit only the
/// onefile launcher and orphaned the real gateway process behind it.
/// If this app dies without calling it, the gateway sees EOF on its stdin and
/// shuts itself down (PROXION_SHUTDOWN_ON_STDIN_EOF).
fn shutdown_gateway(app: &AppHandle) {
    let child = app.state::<GatewayChild>().0.lock().unwrap().take();
    let Some(mut child) = child else { return };
    let flags = app.state::<GatewayFlags>();
    flags.stopping.store(true, Ordering::SeqCst);
    if child.write(b"shutdown\n").is_ok() {
        let deadline = Instant::now() + Duration::from_secs(8);
        while flags.running.load(Ordering::SeqCst) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(50));
        }
    }
    if flags.running.load(Ordering::SeqCst) {
        child.kill().ok();
    }
}

// ── Tray availability (Linux) ─────────────────────────────────────────────────

/// gdbus prints `(true,)` when the queried bus name has an owner.
#[cfg(any(target_os = "linux", test))]
fn name_has_owner_reply(out: &str) -> bool {
    out.trim() == "(true,)"
}

/// The Linux tray icon is a StatusNotifierItem, which only shows when a
/// StatusNotifierWatcher runs on the session bus. KDE Plasma always has one
/// (X11 and Wayland); GNOME only with an AppIndicator extension (Ubuntu ships
/// one, stock GNOME does not). Without it there is no icon to bring a hidden
/// window back, so the close button must quit instead. Checked on each close
/// so enabling the extension later takes effect.
#[cfg(target_os = "linux")]
fn tray_available() -> bool {
    std::process::Command::new("gdbus")
        .args([
            "call", "--session", "--timeout", "2",
            "--dest", "org.freedesktop.DBus",
            "--object-path", "/org/freedesktop/DBus",
            "--method", "org.freedesktop.DBus.NameHasOwner",
            "org.kde.StatusNotifierWatcher",
        ])
        .output()
        .map(|o| o.status.success() && name_has_owner_reply(&String::from_utf8_lossy(&o.stdout)))
        .unwrap_or(false)
}

#[cfg(not(target_os = "linux"))]
fn tray_available() -> bool {
    true
}

fn hide_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        win.hide().ok();
    }
}

#[tauri::command]
fn quit_app(app: AppHandle) {
    hide_main_window(&app);
    shutdown_gateway(&app);
    app.exit(0);
}

/// Stops the gateway before the updater replaces its executable (a running
/// gateway keeps the old binary locked and would outlive the update).
#[tauri::command]
async fn stop_gateway(app: AppHandle) {
    shutdown_gateway(&app);
}

// ── Gateway output ────────────────────────────────────────────────────────────

/// The reason from a "PROXION_GATEWAY_ERROR <kind> <detail>" line the gateway
/// prints when it cannot start (e.g. "port_in_use 8080").
fn parse_gateway_error(line: &str) -> Option<String> {
    line.trim()
        .strip_prefix("PROXION_GATEWAY_ERROR ")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty() && s.len() <= 200)
}

// ── Run ───────────────────────────────────────────────────────────────────────

pub(crate) fn run() {
    let pending_link = parse_deep_link(std::env::args().skip(1));
    let is_autostart = std::env::args().any(|a| a == AUTOSTART_FLAG);

    tauri::Builder::default()
        // Registered first: a second launch forwards its argv here and exits during
        // plugin setup, before our setup could spawn another gateway sidecar.
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            focus_main_window(app);
            if let Some(url) = parse_deep_link(argv.into_iter().skip(1)) {
                if let Some(win) = app.get_webview_window("main") {
                    win.emit("deep-link-invoke", &url).ok();
                }
            }
        }))
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            Some(vec![AUTOSTART_FLAG]),
        ))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(GatewayChild(Mutex::new(None)))
        .manage(GatewayFlags::default())
        .manage(GatewayLock(Mutex::new(LockState::default())))
        .manage(PendingDeepLink(Mutex::new(pending_link)))
        .manage(TrayUnreadState(Mutex::new(vec![])))
        .manage(IsAutostartLaunch(is_autostart))
        // The close button hides the window and the app keeps running in the tray,
        // so messages and calls still arrive. Quit in the tray menu stops it and
        // the gateway; launching Proxion again brings the window back. With no
        // tray to come back from (Linux without a StatusNotifierWatcher) the
        // close button quits.
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    api.prevent_close();
                    window.hide().ok();
                    if !tray_available() {
                        let app = window.app_handle();
                        shutdown_gateway(app);
                        app.exit(0);
                    }
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            show_notification,
            store_pod_credentials,
            clear_pod_credentials,
            update_tray_unread,
            consume_pending_deep_link,
            is_autostart_launch,
            quit_app,
            stop_gateway,
            updates_supported,
            updater_target,
            unlock_gateway,
            gateway_status,
            transfer_export,
            transfer_import,
            transfer_confirm_deleted,
        ])
        .setup(|app| {
            let app_data_dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&app_data_dir).ok();

            build_tray(app.handle())?;

            // Off the main thread: on Windows this shells out to reg.exe.
            if !cfg!(debug_assertions) {
                std::thread::spawn(register_url_scheme);
            }

            // Launched with --autostart: start in the tray, or minimized when
            // there is no tray to open it from.
            if app.state::<IsAutostartLaunch>().0 {
                if let Some(win) = app.get_webview_window("main") {
                    if tray_available() {
                        win.hide().ok();
                    } else {
                        win.minimize().ok();
                    }
                }
            }

            spawn_gateway(app.handle());

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            // Closing the last window ends the event loop; stop the gateway with it.
            if let tauri::RunEvent::Exit = event {
                shutdown_gateway(app);
            }
        });
}

// Start the gateway sidecar and watch it. A crash (non-zero exit we did not ask
// for, not explained by the gateway itself) restarts it after a short pause, up
// to MAX_RESTARTS per RESTART_WINDOW; past that the webview gets
// `gateway-crashed` so it stops promising delivery.
fn spawn_gateway(app_handle: &AppHandle) {
    let app_data_dir = match app_handle.path().app_data_dir() {
        Ok(d) => d,
        Err(e) => {
            eprintln!("[gateway] no app data dir available: {e}");
            return;
        }
    };
    // Pod credentials from the keychain: URL and email go in the env, the
    // password goes to the gateway's stdin right after spawn.
    let pod_css = kread("pod_css_url");
    let pod_email = kread("pod_email");
    let pod_pw = kread("pod_password").map(zeroize::Zeroizing::new);

    match app_handle.shell().sidecar("proxion-gateway") {
        Err(e) => {
            eprintln!("[gateway] sidecar not found: {e}");
            app_handle.emit("gateway-missing", ()).ok();
        }
        Ok(cmd) => {
            let mut env: std::collections::HashMap<String, String> =
                std::collections::HashMap::new();
            env.insert("PROXION_HTTP_PORT".into(), "8080".into());
            env.insert("PROXION_HOST".into(), "127.0.0.1".into());
            env.insert("PROXION_WS_PORT".into(), "7474".into());
            // The webview dials plain ws://127.0.0.1:7474 and cannot accept a
            // self-signed cert, so the loopback sidecar stays on plain ws/http.
            env.insert("PROXION_AUTO_TLS".into(), "0".into());
            // Exit cleanly when this app closes our end of its stdin.
            env.insert("PROXION_SHUTDOWN_ON_STDIN_EOF".into(), "1".into());
            // After a relaunch or update, wait for the previous gateway to
            // release its ports instead of failing on them.
            env.insert("PROXION_BIND_WAIT".into(), "15".into());
            // Start locked, always: the data dir is opened only with the
            // device2 KEK this app writes to stdin (unlock_gateway).
            env.insert("PROXION_REQUIRE_VAULT".into(), "1".into());
            env.insert(
                "PROXION_DATA_DIR".into(),
                app_data_dir.to_string_lossy().to_string(),
            );
            if let Some(v) = pod_css   { env.insert("PROXION_CSS_URL".into(),      v); }
            if let Some(v) = pod_email  { env.insert("PROXION_CSS_EMAIL".into(),    v); }
            let cmd = cmd.envs(env);

            let (mut rx, mut child) = match cmd.spawn() {
                Ok(pair) => pair,
                Err(e) => {
                    eprintln!("[gateway] failed to spawn sidecar: {e}");
                    app_handle.emit("gateway-crashed", ()).ok();
                    return;
                }
            };
            // First line on stdin, ahead of any unlock command (the value is
            // never logged here or by the gateway).
            if let Some(pw) = pod_pw.as_ref() {
                if let Err(e) = gateway_unlock::write_pod_password(&mut child, pw) {
                    eprintln!("[gateway] pod password not sent: {}", e.code());
                }
            }
            drop(pod_pw);
            {
                let lock = app_handle.state::<GatewayLock>();
                let mut st = lock.0.lock().unwrap();
                st.phase = Phase::Starting;
                *app_handle.state::<GatewayChild>().0.lock().unwrap() = Some(child);
                emit_gateway_status(app_handle, &st);
            }
            app_handle.state::<GatewayFlags>().running.store(true, Ordering::SeqCst);

            let app_handle2 = app_handle.clone();
            tauri::async_runtime::spawn(async move {
                // Set once the gateway explained its own failure, so the
                // generic crash toast does not repeat it.
                let mut reported = false;
                while let Some(event) = rx.recv().await {
                    match event {
                        CommandEvent::Stdout(bytes) => {
                            let line = String::from_utf8_lossy(&bytes);
                            let line = line.trim_end_matches(['\r', '\n']);
                            if let Some(err) = parse_gateway_error(line) {
                                reported = true;
                                app_handle2.emit("gateway-error", err).ok();
                            }
                            if let Some(status) = gateway_unlock::parse_status_line(line) {
                                on_gateway_status_line(&app_handle2, &status);
                            }
                            if line.contains("PROXION_GATEWAY_READY") {
                                app_handle2.emit("gateway-ready", ()).ok();
                                // Deliver cold-start deep link now that gateway is up
                                let link = app_handle2
                                    .state::<PendingDeepLink>()
                                    .0.lock()
                                    .unwrap()
                                    .clone();
                                if let Some(url) = link {
                                    app_handle2.emit("deep-link-invoke", &url).ok();
                                }
                            }
                            println!("[gateway] {line}");
                        }
                        CommandEvent::Stderr(bytes) => {
                            let line = String::from_utf8_lossy(&bytes);
                            eprintln!("[gateway] ERR: {}", line.trim_end_matches(['\r', '\n']));
                        }
                        CommandEvent::Terminated(payload) => {
                            eprintln!("[gateway] exited: {:?}", payload.code);
                            {
                                let lock = app_handle2.state::<GatewayLock>();
                                let mut st = lock.0.lock().unwrap();
                                st.phase = Phase::Stopped;
                                emit_gateway_status(&app_handle2, &st);
                            }
                            let flags = app_handle2.state::<GatewayFlags>();
                            flags.running.store(false, Ordering::SeqCst);
                            let stopping = flags.stopping.load(Ordering::SeqCst);
                            if payload.code.unwrap_or(0) != 0 && !reported && !stopping {
                                let again = allow_restart(&mut flags.restarts.lock().unwrap(), Instant::now());
                                if again {
                                    eprintln!("[gateway] restarting after a crash");
                                    let h = app_handle2.clone();
                                    std::thread::spawn(move || {
                                        std::thread::sleep(Duration::from_secs(2));
                                        if !h.state::<GatewayFlags>().stopping.load(Ordering::SeqCst) {
                                            spawn_gateway(&h);
                                        }
                                    });
                                } else {
                                    app_handle2.emit("gateway-crashed", ()).ok();
                                }
                            }
                        }
                        _ => {}
                    }
                }
            });
        }
    }
}

// ── Tests ─────────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::{
        allow_restart, desktop_exec_quote, desktop_handler_entry, install_kind, name_has_owner_reply, parse_deep_link,
        parse_gateway_error, self_update_supported, updater_base_target, updater_target_for,
        windows_scheme_command, InstallKind,
    };
    use std::ffi::OsStr;

    #[test]
    fn restart_cap_allows_three_per_window() {
        use std::time::{Duration, Instant};
        let mut log = Vec::new();
        let t0 = Instant::now();
        assert!(allow_restart(&mut log, t0));
        assert!(allow_restart(&mut log, t0 + Duration::from_secs(1)));
        assert!(allow_restart(&mut log, t0 + Duration::from_secs(2)));
        assert!(!allow_restart(&mut log, t0 + Duration::from_secs(3)));
        // Once the window has passed, a crash restarts again.
        assert!(allow_restart(&mut log, t0 + Duration::from_secs(400)));
    }

    fn tmpdir(tag: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir()
            .join(format!("proxion-app-test-{tag}-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn windows_install_kind_follows_uninstaller() {
        let msi = tmpdir("msi");
        assert_eq!(install_kind("windows", &msi, None), InstallKind::WindowsMsi);
        let nsis = tmpdir("nsis");
        std::fs::write(nsis.join("uninstall.exe"), b"").unwrap();
        assert_eq!(install_kind("windows", &nsis, None), InstallKind::WindowsNsis);
        std::fs::remove_dir_all(&msi).ok();
        std::fs::remove_dir_all(&nsis).ok();
    }

    #[test]
    fn linux_install_kind_follows_appimage_env() {
        let d = std::path::Path::new("/usr/bin");
        assert_eq!(
            install_kind("linux", d, Some(OsStr::new("/home/u/Proxion.AppImage"))),
            InstallKind::LinuxAppImage
        );
        assert_eq!(install_kind("linux", d, None), InstallKind::LinuxPackage);
        assert_eq!(install_kind("linux", d, Some(OsStr::new(""))), InstallKind::LinuxPackage);
        assert_eq!(install_kind("macos", d, None), InstallKind::Other);
    }

    #[test]
    fn tray_watcher_reply_is_parsed() {
        assert!(name_has_owner_reply("(true,)\n"));
        assert!(!name_has_owner_reply("(false,)\n"));
        assert!(!name_has_owner_reply(""));
        assert!(!name_has_owner_reply("Error: GDBus.Error:org.freedesktop.DBus.Error.ServiceUnknown"));
    }

    #[test]
    fn each_install_gets_its_own_manifest_key() {
        let win = || Some("windows-x86_64".to_string());
        assert_eq!(
            updater_target_for(InstallKind::WindowsNsis, win()).as_deref(),
            Some("windows-x86_64-nsis")
        );
        assert_eq!(
            updater_target_for(InstallKind::WindowsMsi, win()).as_deref(),
            Some("windows-x86_64-msi")
        );
        assert_eq!(
            updater_target_for(InstallKind::LinuxAppImage, Some("linux-x86_64".into())).as_deref(),
            Some("linux-x86_64-appimage")
        );
        assert_eq!(updater_target_for(InstallKind::Other, Some("darwin-aarch64".into())), None);
        assert_eq!(updater_target_for(InstallKind::WindowsNsis, None), None);
    }

    #[test]
    fn base_target_matches_the_manifest_keys() {
        assert_eq!(updater_base_target("windows", "x86_64").as_deref(), Some("windows-x86_64"));
        assert_eq!(updater_base_target("macos", "aarch64").as_deref(), Some("darwin-aarch64"));
        assert_eq!(updater_base_target("linux", "x86_64").as_deref(), Some("linux-x86_64"));
        assert_eq!(updater_base_target("freebsd", "x86_64"), None);
    }

    #[test]
    fn package_manager_installs_do_not_self_update() {
        assert!(!self_update_supported(InstallKind::LinuxPackage));
        assert!(self_update_supported(InstallKind::LinuxAppImage));
        assert!(self_update_supported(InstallKind::WindowsNsis));
        assert!(self_update_supported(InstallKind::WindowsMsi));
        assert!(self_update_supported(InstallKind::Other));
    }

    #[test]
    fn windows_scheme_command_quotes_exe_and_arg() {
        assert_eq!(
            windows_scheme_command(r"C:\Users\a b\AppData\Local\Proxion\Proxion.exe").as_deref(),
            Some(r#""C:\Users\a b\AppData\Local\Proxion\Proxion.exe" "%1""#)
        );
        assert_eq!(windows_scheme_command(r#"C:\a"b\x.exe"#), None);
        assert_eq!(windows_scheme_command(""), None);
    }

    #[test]
    fn desktop_exec_quoting() {
        assert_eq!(desktop_exec_quote("/usr/bin/proxion-app").as_deref(), Some(r#""/usr/bin/proxion-app""#));
        assert_eq!(desktop_exec_quote("/opt/a b/x").as_deref(), Some(r#""/opt/a b/x""#));
        assert_eq!(desktop_exec_quote("/o/50%/x").as_deref(), Some(r#""/o/50%%/x""#));
        assert_eq!(desktop_exec_quote("/o/$x").as_deref(), Some(r#""/o/\\$x""#));
        assert_eq!(desktop_exec_quote(r"/o/a\b").as_deref(), Some(r#""/o/a\\\\b""#));
        assert_eq!(desktop_exec_quote("/o/a\nb"), None);
        assert_eq!(desktop_exec_quote(""), None);
        let e = desktop_handler_entry("/home/u/Proxion.AppImage").unwrap();
        assert!(e.contains("Exec=\"/home/u/Proxion.AppImage\" %u\n"));
        assert!(e.contains("MimeType=x-scheme-handler/proxion;\n"));
    }

    #[test]
    fn gateway_error_line_is_parsed() {
        assert_eq!(
            parse_gateway_error("PROXION_GATEWAY_ERROR port_in_use 8080\r"),
            Some("port_in_use 8080".to_string())
        );
        assert_eq!(parse_gateway_error("PROXION_GATEWAY_READY"), None);
        assert_eq!(parse_gateway_error("PROXION_GATEWAY_ERROR "), None);
        assert_eq!(parse_gateway_error("  Web UI  : http://127.0.0.1:8080"), None);
    }

    #[test]
    fn accepts_single_valid_link() {
        assert_eq!(
            parse_deep_link(["proxion://join/abc123"]),
            Some("proxion://join/abc123".to_string())
        );
    }

    #[test]
    fn accepts_link_alongside_autostart_flag() {
        assert_eq!(
            parse_deep_link(["--autostart", "proxion://join/abc"]),
            Some("proxion://join/abc".to_string())
        );
    }

    #[test]
    fn rejects_smuggled_extra_token() {
        assert_eq!(parse_deep_link(["proxion://join/abc", "--evil"]), None);
        assert_eq!(parse_deep_link(["--evil", "proxion://join/abc"]), None);
    }

    #[test]
    fn rejects_two_links() {
        assert_eq!(parse_deep_link(["proxion://join/a", "proxion://join/b"]), None);
    }

    #[test]
    fn rejects_quote_space_and_control_chars() {
        assert_eq!(parse_deep_link(["proxion://join/a\"b"]), None);
        assert_eq!(parse_deep_link(["proxion://join/a'b"]), None);
        assert_eq!(parse_deep_link(["proxion://join/a b"]), None);
        assert_eq!(parse_deep_link(["proxion://join/a\tb"]), None);
        assert_eq!(parse_deep_link(["proxion://join/a\u{0}b"]), None);
        assert_eq!(parse_deep_link(["proxion://join/a\u{1b}b"]), None);
        assert_eq!(parse_deep_link(["proxion://join/a\u{7f}b"]), None);
    }

    #[test]
    fn rejects_overlong() {
        let max = format!("proxion://{}", "a".repeat(2048 - 10));
        assert_eq!(parse_deep_link([max.as_str()]), Some(max.clone()));
        let over = format!("proxion://{}", "a".repeat(2048 - 9));
        assert_eq!(parse_deep_link([over.as_str()]), None);
    }

    #[test]
    fn rejects_non_proxion_scheme() {
        assert_eq!(parse_deep_link(["https://example.com"]), None);
        assert_eq!(parse_deep_link(["file:///etc/passwd"]), None);
        assert_eq!(parse_deep_link(["PROXION://join/a"]), None);
    }

    #[test]
    fn autostart_alone_or_no_args_is_none() {
        assert_eq!(parse_deep_link(["--autostart"]), None);
        assert_eq!(parse_deep_link(Vec::<String>::new()), None);
    }
}
