use serde::{Deserialize, Serialize};
use std::fs;
use std::net::TcpStream;
use std::path::PathBuf;
use std::process::{Child, Command};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{Manager, RunEvent, WebviewUrl, WebviewWindowBuilder};

/// Live Cloudflare Pages web UI URL (serves index.html and proxies /api/* & /media/* to Worker).
pub const DEFAULT_SHARED_WEB_URL: &str = "https://karaoke-studio-el8.pages.dev";
/// Deployed Cloudflare Worker gateway URL for the shared karaoke library.
pub const DEFAULT_SHARED_GATEWAY_URL: &str = "https://karaoke-media-gateway.karaohyeah.workers.dev";
pub const LOCAL_BACKEND_PORT: u16 = 8000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct AppProfile {
    /// "unset" | "shared_cloud" | "personal_local"
    pub mode: String,
    /// Configured shared library / Cloudflare Worker URL
    pub gateway_url: String,
    /// Optional local library folder override for personal_local mode
    pub local_cache_dir: String,
    /// Max local cache size in GB (0 = unlimited)
    pub max_cache_gb: u32,
}

impl Default for AppProfile {
    fn default() -> Self {
        Self {
            mode: "unset".to_string(),
            gateway_url: DEFAULT_SHARED_WEB_URL.to_string(),
            local_cache_dir: String::new(),
            max_cache_gb: 20,
        }
    }
}

struct BackendState(Mutex<Option<Child>>);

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
            if let Ok(p) = serde_json::from_str::<AppProfile>(&raw) {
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

fn find_python_bin() -> &'static str {
    if PathBuf::from("./venv/bin/python").exists() {
        "./venv/bin/python"
    } else if PathBuf::from("venv/Scripts/python.exe").exists() {
        "venv/Scripts/python.exe"
    } else if cfg!(windows) {
        "python"
    } else {
        "python3"
    }
}

fn spawn_local_backend(profile: &AppProfile) -> Result<Option<Child>, String> {
    if is_port_open(LOCAL_BACKEND_PORT) {
        return Ok(None);
    }
    let mut cmd = Command::new(find_python_bin());
    cmd.args([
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
fn start_local_backend(app: tauri::AppHandle) -> Result<bool, String> {
    let profile = load_profile_internal(&app);
    match spawn_local_backend(&profile)? {
        Some(child) => {
            if let Some(state) = app.try_state::<BackendState>() {
                if let Ok(mut guard) = state.0.lock() {
                    if let Some(mut old) = guard.take() {
                        let _ = old.kill();
                    }
                    *guard = Some(child);
                }
            }
            Ok(true)
        }
        None => Ok(false), // Already running
    }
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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let is_admin = cfg!(feature = "admin-mode");
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .manage(BackendState(Mutex::new(None)))
        .invoke_handler(tauri::generate_handler![
            is_admin_build,
            get_app_profile,
            save_app_profile,
            start_local_backend,
        ])
        .setup(move |app| {
            let profile = load_profile_internal(app.handle());
            if is_admin || profile.mode == "personal_local" {
                if let Ok(Some(child)) = spawn_local_backend(&profile) {
                    if let Some(state) = app.try_state::<BackendState>() {
                        if let Ok(mut guard) = state.0.lock() {
                            *guard = Some(child);
                        }
                    }
                }
            }

            let init_js = format!(
                "window.__KARAOKE_TAURI__ = true; window.__KARAOKE_ADMIN_BUILD__ = {};",
                if is_admin { "true" } else { "false" }
            );

            // Inject build-mode flags before frontend scripts execute.
            if let Some(win) = app.get_webview_window("main") {
                let target_url = if is_admin || profile.mode == "personal_local" {
                    format!("http://127.0.0.1:{LOCAL_BACKEND_PORT}/")
                } else {
                    resolve_shared_web_url(&profile)
                };
                let _ = win.eval(&init_js);
                if let Ok(url) = target_url.parse::<tauri::Url>() {
                    let _ = win.navigate(url);
                }
            } else {
                let target_url = if is_admin || profile.mode == "personal_local" {
                    format!("http://127.0.0.1:{LOCAL_BACKEND_PORT}/")
                } else {
                    resolve_shared_web_url(&profile)
                };
                let parsed = target_url
                    .parse::<tauri::Url>()
                    .map(WebviewUrl::External)
                    .unwrap_or_else(|_| WebviewUrl::App("index.html".into()));
                let _ = WebviewWindowBuilder::new(app, "main", parsed)
                    .title(if is_admin {
                        "Karaoke Studio Admin"
                    } else {
                        "Karaoke Studio"
                    })
                    .inner_size(1280.0, 800.0)
                    .min_inner_size(900.0, 620.0)
                    .initialization_script(&init_js)
                    .build();
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Karaoke Studio desktop");

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            if let Some(state) = app_handle.try_state::<BackendState>() {
                if let Ok(mut guard) = state.0.lock() {
                    if let Some(mut child) = guard.take() {
                        let _ = child.kill();
                    }
                }
            }
        }
    });
}
