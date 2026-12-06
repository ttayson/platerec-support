//! Screen capture: freezes every monitor, opens one full-screen selection window per
//! monitor, and hands the cropped result to a separate editor window.

use std::io::Cursor;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use image::codecs::jpeg::JpegEncoder;
use image::codecs::png::{CompressionType, FilterType, PngEncoder};
use image::{DynamicImage, ExtendedColorType, ImageEncoder, RgbaImage};
use serde::Serialize;
#[cfg(target_os = "macos")]
use tauri::{LogicalPosition, LogicalSize};
#[cfg(not(target_os = "macos"))]
use tauri::{PhysicalPosition, PhysicalSize};
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

const EDITOR_LABEL: &str = "editor";

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
struct Shot {
    image: RgbaImage,
    x: i32,
    y: i32,
    /// Monitor size as reported by the OS. On macOS this is in points (half the image size
    /// on Retina); on Windows it equals the image size in pixels.
    width_pt: u32,
    height_pt: u32,
    /// Pixels per point (2.0 on Retina). Only needed on macOS.
    scale: f64,
}

#[cfg(target_os = "macos")]
#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGPreflightScreenCaptureAccess() -> bool;
    fn CGRequestScreenCaptureAccess() -> bool;
}

/// macOS only captures the real screen contents once the user grants Screen Recording.
/// Without it the screenshot is just the wallpaper, so fail early with instructions.
#[cfg(target_os = "macos")]
fn ensure_screen_permission() -> Result<(), String> {
    // SAFETY: plain CoreGraphics calls without arguments.
    unsafe {
        if CGPreflightScreenCaptureAccess() {
            return Ok(());
        }
        CGRequestScreenCaptureAccess(); // shows the system prompt the first time
    }
    Err("Screen Recording permission is needed. Open System Settings > Privacy & Security > \
         Screen Recording, enable this app, then quit and open it again."
        .to_string())
}

#[cfg(not(target_os = "macos"))]
fn ensure_screen_permission() -> Result<(), String> {
    Ok(())
}

#[derive(Default)]
pub struct CaptureState {
    shots: Mutex<Vec<Shot>>,
    /// Monitor under the cursor: its overlay gets the keyboard focus.
    focus_index: Mutex<usize>,
    /// Windows we hid before capturing; restored if the capture is cancelled.
    hidden: Mutex<Vec<String>>,
    /// Image waiting for a freshly created editor window to pick it up.
    pending: Mutex<Option<String>>,
    /// Where the finished capture goes: "editor" (default) or "plates" (plate reader).
    target: Mutex<String>,
    /// When the current capture started (only used for timing logs).
    started: Mutex<Option<Instant>>,
}

/// Timing log, visible in the dev console only.
fn log_timing(state: &CaptureState, what: &str) {
    if cfg!(debug_assertions) {
        if let Some(t0) = *state.started.lock().unwrap() {
            eprintln!("[capture] {:>5} ms  {what}", t0.elapsed().as_millis());
        }
    }
}

#[derive(Serialize)]
pub struct PreviewInfo {
    data_url: String,
    width: u32,
    height: u32,
}

/// Tears down the selection windows. When `restore` is true (cancelled capture) the
/// windows that were hidden for the capture are shown again.
fn reset(app: &AppHandle, restore: bool) {
    let _ = app.global_shortcut().unregister("Escape");

    for (label, window) in app.webview_windows() {
        if label.starts_with("overlay-") {
            let _ = window.destroy();
        }
    }

    let state = app.state::<CaptureState>();
    state.shots.lock().unwrap().clear();
    let hidden = std::mem::take(&mut *state.hidden.lock().unwrap());
    if restore {
        for label in hidden {
            if let Some(window) = app.get_webview_window(&label) {
                let _ = window.show();
            }
        }
    }
}

/// Freezes all monitors and opens the selection windows.
/// `target` is "editor" or "plates": where the finished capture is delivered.
pub fn start_capture(app: &AppHandle, target: &str) -> Result<(), String> {
    let state = app.state::<CaptureState>();
    if !state.shots.lock().unwrap().is_empty() {
        return Ok(()); // a capture is already in progress
    }
    ensure_screen_permission()?;
    *state.target.lock().unwrap() = if target == "plates" { "plates" } else { "editor" }.to_string();

    *state.started.lock().unwrap() = Some(Instant::now());
    log_timing(&state, "capture requested");

    // Hide our own windows so they do not show up in the screenshot
    let mut hidden = Vec::new();
    for label in ["main", EDITOR_LABEL] {
        if let Some(window) = app.get_webview_window(label) {
            if window.is_visible().unwrap_or(false) {
                let _ = window.hide();
                hidden.push(label.to_string());
            }
        }
    }
    if !hidden.is_empty() {
        *state.hidden.lock().unwrap() = hidden;
        std::thread::sleep(Duration::from_millis(220));
    }

    log_timing(&state, "own windows hidden");
    let result = build_overlays(app);
    if result.is_err() {
        reset(app, true);
    }
    result
}

fn build_overlays(app: &AppHandle) -> Result<(), String> {
    let state = app.state::<CaptureState>();

    let monitors = xcap::Monitor::all().map_err(|e| format!("Failed to list monitors: {e}"))?;
    let mut shots = Vec::new();
    for m in &monitors {
        let image = m
            .capture_image()
            .map_err(|e| format!("Failed to capture monitor: {e}"))?;
        shots.push(Shot {
            width_pt: m.width().map_err(|e| e.to_string())?,
            height_pt: m.height().map_err(|e| e.to_string())?,
            scale: m.scale_factor().map_err(|e| e.to_string())? as f64,
            image,
            x: m.x().map_err(|e| e.to_string())?,
            y: m.y().map_err(|e| e.to_string())?,
        });
    }
    if shots.is_empty() {
        return Err("No monitor found.".to_string());
    }
    log_timing(&state, "screens captured");

    // Monitor under the cursor
    let focus = app
        .cursor_position()
        .ok()
        .and_then(|c| {
            shots.iter().position(|s| {
                // macOS positions are in points; the cursor comes in physical pixels
                #[cfg(target_os = "macos")]
                let (cx, cy, w, h) = (c.x / s.scale, c.y / s.scale, s.width_pt, s.height_pt);
                #[cfg(not(target_os = "macos"))]
                let (cx, cy, (w, h)) = (c.x, c.y, s.image.dimensions());

                cx >= s.x as f64
                    && cx < (s.x + w as i32) as f64
                    && cy >= s.y as f64
                    && cy < (s.y + h as i32) as f64
            })
        })
        .unwrap_or(0);
    *state.focus_index.lock().unwrap() = focus;

    // Where each selection window goes: macOS uses points, other systems physical pixels
    #[cfg(target_os = "macos")]
    let placements: Vec<(i32, i32, u32, u32)> = shots
        .iter()
        .map(|s| (s.x, s.y, s.width_pt, s.height_pt))
        .collect();
    #[cfg(not(target_os = "macos"))]
    let placements: Vec<(i32, i32, u32, u32)> = shots
        .iter()
        .map(|s| (s.x, s.y, s.image.width(), s.image.height()))
        .collect();
    *state.shots.lock().unwrap() = shots;

    for (i, (x, y, w, h)) in placements.into_iter().enumerate() {
        let window = WebviewWindowBuilder::new(
            app,
            format!("overlay-{i}"),
            WebviewUrl::App(format!("index.html?overlay={i}").into()),
        )
        .title("Capture")
        .decorations(false)
        .shadow(false)
        .resizable(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .visible(false)
        .build()
        .map_err(|e| format!("Failed to open selection window: {e}"))?;

        log_timing(&state, &format!("overlay window {i} created"));

        // Cover the monitor exactly: points on macOS, physical pixels elsewhere
        #[cfg(target_os = "macos")]
        {
            let _ = window.set_position(LogicalPosition::new(x, y));
            let _ = window.set_size(LogicalSize::new(w, h));
            let _ = window.set_position(LogicalPosition::new(x, y));
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = window.set_position(PhysicalPosition::new(x, y));
            let _ = window.set_size(PhysicalSize::new(w, h));
            let _ = window.set_position(PhysicalPosition::new(x, y));
        }
    }

    // Escape cancels from anywhere, even if no selection window has keyboard focus.
    // This is the guaranteed way out of the full-screen overlay.
    let _ = app
        .global_shortcut()
        .on_shortcut("Escape", |app, _shortcut, event| {
            if event.state() == ShortcutState::Pressed {
                let app = app.clone();
                std::thread::spawn(move || reset(&app, true));
            }
        });

    Ok(())
}

#[tauri::command(async)]
pub fn start_capture_cmd(app: AppHandle, target: Option<String>) -> Result<(), String> {
    start_capture(&app, target.as_deref().unwrap_or("editor"))
}

/// Frozen image of one monitor (JPEG: fast to encode) for its selection window.
#[tauri::command(async)]
pub fn get_capture_preview(
    state: State<CaptureState>,
    index: usize,
) -> Result<PreviewInfo, String> {
    let shots = state.shots.lock().unwrap();
    let shot = shots.get(index).ok_or("Capture not found.")?;
    let (width, height) = shot.image.dimensions();
    let rgb = DynamicImage::ImageRgba8(shot.image.clone()).to_rgb8();
    drop(shots);

    let mut buf = Vec::new();
    JpegEncoder::new_with_quality(&mut buf, 88)
        .write_image(rgb.as_raw(), width, height, ExtendedColorType::Rgb8)
        .map_err(|e| e.to_string())?;
    log_timing(&state, &format!("preview {index} encoded"));
    Ok(PreviewInfo {
        data_url: format!("data:image/jpeg;base64,{}", B64.encode(buf)),
        width,
        height,
    })
}

/// The selection window is only shown once its image has loaded (avoids a white flash).
#[tauri::command]
pub fn overlay_ready(app: AppHandle, state: State<CaptureState>, index: usize) {
    log_timing(&state, &format!("overlay {index} image decoded -> showing"));
    if let Some(w) = app.get_webview_window(&format!("overlay-{index}")) {
        let _ = w.show();
        if *state.focus_index.lock().unwrap() == index {
            let _ = w.set_focus();
        }
    }
}

/// Shows the editor window with the given image (creating the window if needed).
fn open_editor(app: &AppHandle, data_url: String) -> Result<(), String> {
    if let Some(window) = app.get_webview_window(EDITOR_LABEL) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        return app
            .emit_to(EDITOR_LABEL, "editor-image", data_url)
            .map_err(|e| e.to_string());
    }

    // New window: it asks for the image itself once it has loaded (see take_pending_image)
    *app.state::<CaptureState>().pending.lock().unwrap() = Some(data_url);
    WebviewWindowBuilder::new(
        app,
        EDITOR_LABEL,
        WebviewUrl::App("index.html?editor=1".into()),
    )
    .title("Platerec Support - Editor")
    .inner_size(1100.0, 740.0)
    .min_inner_size(640.0, 420.0)
    .center()
    .build()
    .map(|_| ())
    .map_err(|e| format!("Failed to open editor: {e}"))
}

/// Called by a new editor window to fetch the image that opened it.
#[tauri::command]
pub fn take_pending_image(state: State<CaptureState>) -> Option<String> {
    state.pending.lock().unwrap().take()
}

/// Crops (fractions 0..1 of the monitor; fw/fh = 0 means the whole monitor) and opens the editor.
#[tauri::command(async)]
pub fn finish_capture(
    app: AppHandle,
    state: State<CaptureState>,
    index: usize,
    fx: f64,
    fy: f64,
    fw: f64,
    fh: f64,
) -> Result<(), String> {
    let png = {
        let shots = state.shots.lock().unwrap();
        let shot = shots.get(index).ok_or("Capture not found.")?;
        let (iw, ih) = shot.image.dimensions();

        let (x, y, w, h) = if fw <= 0.0 || fh <= 0.0 {
            (0, 0, iw, ih)
        } else {
            let x = ((fx * iw as f64).round().max(0.0) as u32).min(iw - 1);
            let y = ((fy * ih as f64).round().max(0.0) as u32).min(ih - 1);
            let w = ((fw * iw as f64).round().max(1.0) as u32).min(iw - x);
            let h = ((fh * ih as f64).round().max(1.0) as u32).min(ih - y);
            (x, y, w, h)
        };

        let cropped = image::imageops::crop_imm(&shot.image, x, y, w, h).to_image();
        let mut out = Cursor::new(Vec::new());
        PngEncoder::new_with_quality(&mut out, CompressionType::Fast, FilterType::Adaptive)
            .write_image(cropped.as_raw(), w, h, ExtendedColorType::Rgba8)
            .map_err(|e| e.to_string())?;
        out.into_inner()
    };

    let target = state.target.lock().unwrap().clone();
    reset(&app, false);

    if target == "plates" {
        // Straight to the plate reader, as if the image had been dropped on it
        if let Some(main) = app.get_webview_window("main") {
            crate::position_window_near_tray(&main);
            let _ = main.unminimize();
            let _ = main.show();
            let _ = main.set_focus();
        }
        return app
            .emit_to("main", "capture-for-plates", B64.encode(png))
            .map_err(|e| e.to_string());
    }

    // Otherwise only the editor comes up; the tray window stays hidden
    open_editor(&app, format!("data:image/png;base64,{}", B64.encode(png)))
}

#[tauri::command(async)]
pub fn cancel_capture(app: AppHandle) {
    reset(&app, true);
}
