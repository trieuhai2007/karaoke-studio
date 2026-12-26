mod media_cache;

use media_cache::{extract_https_host, start_local_media_server, MediaCacheState, MediaCacheStats};
use serde::{Deserialize, Serialize};
use std::fs;
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};
use tauri::{Manager, RunEvent, WebviewUrl, WebviewWindowBuilder};
#[cfg(target_os = "macos")]
use tauri::menu::{MenuBuilder, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder};

/// Live Cloudflare Pages web UI URL (serves index.html and proxies /api/* & /media/* to Worker).
pub const DEFAULT_SHARED_WEB_URL: &str = "https://karaoke-studio-el8.pages.dev";
/// Deployed Cloudflare Worker gateway URL for the shared karaoke library.
pub const DEFAULT_SHARED_GATEWAY_URL: &str = "https://karaoke-media-gateway.karaohyeah.workers.dev";
pub const APP_VERSION: &str = "0.0.1-alpha";
pub const LOCAL_BACKEND_PORT: u16 = 8000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct AppProfile {
    /// "unset" | "shared_cloud" | "personal_local"
    pub mode: String,
    /// Configured shared library web UI URL
    pub gateway_url: String,
    /// Optional local library folder override for personal_local mode
    pub local_cache_dir: String,
    /// Path to karaoke-local repository containing app.py and venv/ (needed when launching from /Applications/)
    pub repo_dir: String,
    /// Max local cache size in GB (0 = unlimited)
    pub max_cache_gb: u32,
}

impl Default for AppProfile {
    fn default() -> Self {
        Self {
            mode: "unified".to_string(),
            gateway_url: DEFAULT_SHARED_WEB_URL.to_string(),
            local_cache_dir: String::new(),
            repo_dir: default_repo_dir(),
            max_cache_gb: 20,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct BackendStatus {
    pub running: bool,
    pub port: u16,
    pub repo_dir: String,
    pub venv_found: bool,
    pub last_error: Option<String>,
}

struct BackendState {
    child: Mutex<Option<Child>>,
    last_error: Mutex<Option<String>>,
}

fn default_repo_dir() -> String {
    if let Ok(env_dir) = std::env::var("KARAOKE_REPO_DIR") {
        let trimmed = env_dir.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        if cwd.join("app.py").is_file() && find_python_in_repo(&cwd).is_some() {
            return cwd.to_string_lossy().to_string();
        }
    }
    String::new()
}

fn resolve_repo_dir(profile: &AppProfile) -> Option<PathBuf> {
    let configured = profile.repo_dir.trim();
    if !configured.is_empty() {
        return Some(PathBuf::from(configured));
    }
    if let Ok(env_dir) = std::env::var("KARAOKE_REPO_DIR") {
        let trimmed = env_dir.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed));
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        if cwd.join("app.py").is_file() {
            return Some(cwd);
        }
    }
    None
}

fn find_python_in_repo(repo_dir: &Path) -> Option<PathBuf> {
    let candidates: &[&str] = if cfg!(windows) {
        &["venv/Scripts/python.exe", ".venv/Scripts/python.exe"]
    } else {
        &["venv/bin/python", ".venv/bin/python"]
    };
    for rel in candidates {
        let p = repo_dir.join(rel);
        if p.is_file() {
            return Some(p);
        }
    }
    None
}

fn profile_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("Cannot resolve config dir: {e}"))?;
    fs::create_dir_all(&dir).map_err(|e| format!("Cannot create config dir: {e}"))?;
    Ok(dir.join("desktop_profile.json"))
}

fn load_profile_internal(app: &tauri::AppHandle) -> AppProfile {
    if let Ok(path) = profile_path(app) {
        if let Ok(raw) = fs::read_to_string(path) {
            if let Ok(mut p) = serde_json::from_str::<AppProfile>(&raw) {
                if p.repo_dir.trim().is_empty() {
                    p.repo_dir = default_repo_dir();
                }
                return p;
            }
        }
    }
    AppProfile::default()
}

fn is_port_open(port: u16) -> bool {
    if let Ok(addr) = format!("127.0.0.1:{port}").parse() {
        return TcpStream::connect_timeout(&addr, Duration::from_millis(250)).is_ok();
    }
    false
}

fn wait_for_port(port: u16, timeout: Duration) -> bool {
    let start = Instant::now();
    while start.elapsed() < timeout {
        if is_port_open(port) {
            return true;
        }
        thread::sleep(Duration::from_millis(150));
    }
    false
}

fn allowed_media_hosts(profile: &AppProfile) -> Vec<String> {
    let mut hosts = Vec::new();
    if let Some(h) = extract_https_host(DEFAULT_SHARED_GATEWAY_URL) {
        hosts.push(h);
    }
    if let Some(h) = extract_https_host(&profile.gateway_url) {
        if !hosts.iter().any(|x| x.eq_ignore_ascii_case(&h)) {
            hosts.push(h);
        }
    }
    hosts
}

fn spawn_local_backend(profile: &AppProfile) -> Result<Option<Child>, String> {
    if is_port_open(LOCAL_BACKEND_PORT) {
        return Ok(None);
    }
    let repo_dir = resolve_repo_dir(profile).ok_or_else(|| {
        "MISSING_VENV: Chưa đặt thư mục repo (repo_dir) chứa app.py và venv/.".to_string()
    })?;
    if !repo_dir.join("app.py").is_file() {
        return Err(format!(
            "MISSING_VENV: Không tìm thấy app.py trong '{}'.",
            repo_dir.to_string_lossy()
        ));
    }
    let python_bin = find_python_in_repo(&repo_dir).ok_or_else(|| {
        format!(
            "MISSING_VENV: Không tìm thấy venv Python trong '{}'. Hãy chọn đúng thư mục repo hoặc tạo venv.",
            repo_dir.to_string_lossy()
        )
    })?;

    let mut cmd = Command::new(&python_bin);
    cmd.current_dir(&repo_dir)
        .args([
            "-m",
            "uvicorn",
            "app:app",
            "--host",
            "127.0.0.1",
            "--port",
            &LOCAL_BACKEND_PORT.to_string(),
        ])
        .env("CLOUD_MODE", "0");
    if !profile.local_cache_dir.trim().is_empty() {
        cmd.env("KARAOKE_CACHE_DIR", profile.local_cache_dir.trim());
    }
    let child = cmd
        .spawn()
        .map_err(|e| format!("Cannot start local FastAPI backend: {e}"))?;
    Ok(Some(child))
}

fn set_backend_error(app: &tauri::AppHandle, err: Option<String>) {
    if let Some(state) = app.try_state::<BackendState>() {
        if let Ok(mut guard) = state.last_error.lock() {
            *guard = err;
        }
    }
}

#[tauri::command]
fn is_admin_build() -> bool {
    cfg!(feature = "admin-mode")
}

#[tauri::command]
fn get_app_profile(app: tauri::AppHandle) -> AppProfile {
    load_profile_internal(&app)
}

#[tauri::command]
fn save_app_profile(app: tauri::AppHandle, profile: AppProfile) -> Result<AppProfile, String> {
    let path = profile_path(&app)?;
    let data = serde_json::to_string_pretty(&profile)
        .map_err(|e| format!("Cannot serialize profile: {e}"))?;
    fs::write(path, data).map_err(|e| format!("Cannot write profile: {e}"))?;
    Ok(profile)
}

#[tauri::command]
fn get_backend_status(app: tauri::AppHandle) -> BackendStatus {
    let profile = load_profile_internal(&app);
    let repo_dir_opt = resolve_repo_dir(&profile);
    let venv_found = repo_dir_opt
        .as_ref()
        .map(|d| d.join("app.py").is_file() && find_python_in_repo(d).is_some())
        .unwrap_or(false);
    let last_error = app
        .try_state::<BackendState>()
        .and_then(|s| s.last_error.lock().ok().and_then(|g| g.clone()));
    BackendStatus {
        running: is_port_open(LOCAL_BACKEND_PORT),
        port: LOCAL_BACKEND_PORT,
        repo_dir: repo_dir_opt
            .map(|d| d.to_string_lossy().to_string())
            .unwrap_or_else(|| profile.repo_dir.clone()),
        venv_found,
        last_error,
    }
}

#[tauri::command]
fn start_local_backend(app: tauri::AppHandle) -> Result<bool, String> {
    let profile = load_profile_internal(&app);
    match spawn_local_backend(&profile) {
        Ok(Some(child)) => {
            set_backend_error(&app, None);
            if let Some(state) = app.try_state::<BackendState>() {
                if let Ok(mut guard) = state.child.lock() {
                    if let Some(mut old) = guard.take() {
                        let _ = old.kill();
                    }
                    *guard = Some(child);
                }
            }
            let _ = wait_for_port(LOCAL_BACKEND_PORT, Duration::from_secs(5));
            Ok(true)
        }
        Ok(None) => {
            set_backend_error(&app, None);
            Ok(false) // Already running
        }
        Err(err) => {
            set_backend_error(&app, Some(err.clone()));
            Err(err)
        }
    }
}

#[tauri::command]
fn cache_song_media(
    app: tauri::AppHandle,
    video_id: String,
    filename: String,
    url: String,
) -> Result<String, String> {
    let profile = load_profile_internal(&app);
    let hosts = allowed_media_hosts(&profile);
    let cache = app
        .try_state::<MediaCacheState>()
        .ok_or_else(|| "Media cache state not initialized".to_string())?;
    cache.ensure_cached(&video_id, &filename, &url, &hosts, profile.max_cache_gb)
}

#[tauri::command]
fn get_media_cache_stats(app: tauri::AppHandle) -> Result<MediaCacheStats, String> {
    let profile = load_profile_internal(&app);
    let cache = app
        .try_state::<MediaCacheState>()
        .ok_or_else(|| "Media cache state not initialized".to_string())?;
    Ok(cache.stats(profile.max_cache_gb))
}

#[derive(Debug, Clone, Serialize)]
pub struct ExportedCookiesResult {
    pub count: usize,
    pub path: String,
    pub cookies_text: String,
}

const YT_LOGIN_URL: &str =
    "https://accounts.google.com/ServiceLogin?service=youtube&continue=https%3A%2F%2Fmusic.youtube.com%2F";

#[tauri::command]
fn open_youtube_login_window(app: tauri::AppHandle) -> Result<bool, String> {
    if let Some(existing) = app.get_webview_window("yt-login") {
        let _ = existing.show();
        let _ = existing.set_focus();
        return Ok(true);
    }
    let parsed = YT_LOGIN_URL
        .parse::<tauri::Url>()
        .map_err(|e| format!("Invalid login URL: {e}"))?;
    let ua = if cfg!(target_os = "macos") {
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15"
    } else {
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
    };
    WebviewWindowBuilder::new(&app, "yt-login", WebviewUrl::External(parsed))
        .title("Đăng nhập Google / YouTube Music")
        .inner_size(520.0, 700.0)
        .user_agent(ua)
        .build()
        .map_err(|e| format!("Không mở được cửa sổ đăng nhập YouTube: {e}"))?;
    Ok(true)
}

#[tauri::command]
fn export_youtube_cookies(app: tauri::AppHandle) -> Result<ExportedCookiesResult, String> {
    let win = app.get_webview_window("yt-login").ok_or_else(|| {
        "Cửa sổ đăng nhập YouTube chưa mở. Hãy bấm 'Đăng nhập YouTube' trước.".to_string()
    })?;

    let mut seen = std::collections::HashSet::new();
    let mut lines = vec![
        "# Netscape HTTP Cookie File".to_string(),
        "# Exported locally by Karaoke Studio Desktop".to_string(),
        String::new(),
    ];
    let mut has_session = false;
    let mut count = 0usize;

    for raw_url in ["https://music.youtube.com/", "https://www.youtube.com/"] {
        if let Ok(u) = raw_url.parse::<tauri::Url>() {
            if let Ok(cookies) = win.cookies_for_url(u) {
                for c in cookies {
                    let name = c.name();
                    let val = c.value();
                    if name.is_empty() || val.is_empty() {
                        continue;
                    }
                    let domain = c.domain().unwrap_or(".youtube.com");
                    let path = c.path().unwrap_or("/");
                    let key = format!("{domain}|{path}|{name}");
                    if !seen.insert(key) {
                        continue;
                    }
                    if matches!(
                        name,
                        "SAPISID" | "__Secure-3PAPISID" | "SID" | "__Secure-3PSID" | "LOGIN_INFO"
                    ) {
                        has_session = true;
                    }
                    let include_sub = if domain.starts_with('.') { "TRUE" } else { "FALSE" };
                    let secure = if c.secure().unwrap_or(true) { "TRUE" } else { "FALSE" };
                    let exp_ts: i64 = c
                        .expires_datetime()
                        .map(|dt| dt.unix_timestamp())
                        .unwrap_or(0);
                    lines.push(format!(
                        "{domain}\t{include_sub}\t{path}\t{secure}\t{exp_ts}\t{name}\t{val}"
                    ));
                    count += 1;
                }
            }
        }
    }

    if !has_session || count < 3 {
        return Err(
            "Chưa thấy phiên đăng nhập Google/YouTube. Hãy hoàn tất đăng nhập tới khi hiện trang YouTube Music rồi bấm lại."
                .to_string(),
        );
    }

    let cookies_text = lines.join("\n") + "\n";
    let profile = load_profile_internal(&app);
    let save_path = if let Some(repo) = resolve_repo_dir(&profile) {
        repo.join("cookies.txt")
    } else {
        let dir = app
            .path()
            .app_config_dir()
            .map_err(|e| format!("Cannot resolve config dir: {e}"))?;
        let _ = fs::create_dir_all(&dir);
        dir.join("cookies.txt")
    };

    fs::write(&save_path, &cookies_text)
        .map_err(|e| format!("Không lưu được cookies.txt: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&save_path, fs::Permissions::from_mode(0o600));
    }
    let _ = win.close();

    Ok(ExportedCookiesResult {
        count,
        path: save_path.to_string_lossy().to_string(),
        cookies_text,
    })
}

#[tauri::command]
fn clear_media_cache(app: tauri::AppHandle) -> Result<u64, String> {
    let cache = app
        .try_state::<MediaCacheState>()
        .ok_or_else(|| "Media cache state not initialized".to_string())?;
    Ok(cache.clear())
}

fn resolve_shared_web_url(profile: &AppProfile) -> String {
    let raw = profile.gateway_url.trim().trim_end_matches('/');
    // Guard against navigating the WebView to the JSON-only Worker origin.
    if raw.is_empty() || raw.contains(".workers.dev") {
        DEFAULT_SHARED_WEB_URL.to_string()
    } else {
        raw.to_string()
    }
}

fn build_init_js(is_admin: bool, cache_base_url: &str) -> String {
    let cache_base_json =
        serde_json::to_string(cache_base_url).unwrap_or_else(|_| "\"\"".to_string());
    let worker_json = serde_json::to_string(DEFAULT_SHARED_GATEWAY_URL)
        .unwrap_or_else(|_| "\"\"".to_string());
    let version_json =
        serde_json::to_string(APP_VERSION).unwrap_or_else(|_| "\"\"".to_string());
    format!(
        "window.__KARAOKE_TAURI__ = true; window.__KARAOKE_ADMIN_BUILD__ = {}; window.__KARAOKE_CACHE_BASE__ = {}; window.__KARAOKE_WORKER_URL__ = {}; window.__KARAOKE_VERSION__ = {};",
        if is_admin { "true" } else { "false" },
        cache_base_json,
        worker_json,
        version_json,
    )
}

#[tauri::command]
fn open_admin_window(app: tauri::AppHandle) -> Result<bool, String> {
    let is_admin = cfg!(feature = "admin-mode");
    let profile = load_profile_internal(&app);
    if !is_admin && profile.mode != "personal_local" {
        return Err("Trang quản lý kho chỉ khả dụng ở bản Admin / Local.".to_string());
    }
    if let Some(existing) = app.get_webview_window("admin") {
        let _ = existing.show();
        let _ = existing.unminimize();
        let _ = existing.set_focus();
        return Ok(true);
    }
    let url = format!("http://127.0.0.1:{LOCAL_BACKEND_PORT}/admin")
        .parse::<tauri::Url>()
        .map_err(|e| format!("Invalid admin URL: {e}"))?;
    let cache_base_url = app
        .try_state::<MediaCacheState>()
        .map(|s| s.base_url())
        .unwrap_or_default();
    let init_js = build_init_js(is_admin, &cache_base_url);
    WebviewWindowBuilder::new(&app, "admin", WebviewUrl::External(url))
        .title("Karaoke Studio — Quản lý kho (Pro)")
        .inner_size(1320.0, 860.0)
        .min_inner_size(960.0, 620.0)
        .initialization_script(&init_js)
        .build()
        .map_err(|e| format!("Không mở được cửa sổ Quản lý kho: {e}"))?;
    Ok(true)
}

#[tauri::command]
fn play_in_main_window(app: tauri::AppHandle, video_id: String) -> Result<bool, String> {
    let vid = video_id.trim();
    if vid.is_empty()
        || vid.len() > 64
        || !vid
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return Err("Mã bài hát không hợp lệ.".to_string());
    }
    let win = app
        .get_webview_window("main")
        .ok_or_else(|| "Không tìm thấy cửa sổ chính Karaoke Studio.".to_string())?;
    let _ = win.show();
    let _ = win.unminimize();
    let _ = win.set_focus();
    let vid_json = serde_json::to_string(vid).unwrap_or_else(|_| "\"\"".to_string());
    let js = format!(
        "window.location.href = '/?play=' + encodeURIComponent({vid_json});"
    );
    let _ = win.eval(&js);
    Ok(true)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let is_admin = cfg!(feature = "admin-mode");
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .manage(BackendState {
            child: Mutex::new(None),
            last_error: Mutex::new(None),
        })
        .invoke_handler(tauri::generate_handler![
            is_admin_build,
            get_app_profile,
            save_app_profile,
            get_backend_status,
            start_local_backend,
            cache_song_media,
            get_media_cache_stats,
            clear_media_cache,
            open_youtube_login_window,
            export_youtube_cookies,
            open_admin_window,
            play_in_main_window,
        ])
        .setup(move |app| {
            #[cfg(target_os = "macos")]
            {
                let app_title = if is_admin {
                    "Karaoke Studio Admin"
                } else {
                    "Karaoke Studio"
                };
                let app_submenu = SubmenuBuilder::new(app, app_title)
                    .about(None)
                    .separator()
                    .hide()
                    .hide_others()
                    .show_all()
                    .separator()
                    .quit()
                    .build()?;
                let edit_submenu = SubmenuBuilder::new(app, "Edit")
                    .undo()
                    .redo()
                    .separator()
                    .cut()
                    .copy()
                    .paste()
                    .select_all()
                    .build()?;
                let reload_item = MenuItemBuilder::with_id("view_reload", "Reload")
                    .accelerator("CmdOrCtrl+R")
                    .build(app)?;
                let force_reload_item =
                    MenuItemBuilder::with_id("view_force_reload", "Force Reload")
                        .accelerator("CmdOrCtrl+Shift+R")
                        .build(app)?;
                #[allow(unused_mut)]
                let mut view_builder = SubmenuBuilder::new(app, "View")
                    .item(&reload_item)
                    .item(&force_reload_item);
                #[cfg(feature = "admin-mode")]
                {
                    let devtools_item =
                        MenuItemBuilder::with_id("view_devtools", "Toggle Developer Tools")
                            .accelerator("Alt+Cmd+I")
                            .build(app)?;
                    view_builder = view_builder.separator().item(&devtools_item);
                }
                let view_submenu = view_builder
                    .separator()
                    .item(&PredefinedMenuItem::fullscreen(app, None)?)
                    .build()?;
                let window_submenu = SubmenuBuilder::new(app, "Window")
                    .minimize()
                    .maximize()
                    .separator()
                    .close_window()
                    .build()?;
                let menu = MenuBuilder::new(app)
                    .items(&[&app_submenu, &edit_submenu, &view_submenu, &window_submenu])
                    .build()?;
                app.set_menu(menu)?;
                app.on_menu_event(|app_handle, event| {
                    let target_win = app_handle
                        .webview_windows()
                        .into_values()
                        .find(|w| w.is_focused().unwrap_or(false))
                        .or_else(|| app_handle.get_webview_window("main"));
                    if let Some(win) = target_win {
                        match event.id().as_ref() {
                            "view_reload" => {
                                let _ = win.eval("window.location.reload()");
                            }
                            "view_force_reload" => {
                                let _ = win.eval(
                                    "try { const u = new URL(window.location.href); u.searchParams.set('_r', Date.now()); window.location.replace(u.toString()); } catch (_) { window.location.reload(); }",
                                );
                            }
                            "view_devtools" => {
                                #[cfg(feature = "admin-mode")]
                                {
                                    if win.is_devtools_open() {
                                        win.close_devtools();
                                    } else {
                                        win.open_devtools();
                                    }
                                }
                            }
                            _ => {}
                        }
                    }
                });
            }

            let profile = load_profile_internal(app.handle());

            // Start local HTTP Range MP3 cache server for shared_cloud desktop playback from SSD.
            let cache_base = app
                .path()
                .app_cache_dir()
                .unwrap_or_else(|_| std::env::temp_dir().join("karaoke-studio-cache"))
                .join("mp3_cache");
            let cache_base_url = match start_local_media_server(cache_base.clone()) {
                Ok(port) => {
                    let state = MediaCacheState::new(cache_base, port);
                    let base = state.base_url();
                    app.manage(state);
                    base
                }
                Err(err) => {
                    eprintln!("[MediaCache] disabled: {err}");
                    String::new()
                }
            };

            let mut backend_ready = false;
            if is_admin || profile.mode == "personal_local" {
                match spawn_local_backend(&profile) {
                    Ok(Some(child)) => {
                        set_backend_error(app.handle(), None);
                        if let Some(state) = app.try_state::<BackendState>() {
                            if let Ok(mut guard) = state.child.lock() {
                                *guard = Some(child);
                            }
                        }
                        backend_ready = wait_for_port(LOCAL_BACKEND_PORT, Duration::from_secs(5));
                    }
                    Ok(None) => {
                        set_backend_error(app.handle(), None);
                        backend_ready = true;
                    }
                    Err(err) => {
                        eprintln!("[LocalBackend] {err}");
                        set_backend_error(app.handle(), Some(err));
                    }
                }
            }

            let init_js = build_init_js(is_admin, &cache_base_url);

            // Create main window with initialization_script so flags persist across every navigation.
            // If Admin/Local couldn't find venv/repo_dir, fall back to self-contained setup.html (no /static/* paths).
            let use_bundled_fallback = (is_admin || profile.mode == "personal_local") && !backend_ready;
            let parsed_url = if use_bundled_fallback {
                WebviewUrl::App("setup.html".into())
            } else {
                let target_url = if is_admin || profile.mode == "personal_local" {
                    format!("http://127.0.0.1:{LOCAL_BACKEND_PORT}/")
                } else {
                    resolve_shared_web_url(&profile)
                };
                target_url
                    .parse::<tauri::Url>()
                    .map(WebviewUrl::External)
                    .unwrap_or_else(|_| WebviewUrl::App("setup.html".into()))
            };

            if let Some(win) = app.get_webview_window("main") {
                let _ = win.eval(&init_js);
                if let WebviewUrl::External(url) = parsed_url {
                    let _ = win.navigate(url);
                }
            } else {
                WebviewWindowBuilder::new(app, "main", parsed_url)
                    .title(if is_admin {
                        "Karaoke Studio Admin"
                    } else {
                        "Karaoke Studio"
                    })
                    .inner_size(1280.0, 800.0)
                    .min_inner_size(900.0, 620.0)
                    .initialization_script(&init_js)
                    .build()
                    .map_err(|e| format!("Failed to create main window: {e}"))?;
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Karaoke Studio desktop");

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            if let Some(state) = app_handle.try_state::<BackendState>() {
                if let Ok(mut guard) = state.child.lock() {
                    if let Some(mut child) = guard.take() {
                        let _ = child.kill();
                    }
                }
            }
        }
    });
}
