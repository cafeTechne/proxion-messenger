// The app as a library: src/main.rs calls run() on desktop, and the Android
// and iOS builds load it through the mobile entry point. `desktop` and
// `mobile` are the cfgs tauri-build sets for the target.

#[cfg(desktop)]
mod desktop;
#[cfg(desktop)]
mod fob;
#[cfg(desktop)]
mod gateway_unlock;
#[cfg(desktop)]
mod transfer;
#[cfg(desktop)]
mod transfer_flow;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(desktop)]
    desktop::run();

    // Mobile runs the web-mode bundle (tauri.android.conf.json): it talks to
    // the pod directly, with no gateway sidecar, keychain, tray or updater.
    #[cfg(mobile)]
    tauri::Builder::default()
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
