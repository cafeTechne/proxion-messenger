"""Static checks on the Tauri wrapper's IPC surface, permissions and CSP.

Plain file reads only: keeps the desktop shell's exposed commands in sync with
what the web client actually calls, and pins the permission/CSP hardening.
"""
import json
import os
import re

_HERE = os.path.dirname(os.path.abspath(__file__))
_ROOT = os.path.normpath(os.path.join(_HERE, "..", ".."))
_WEB = os.path.join(_ROOT, "web")
_TAURI = os.path.join(_ROOT, "tauri-app", "src-tauri")
_MAIN_RS = os.path.join(_TAURI, "src", "desktop.rs")
_CONF = os.path.join(_TAURI, "tauri.conf.json")
_CAPS = os.path.join(_TAURI, "capabilities")

_REPO_URL_RE = r"^https://github\.com/cafeTechne/proxion-messenger"

# Registered commands with no web caller, each with a reason.
_UNUSED_OK = {
    "quit_app": "tray 'quit' menu item handles exit in Rust; kept for IPC parity",
    # Data dir move (D12): the screens that call these are still to come.
    "transfer_export": "move UI not built yet",
    "transfer_import": "move UI not built yet",
    "transfer_confirm_deleted": "move UI not built yet",
}


def _read(path):
    with open(path, encoding="utf-8") as f:
        return f.read()


def _web_sources():
    for name in sorted(os.listdir(_WEB)):
        if name.endswith(".js") and not name.endswith(".test.js"):
            yield name, _read(os.path.join(_WEB, name))


def _invoked_commands():
    pat = re.compile(r"""\binvoke\(\s*(['"])([^'"]+)\1""")
    found = {}
    for name, src in _web_sources():
        for m in pat.finditer(src):
            cmd = m.group(2)
            if cmd.startswith("plugin:"):
                continue
            found.setdefault(cmd, name)
    return found


def _registered_commands():
    src = _read(_MAIN_RS)
    m = re.search(r"generate_handler!\[(.*?)\]", src, re.S)
    assert m, "generate_handler![...] not found in desktop.rs"
    return {c.strip() for c in m.group(1).split(",") if c.strip()}


def _conf():
    return json.loads(_read(_CONF))


def _about_url():
    src = _read(os.path.join(_WEB, "setup-account-settings.js"))
    m = re.search(
        r"#settings-about-website-btn'.*?const url = '([^']+)'", src, re.S
    )
    assert m, "About website handler not found in web/setup-account-settings.js"
    return m.group(1)


def test_every_invoked_command_is_registered():
    registered = _registered_commands()
    invoked = _invoked_commands()
    assert invoked, "no Tauri invoke() calls found; regex likely stale"
    missing = {c: f for c, f in invoked.items() if c not in registered}
    assert not missing, f"invoked but not registered in desktop.rs: {missing}"


def test_every_registered_command_is_used():
    registered = _registered_commands()
    invoked = set(_invoked_commands())
    unused = registered - invoked - set(_UNUSED_OK)
    assert not unused, f"registered but never invoked by web/ (dead IPC): {sorted(unused)}"
    stale = set(_UNUSED_OK) - registered
    assert not stale, f"_UNUSED_OK lists unregistered commands: {sorted(stale)}"


def test_no_pod_credential_readback():
    src = _read(_MAIN_RS)
    assert "load_pod_credentials" not in src


def test_capabilities_are_minimal():
    """The web code may reach only these plugin commands; the app's own
    commands are checked against web/ above. Desktop plugins live in a
    capability limited to desktop platforms, so a mobile build has none."""
    assert sorted(os.listdir(_CAPS)) == ["default.json", "desktop.json"]
    caps = {name: json.loads(_read(os.path.join(_CAPS, name))) for name in ("default.json", "desktop.json")}
    for cap in caps.values():
        assert cap["windows"] == ["main"]
        assert "remote" not in cap, "no remote origin may call into the app"
    assert "platforms" not in caps["default.json"]
    assert caps["default.json"]["permissions"] == ["core:event:default"]
    assert sorted(caps["desktop.json"]["platforms"]) == ["linux", "macOS", "windows"]
    assert caps["desktop.json"]["permissions"] == [
        "autostart:allow-enable",
        "autostart:allow-disable",
        "autostart:allow-is-enabled",
        "process:allow-restart",
        "updater:allow-check",
        "updater:allow-download-and-install",
        "shell:allow-open",
    ]


def test_about_url_matches_shell_open_scope():
    scope = _conf()["plugins"]["shell"]["open"]
    assert isinstance(scope, str) and scope.startswith(_REPO_URL_RE)
    url = _about_url()
    assert re.match(scope, url), f"{url!r} not allowed by shell.open {scope!r}"


def test_webview_origin_is_unchanged():
    """Windows served the app from https://tauri.localhost; keeping that origin
    keeps existing local data and the gateway's origin check."""
    (win,) = _conf()["app"]["windows"]
    assert win["label"] == "main" and win["useHttpsScheme"] is True


def test_csp_script_src_and_frame_ancestors():
    csp = _conf()["app"]["security"]["csp"]
    directives = {}
    for part in csp.split(";"):
        tokens = part.split()
        if tokens:
            directives[tokens[0]] = tokens[1:]
    script = directives.get("script-src")
    assert script is not None, "CSP has no script-src"
    assert "'self'" in script
    assert "'unsafe-inline'" not in script
    assert "'unsafe-eval'" not in script
    # Tauri 2 sends this CSP only with HTML documents, so the page cannot
    # compile WebAssembly while the wasm Workers, whose scripts arrive without
    # a CSP, can: App Lock's Argon2 Worker (checked in Chromium and WebKitGTK)
    # and the post-quantum Worker, which uses the same mechanism and falls
    # back to noble on the page if an engine refuses it.
    assert "'wasm-unsafe-eval'" not in script
    assert directives.get("frame-ancestors") == ["'none'"]


def _csp_directives(csp):
    out = {}
    for part in csp.split(";"):
        tokens = part.split()
        if tokens:
            out[tokens[0]] = tokens[1:]
    return out


def test_csp_allows_inline_media_like_the_gateway():
    # Voice messages play from data: URLs and video attachments are probed
    # through blob: URLs; without media-src the webview falls back to
    # default-src 'self' and blocks both.
    d = _csp_directives(_conf()["app"]["security"]["csp"])
    for directive in ("img-src", "media-src"):
        assert directive in d, f"Tauri CSP has no {directive}"
        for src in ("'self'", "data:", "blob:"):
            assert src in d[directive], f"{directive} lacks {src}"
    assert d.get("object-src") == ["'none'"]


def test_close_button_hides_to_tray_and_quit_still_stops_gateway():
    src = _read(_MAIN_RS)
    m = re.search(r"\.on_window_event\(.*?\n        \}\)", src, re.S)
    assert m, "no on_window_event handler: the window X quits the app"
    handler = m.group(0)
    assert "CloseRequested" in handler and "prevent_close()" in handler
    assert ".hide()" in handler
    # Real quits (tray Quit, quit_app, the Exit run event) still stop the gateway.
    tray_quit = re.search(r'"quit" => \{(.*?)\}', src, re.S)
    assert tray_quit and "shutdown_gateway(app)" in tray_quit.group(1)
    assert re.search(r"RunEvent::Exit = event \{\s*shutdown_gateway\(app\)", src)


def test_close_quits_on_linux_without_a_tray():
    """GNOME without an AppIndicator extension shows no tray icon, so hiding the
    window on close would leave Proxion running with no way back to it."""
    src = _read(_MAIN_RS)
    m = re.search(r"\.on_window_event\(.*?\n        \}\)", src, re.S)
    assert m and "if !tray_available()" in m.group(0)
    assert "shutdown_gateway(app)" in m.group(0) and "app.exit(0)" in m.group(0)
    linux = re.search(r'#\[cfg\(target_os = "linux"\)\]\s*fn tray_available\(\).*?\n\}', src, re.S)
    assert linux and "org.kde.StatusNotifierWatcher" in linux.group(0)
    # Autostart without a tray starts minimized, not hidden.
    auto = re.search(r"IsAutostartLaunch>\(\)\.0 \{(.*?)\n            \}", src, re.S)
    assert auto and "tray_available()" in auto.group(1) and "minimize()" in auto.group(1)


def test_updater_picks_the_installed_artifact():
    src = _read(_MAIN_RS)
    main_js = _read(os.path.join(_WEB, "main.js"))
    assert "invoke('updater_target')" in main_js and "check(target ? { target } : {})" in main_js, \
        "updater uses the manifest default for every install"
    for suffix in ('"{base}-nsis"', '"{base}-msi"', '"{base}-appimage"'):
        assert suffix in src
    # Old clients without a per-install key read the plain key: NSIS is the
    # primary Windows download, so that key must point at the NSIS bundle.
    wf = _read(os.path.join(_ROOT, ".github", "workflows", "release.yml"))
    assert re.search(r"^\s*updaterJsonPreferNsis:\s*true\s*$", wf, re.M)
    assert re.search(r"^\s*includeUpdaterJson:\s*true\s*$", wf, re.M)
    # Installs still on the previous major version update from the same files.
    assert _conf()["bundle"]["createUpdaterArtifacts"] == "v1Compatible"


def test_package_manager_installs_skip_the_updater():
    main_js = _read(os.path.join(_WEB, "main.js"))
    assert "invoke('updates_supported')" in main_js
    assert "update.packageManaged" in main_js
    en = json.loads(_read(os.path.join(_WEB, "locales", "en.json")))
    assert en.get("update.packageManaged")


def test_proxion_scheme_is_registered_on_every_platform():
    src = _read(_MAIN_RS)
    for os_name in ("windows", "linux"):
        assert re.search(
            r'#\[cfg\(target_os = "%s"\)\]\s*fn register_url_scheme\(\)' % os_name, src
        ), f"no proxion:// registration on {os_name}"
    assert "std::thread::spawn(register_url_scheme)" in src
    plist = _read(os.path.join(_TAURI, "Info.plist"))
    assert re.search(r"<key>CFBundleURLSchemes</key>\s*<array>\s*<string>proxion</string>", plist)
    # Tauri v1 never ran this NSIS hook file (and it named the wrong exe).
    assert not os.path.exists(os.path.join(_TAURI, "nsis-hooks.nsh"))


def test_macos_permission_prompts_name_calls():
    """macOS shows these strings when asking for the mic and camera; both are
    used by calls (voice, video, screen share), not just voice notes and QR."""
    plist = _read(os.path.join(_TAURI, "Info.plist"))
    mic = re.search(r"<key>NSMicrophoneUsageDescription</key>\s*<string>([^<]+)</string>", plist)
    cam = re.search(r"<key>NSCameraUsageDescription</key>\s*<string>([^<]+)</string>", plist)
    assert mic and "call" in mic.group(1).lower()
    assert cam and "video call" in cam.group(1).lower()
