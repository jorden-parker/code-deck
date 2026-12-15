use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use url::Url;

use crate::error::{AppError, AppResult};

#[derive(Debug, Default, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AgentBackend {
    #[default]
    ClaudeCli,
    DirectProxy,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub enum BrowserCheckMode {
    #[default]
    Auto,
    Manual,
    Off,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppConfig {
    #[serde(default)]
    pub backend: AgentBackend,
    #[serde(default)]
    pub base_url: Option<String>,
    #[serde(default)]
    pub api_key_command: Option<String>,
    #[serde(default)]
    pub token_refresh_command: Option<String>,
    #[serde(default = "default_model")]
    pub model: String,
    #[serde(default = "default_effort")]
    pub effort: String,
    #[serde(default)]
    pub recent_repos: Vec<String>,
    #[serde(default = "default_poll_seconds")]
    pub pr_poll_seconds: u64,
    #[serde(default)]
    pub browser_check_mode: BrowserCheckMode,
}

fn default_model() -> String {
    "sonnet".to_string()
}

fn default_effort() -> String {
    "medium".to_string()
}

fn default_poll_seconds() -> u64 {
    0 // Manual refresh by default to keep GitHub API polling polite on work machines
}

impl Default for AppConfig {
    fn default() -> Self {
        Self {
            backend: AgentBackend::ClaudeCli,
            base_url: None,
            api_key_command: None,
            token_refresh_command: None,
            model: default_model(),
            effort: default_effort(),
            recent_repos: Vec::new(),
            pr_poll_seconds: default_poll_seconds(),
            browser_check_mode: BrowserCheckMode::default(),
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BedrockHarnessConfig {
    #[serde(rename = "baseURL")]
    base_url: Option<String>,
    api_key_command: Option<String>,
    token_refresh_command: Option<String>,
    model: Option<String>,
}

pub fn app_home_dir() -> AppResult<PathBuf> {
    let home = dirs::home_dir()
        .ok_or_else(|| AppError::Message("Could not determine home directory".to_string()))?;
    Ok(home.join(".code-deck"))
}

pub fn config_path() -> AppResult<PathBuf> {
    Ok(app_home_dir()?.join("config.json"))
}

pub fn threads_dir() -> AppResult<PathBuf> {
    Ok(app_home_dir()?.join("threads"))
}

fn load_bedrock_harness_defaults() -> Option<BedrockHarnessConfig> {
    let home = dirs::home_dir()?;
    let path = home.join(".bedrock-harness/config.json");
    let raw = fs::read_to_string(path).ok()?;
    serde_json::from_str(&raw).ok()
}

pub fn load_config() -> AppResult<AppConfig> {
    let mut cfg = AppConfig::default();

    // Inherit optional proxy settings from ~/.bedrock-harness/config.json if present
    if let Some(bh) = load_bedrock_harness_defaults() {
        cfg.base_url = bh.base_url;
        cfg.api_key_command = bh.api_key_command;
        cfg.token_refresh_command = bh.token_refresh_command;
        if let Some(m) = bh.model {
            cfg.model = m;
        }
    }

    // Override with saved ~/.code-deck/config.json
    let path = config_path()?;
    if path.exists() {
        let raw = fs::read_to_string(&path)?;
        let saved: AppConfig = serde_json::from_str(&raw)?;
        cfg = AppConfig {
            backend: saved.backend,
            base_url: saved.base_url.or(cfg.base_url),
            api_key_command: saved.api_key_command.or(cfg.api_key_command),
            token_refresh_command: saved.token_refresh_command.or(cfg.token_refresh_command),
            model: saved.model,
            effort: saved.effort,
            recent_repos: saved.recent_repos,
            pr_poll_seconds: saved.pr_poll_seconds,
            browser_check_mode: saved.browser_check_mode,
        };
    }

    // Environment variables win over files (matching bedrock-harness precedence)
    if let Ok(v) = std::env::var("HARNESS_BASE_URL") {
        if !v.trim().is_empty() {
            cfg.base_url = Some(v);
        }
    }
    if let Ok(v) = std::env::var("HARNESS_API_KEY_COMMAND") {
        if !v.trim().is_empty() {
            cfg.api_key_command = Some(v);
        }
    }
    if let Ok(v) = std::env::var("HARNESS_TOKEN_REFRESH_COMMAND") {
        if !v.trim().is_empty() {
            cfg.token_refresh_command = Some(v);
        }
    }
    if let Ok(v) = std::env::var("HARNESS_MODEL") {
        if !v.trim().is_empty() {
            cfg.model = v;
        }
    }

    Ok(cfg)
}

pub fn save_config(cfg: &AppConfig) -> AppResult<()> {
    if let Some(url) = cfg.base_url.as_deref() {
        if !url.trim().is_empty() {
            validate_proxy_url(url)?;
        }
    }
    let dir = app_home_dir()?;
    fs::create_dir_all(&dir)?;
    let path = config_path()?;
    let serialized = serde_json::to_string_pretty(cfg)?;
    fs::write(path, format!("{serialized}\n"))?;
    Ok(())
}

pub fn add_recent_repo(repo_path: &str) -> AppResult<AppConfig> {
    let mut cfg = load_config()?;
    let normalized = Path::new(repo_path).to_string_lossy().into_owned();
    cfg.recent_repos.retain(|p| p != &normalized);
    cfg.recent_repos.insert(0, normalized);
    cfg.recent_repos.truncate(12);
    save_config(&cfg)?;
    Ok(cfg)
}

pub fn is_loopback_host(host: &str) -> bool {
    matches!(
        host.to_ascii_lowercase().as_str(),
        "localhost" | "127.0.0.1" | "[::1]" | "::1"
    )
}

/// Validates that a proxy base URL is either HTTPS or loopback HTTP.
pub fn validate_proxy_url(raw: &str) -> AppResult<Url> {
    let parsed =
        Url::parse(raw.trim()).map_err(|_| AppError::BlockedUrl(format!("Invalid URL: {raw}")))?;
    let host = parsed
        .host_str()
        .ok_or_else(|| AppError::BlockedUrl(format!("URL missing host: {raw}")))?;

    match parsed.scheme() {
        "https" => Ok(parsed),
        "http" if is_loopback_host(host) => Ok(parsed),
        scheme => Err(AppError::BlockedUrl(format!(
            "Scheme `{scheme}` is only allowed for localhost/127.0.0.1; use https:// for remote proxies"
        ))),
    }
}

/// Validates that a browser preview URL is strictly localhost/127.0.0.1 over HTTP.
pub fn validate_localhost_preview_url(raw: &str) -> AppResult<String> {
    let trimmed = raw.trim();
    let with_scheme = if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        trimmed.to_string()
    } else {
        format!("http://{trimmed}")
    };
    let parsed = Url::parse(&with_scheme)
        .map_err(|_| AppError::BlockedUrl(format!("Invalid preview URL: {raw}")))?;
    let host = parsed
        .host_str()
        .ok_or_else(|| AppError::BlockedUrl("Missing host".to_string()))?;

    if parsed.scheme() != "http" || !is_loopback_host(host) {
        return Err(AppError::BlockedUrl(
            "Embedded browser preview is restricted to http://localhost or http://127.0.0.1"
                .to_string(),
        ));
    }
    Ok(parsed.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allows_https_proxy_and_loopback_http() {
        assert!(validate_proxy_url("https://proxy.corp.internal/v1").is_ok());
        assert!(validate_proxy_url("http://localhost:8080").is_ok());
        assert!(validate_proxy_url("http://127.0.0.1:4000").is_ok());
    }

    #[test]
    fn blocks_plain_http_remote_proxy() {
        assert!(validate_proxy_url("http://proxy.corp.internal").is_err());
        assert!(validate_proxy_url("ftp://example.com").is_err());
    }

    #[test]
    fn preview_url_is_strictly_localhost() {
        assert_eq!(
            validate_localhost_preview_url("localhost:5173").unwrap(),
            "http://localhost:5173/"
        );
        assert!(validate_localhost_preview_url("http://127.0.0.1:3000/app").is_ok());
        assert!(validate_localhost_preview_url("https://github.com").is_err());
        assert!(validate_localhost_preview_url("http://192.168.1.5:3000").is_err());
    }

    #[test]
    fn browser_check_mode_defaults_to_auto_for_legacy_configs() {
        let legacy_json = r#"{"backend":"claude_cli","model":"sonnet","effort":"medium"}"#;
        let parsed: AppConfig = serde_json::from_str(legacy_json).unwrap();
        assert_eq!(parsed.browser_check_mode, BrowserCheckMode::Auto);

        let manual_json = r#"{"browserCheckMode":"manual"}"#;
        let manual_cfg: AppConfig = serde_json::from_str(manual_json).unwrap();
        assert_eq!(manual_cfg.browser_check_mode, BrowserCheckMode::Manual);

        let off_json = r#"{"browserCheckMode":"off"}"#;
        let off_cfg: AppConfig = serde_json::from_str(off_json).unwrap();
        assert_eq!(off_cfg.browser_check_mode, BrowserCheckMode::Off);
    }
}
