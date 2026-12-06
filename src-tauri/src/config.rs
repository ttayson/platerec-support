use serde::{Deserialize, Serialize};
use std::{fs, path::PathBuf};

#[derive(Debug, Serialize, Deserialize, Default)]
pub struct AppConfig {
    pub api_token: Option<String>,
    pub capture_hotkey: Option<String>,
    /// Base URL of the screenshot Worker, e.g. https://img.example.com
    pub upload_url: Option<String>,
    /// Upload password (the Worker's UPLOAD_KEY secret)
    pub upload_key: Option<String>,
}

fn get_config_path() -> Option<PathBuf> {
    dirs::data_dir().map(|mut path| {
        path.push("PlateRecognizerTray"); // App name
        path.push("config.json");
        path
    })
}

pub fn load_config() -> AppConfig {
    if let Some(path) = get_config_path() {
        if path.exists() {
            if let Ok(content) = fs::read_to_string(&path) {
                if let Ok(config) = serde_json::from_str(&content) {
                    return config;
                }
            }
        }
    }
    AppConfig::default()
}

pub fn save_config(config: &AppConfig) -> Result<(), String> {
    if let Some(path) = get_config_path() {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("Failed to create directory: {}", e))?;
        }
        let content = serde_json::to_string_pretty(config)
            .map_err(|e| format!("Failed to serialize settings: {}", e))?;
        fs::write(&path, content)
            .map_err(|e| format!("Failed to save settings: {}", e))?;
        Ok(())
    } else {
        Err("Could not determine the settings path.".to_string())
    }
}
