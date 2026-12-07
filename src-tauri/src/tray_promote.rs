//! Windows: makes the tray icon visible in the taskbar (not hidden in the "^" overflow).
//!
//! Windows stores this per user in
//! `HKCU\Control Panel\NotifyIconSettings\<n>` (`ExecutablePath`, `IsPromoted` = 1 shows it).
//! It is applied only the FIRST time the app runs (a marker file records it). After that the
//! user's choice is respected: if they move the icon back into the overflow, it stays there.

use std::time::Duration;
use winreg::enums::{HKEY_CURRENT_USER, KEY_READ, KEY_SET_VALUE};
use winreg::RegKey;

const SETTINGS_PATH: &str = r"Control Panel\NotifyIconSettings";

/// `ExecutablePath` is stored either as a literal path or as `{KnownFolderGUID}\relative\app.exe`.
fn matches_exe(stored: &str, exe: &str) -> bool {
    let stored = stored.trim_end_matches('\0').to_lowercase().replace('/', "\\");
    let exe = exe.to_lowercase().replace('/', "\\");
    if stored.starts_with('{') {
        match stored.split_once("}\\") {
            Some((_, rel)) if !rel.is_empty() => exe.ends_with(&format!("\\{rel}")),
            _ => false,
        }
    } else {
        stored == exe
    }
}

fn read_exe_path(key: &RegKey) -> Option<String> {
    if let Ok(s) = key.get_value::<String, _>("ExecutablePath") {
        return Some(s);
    }
    // Sometimes REG_BINARY (UTF-16LE)
    let raw = key.get_raw_value("ExecutablePath").ok()?;
    let units: Vec<u16> = raw.bytes.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
    Some(String::from_utf16_lossy(&units))
}

/// Returns true when the entry was found (and is now promoted).
fn promote_once(exe: &str) -> bool {
    let Ok(root) = RegKey::predef(HKEY_CURRENT_USER).open_subkey(SETTINGS_PATH) else {
        return false;
    };
    for name in root.enum_keys().flatten() {
        let Ok(sub) = root.open_subkey_with_flags(&name, KEY_READ | KEY_SET_VALUE) else {
            continue;
        };
        let Some(stored) = read_exe_path(&sub) else { continue };
        if !matches_exe(&stored, exe) {
            continue;
        }
        if sub.get_value::<u32, _>("IsPromoted").ok() != Some(1) {
            let _ = sub.set_value("IsPromoted", &1u32);
        }
        return true;
    }
    false
}

fn marker_path() -> Option<std::path::PathBuf> {
    dirs::data_dir().map(|d| d.join("PlateRecognizerTray").join("tray_promoted"))
}

/// First run only. The registry entry appears a few seconds after the tray icon is created,
/// so a short-lived thread retries for up to 30 s (no permanent loop).
pub fn promote_tray_icon_first_run() {
    let Some(marker) = marker_path() else { return };
    if marker.exists() {
        return;
    }
    let Ok(exe) = std::env::current_exe() else { return };
    let exe = exe.to_string_lossy().to_string();
    std::thread::spawn(move || {
        for _ in 0..30 {
            if promote_once(&exe) {
                if let Some(parent) = marker.parent() {
                    let _ = std::fs::create_dir_all(parent);
                }
                let _ = std::fs::write(&marker, "1");
                return;
            }
            std::thread::sleep(Duration::from_secs(1));
        }
    });
}
