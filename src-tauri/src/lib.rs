use tauri::Manager;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{TrayIconBuilder, TrayIconEvent, MouseButton, MouseButtonState};
use tauri::{AppHandle, PhysicalPosition, WindowEvent};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
use reqwest::Client;
use reqwest::multipart::{Form, Part};
use base64::Engine;
use base64::engine::general_purpose;

use std::fs;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use tauri::{Emitter, State};

mod capture;
mod config;
use config::{AppConfig, load_config, save_config};

#[tauri::command]
fn get_app_config() -> AppConfig {
    load_config()
}

/// Saves the settings. Fields that are not sent (null) keep their stored value;
/// to clear a field, send an empty string.
#[tauri::command]
fn set_app_config(new_config: AppConfig) -> Result<(), String> {
    let mut config = load_config();
    if new_config.api_token.is_some() {
        config.api_token = new_config.api_token;
    }
    if new_config.capture_hotkey.is_some() {
        config.capture_hotkey = new_config.capture_hotkey;
    }
    if new_config.upload_url.is_some() {
        config.upload_url = new_config.upload_url;
    }
    if new_config.upload_key.is_some() {
        config.upload_key = new_config.upload_key;
    }
    save_config(&config)
}

/// Uploads a PNG (base64) to the screenshot Worker and returns the public link.
#[tauri::command]
async fn upload_screenshot(png_base64: String) -> Result<String, String> {
    let config = load_config();
    let base = config
        .upload_url
        .filter(|s| !s.trim().is_empty())
        .ok_or("Upload URL is not set. Open Settings and fill it in.")?;
    let key = config
        .upload_key
        .filter(|s| !s.trim().is_empty())
        .ok_or("Upload key is not set. Open Settings and fill it in.")?;

    let bytes = general_purpose::STANDARD
        .decode(&png_base64)
        .map_err(|e| format!("Failed to decode image: {}", e))?;

    let response = Client::new()
        .put(format!("{}/upload", base.trim().trim_end_matches('/')))
        .bearer_auth(key.trim())
        .header("content-type", "image/png")
        .body(bytes)
        .send()
        .await
        .map_err(|e| format!("Could not reach the upload server: {}", e))?;

    let status = response.status();
    let text = response.text().await.unwrap_or_default();
    if !status.is_success() {
        let reason = match status.as_u16() {
            401 => "wrong upload key".to_string(),
            413 => "image is too large (max 25 MB)".to_string(),
            _ => text,
        };
        return Err(format!("Upload failed ({}): {}", status.as_u16(), reason));
    }

    serde_json::from_str::<serde_json::Value>(&text)
        .ok()
        .and_then(|v| v.get("url").and_then(|u| u.as_str().map(String::from)))
        .ok_or_else(|| "The server did not return a link.".to_string())
}

#[tauri::command]
fn read_file_as_base64(path: String) -> Result<String, String> {
    let file_data = fs::read(&path).map_err(|e| e.to_string())?;
    Ok(general_purpose::STANDARD.encode(file_data))
}

#[tauri::command]
fn save_file_base64(path: String, data_base64: String) -> Result<(), String> {
    let bytes = general_purpose::STANDARD
        .decode(&data_base64)
        .map_err(|e| format!("Failed to decode image: {}", e))?;
    fs::write(&path, bytes).map_err(|e| format!("Failed to save file: {}", e))
}

// Keep in sync with DEFAULT_HOTKEY in src/platform.ts
#[cfg(target_os = "macos")]
const DEFAULT_CAPTURE_HOTKEY: &str = "Cmd+Alt+S";
#[cfg(not(target_os = "macos"))]
const DEFAULT_CAPTURE_HOTKEY: &str = "Ctrl+Alt+S";

/// While true, pressing the hotkey only notifies the settings screen (no capture).
static HOTKEY_TEST_MODE: AtomicBool = AtomicBool::new(false);

/// Last error while registering the hotkey (e.g. already used by another program).
#[derive(Default)]
struct HotkeyStatus {
    error: Mutex<Option<String>>,
}

#[derive(serde::Serialize)]
struct HotkeyInfo {
    hotkey: String,
    error: Option<String>,
}

fn saved_hotkey() -> String {
    load_config()
        .capture_hotkey
        .unwrap_or_else(|| DEFAULT_CAPTURE_HOTKEY.to_string())
}

fn register_capture_hotkey(app: &AppHandle, hotkey: &str) -> Result<(), String> {
    let shortcuts = app.global_shortcut();
    let _ = shortcuts.unregister_all();
    shortcuts
        .on_shortcut(hotkey, |app, _shortcut, event| {
            if event.state() != ShortcutState::Pressed {
                return;
            }
            if HOTKEY_TEST_MODE.load(Ordering::SeqCst) {
                let _ = app.emit_to("main", "hotkey-test-pressed", ());
                return;
            }
            let app = app.clone();
            std::thread::spawn(move || {
                if let Err(e) = capture::start_capture(&app, "editor") {
                    eprintln!("Capture failed: {e}");
                }
            });
        })
        .map_err(|e| format!("Invalid hotkey or already in use by another program ({e})"))
}

fn set_hotkey_error(app: &AppHandle, error: Option<String>) {
    *app.state::<HotkeyStatus>().error.lock().unwrap() = error;
}

/// Active hotkey + registration error (the UI warns when the hotkey is not in effect).
#[tauri::command]
fn get_hotkey_info(status: State<HotkeyStatus>) -> HotkeyInfo {
    HotkeyInfo {
        hotkey: saved_hotkey(),
        error: status.error.lock().unwrap().clone(),
    }
}

/// Sets and saves the new hotkey. If it fails, the previous hotkey stays active.
#[tauri::command]
fn set_capture_hotkey(app: AppHandle, hotkey: String) -> Result<(), String> {
    HOTKEY_TEST_MODE.store(false, Ordering::SeqCst);
    if let Err(e) = register_capture_hotkey(&app, &hotkey) {
        let previous = saved_hotkey();
        let restored = register_capture_hotkey(&app, &previous);
        set_hotkey_error(&app, restored.err());
        return Err(e);
    }
    set_hotkey_error(&app, None);
    let mut config = load_config();
    config.capture_hotkey = Some(hotkey);
    save_config(&config)
}

/// Registers the hotkey in test mode (without saving). Fails right away if it is in use.
#[tauri::command]
fn begin_hotkey_test(app: AppHandle, hotkey: String) -> Result<(), String> {
    HOTKEY_TEST_MODE.store(true, Ordering::SeqCst);
    register_capture_hotkey(&app, &hotkey).map_err(|e| {
        end_hotkey_test(app.clone());
        e
    })
}

/// Leaves test mode and goes back to the saved hotkey.
#[tauri::command]
fn end_hotkey_test(app: AppHandle) {
    HOTKEY_TEST_MODE.store(false, Ordering::SeqCst);
    let restored = register_capture_hotkey(&app, &saved_hotkey());
    set_hotkey_error(&app, restored.err());
}

#[tauri::command]
async fn upload_image_to_platerecognizer(image_data_base64: String, api_token: String) -> Result<String, String> {
    if api_token.is_empty() {
        return Err("API token not configured.".to_string());
    }

    let image_bytes = general_purpose::STANDARD.decode(&image_data_base64)
        .map_err(|e| format!("Failed to decode base64 image: {}", e))?;

    let client = Client::new();
    let api_url = "https://api.platerecognizer.com/v1/plate-reader/";

    // Captures arrive as PNG, files from disk are usually JPEG
    let is_png = image_bytes.starts_with(&[0x89, 0x50, 0x4E, 0x47]);
    let (file_name, mime) = if is_png {
        ("image.png", "image/png")
    } else {
        ("image.jpg", "image/jpeg")
    };

    let part = Part::bytes(image_bytes)
        .file_name(file_name)
        .mime_str(mime)
        .map_err(|e| format!("Failed to build image part: {}", e))?;

    let form = Form::new()
        .part("upload", part);

    let response = client.post(api_url)
        .header("Authorization", format!("Token {}", api_token))
        .multipart(form)
        .send()
        .await
        .map_err(|e| format!("API request failed: {}", e))?;

    if response.status().is_success() {
        let text = response.text().await.map_err(|e| format!("Failed to read API response: {}", e))?;
        Ok(text)
    } else {
        let status = response.status();
        let error_text = response.text().await.unwrap_or_else(|_| "No error message".to_string());
        Err(format!("API error: status {} - {}", status, error_text))
    }
}

fn hide_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.hide();
    }
}

/// Tells the UI the user opened the window, so the plate reader starts from a clean state.
/// (The capture flow shows the window on its own, without this event, so its result is kept.)
fn announce_opened(app: &AppHandle) {
    let _ = app.emit_to("main", "main-opened", ());
}

/// Brings the tray window to the front, next to the tray icon.
fn show_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        announce_opened(app);
        position_window_near_tray(&window);
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

#[tauri::command]
fn hide_main_window(app: AppHandle) {
    hide_main(&app);
}

pub(crate) fn position_window_near_tray(window: &tauri::WebviewWindow) {
    if let (Ok(Some(monitor)), Ok(size)) = (window.primary_monitor(), window.outer_size()) {
        let monitor_size = monitor.size();
        let monitor_position = monitor.position();

        // Margins so the window does not touch the screen edge / taskbar (physical pixels)
        let scale = monitor.scale_factor();
        let margin_right = (10.0 * scale) as i32;
        let x = monitor_position.x + monitor_size.width as i32 - size.width as i32 - margin_right;

        // macOS: the tray icon lives in the menu bar at the top, so the window hangs below it.
        // Other systems: the tray is in the taskbar at the bottom.
        #[cfg(target_os = "macos")]
        let y = monitor_position.y + (40.0 * scale) as i32;
        #[cfg(not(target_os = "macos"))]
        let y = monitor_position.y + monitor_size.height as i32 - size.height as i32 - (50.0 * scale) as i32;

        let _ = window.set_position(PhysicalPosition::new(x, y));
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        // Must be the first plugin. Opening the app again only brings the running one forward.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main(app);
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        // Start with the system. The main window is always hidden on startup (tray only).
        // Launched at login with --autostart: the app then stays hidden in the tray
        .plugin(
            tauri_plugin_autostart::Builder::new()
                .args(["--autostart"])
                .build(),
        )
        .manage(capture::CaptureState::default())
        .manage(HotkeyStatus::default())
        // The tray window is never destroyed: any close request (e.g. Alt+F4) only hides it.
        // Quitting the app is done from the tray menu ("Quit").
        .on_window_event(|window, event| {
            if window.label() == "main" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    hide_main(window.app_handle());
                }
            }
        })
        .on_menu_event(|app, event| {
            if event.id() == "quit" {
                app.exit(0);
            } else if event.id() == "capture" {
                let app = app.clone();
                std::thread::spawn(move || {
                    if let Err(e) = capture::start_capture(&app, "editor") {
                        eprintln!("Capture failed: {e}");
                    }
                });
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_app_config,
            set_app_config,
            read_file_as_base64,
            save_file_base64,
            upload_screenshot,
            hide_main_window,
            set_capture_hotkey,
            get_hotkey_info,
            begin_hotkey_test,
            end_hotkey_test,
            capture::start_capture_cmd,
            capture::get_capture_preview,
            capture::overlay_ready,
            capture::finish_capture,
            capture::cancel_capture,
            capture::take_pending_image,
            upload_image_to_platerecognizer
        ])
        .setup(|app| {
            // macOS: menu bar app only, no Dock icon
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);

            // Tray menu: capture, separator, quit
            let tray_menu = Menu::with_items(app, &[
                &MenuItem::with_id(app, "capture", "Capture screen", true, None::<&str>)?,
                &PredefinedMenuItem::separator(app)?,
                &PredefinedMenuItem::quit(app, Some("Quit"))?,
            ])?;

            // Get the main window and hide it on startup
            let window = app.get_webview_window("main").unwrap();
            let _ = window.hide();

            // NOTE: the window has no close button (see tauri.conf.json) and close requests only hide it.

TrayIconBuilder::new()
    .icon(app.default_window_icon().unwrap().clone())
    .menu(&tray_menu)
    .show_menu_on_left_click(false) // left click toggles the window, right click opens the menu
    .on_tray_icon_event(|tray, event| {
        if let TrayIconEvent::Click {
            button: MouseButton::Left,
            button_state: MouseButtonState::Up,
            ..
        } = event {
            let Some(window) = tray.app_handle().get_webview_window("main") else {
                return;
            };

            // 1) Minimized: restore + focus
            if window.is_minimized().unwrap_or(false) {
                announce_opened(tray.app_handle());
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
                return;
            }

            // 2) Visible: hide
            if window.is_visible().unwrap_or(false) {
                hide_main(tray.app_handle());
                return;
            }

            // 3) Hidden: show + focus
            announce_opened(tray.app_handle());
            position_window_near_tray(&window);
            let _ = window.show();
            let _ = window.set_focus();
        }
    })
    .build(app)?;

            // Global capture hotkey (configurable)
            if let Err(e) = register_capture_hotkey(app.handle(), &saved_hotkey()) {
                eprintln!("{e}");
                set_hotkey_error(app.handle(), Some(e));
            }

            // Opened by the user: come to the front. Launched at login: stay in the tray.
            if !std::env::args().any(|a| a == "--autostart") {
                show_main(app.handle());
            }

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|_app, _event| {
        // macOS: clicking the app icon again (Finder, Spotlight) brings the window forward
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Reopen { .. } = _event {
            show_main(_app);
        }
    });
}
