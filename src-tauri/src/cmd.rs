use std::path::Path;
use std::process::Stdio;
use tokio::process::Command;

use crate::error::{AppError, AppResult};

const STRIPPED_SECRET_VARS: &[&str] = &[
    "ANTHROPIC_API_KEY",
    "HARNESS_API_KEY_COMMAND",
    "HARNESS_TOKEN_REFRESH_COMMAND",
    "AWS_BEARER_TOKEN_BEDROCK",
];

/// Ensure standard Homebrew and local user bin directories are on PATH even when
/// launched from macOS Finder/LaunchServices (where PATH is minimal).
pub fn augmented_path() -> String {
    let existing = std::env::var("PATH").unwrap_or_default();
    let mut parts: Vec<String> = Vec::new();
    if let Some(home) = dirs::home_dir() {
        parts.push(home.join(".local/bin").to_string_lossy().into_owned());
        parts.push(home.join(".cargo/bin").to_string_lossy().into_owned());
    }
    parts.push("/opt/homebrew/bin".to_string());
    parts.push("/usr/local/bin".to_string());
    if !existing.is_empty() {
        parts.push(existing);
    }
    parts.join(":")
}

/// Runs a binary with explicit argument arrays (never shell string interpolation).
/// When `strip_ai_secrets` is true, AI key/token env vars are removed from the child process.
pub async fn run_cmd(
    bin: &str,
    args: &[&str],
    cwd: Option<&Path>,
    strip_ai_secrets: bool,
) -> AppResult<String> {
    let mut cmd = Command::new(bin);
    cmd.args(args)
        .env("PATH", augmented_path())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }

    if strip_ai_secrets {
        for var in STRIPPED_SECRET_VARS {
            cmd.env_remove(var);
        }
    }

    let output = cmd.output().await.map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            AppError::Message(format!(
                "`{bin}` was not found on PATH. Please install it or verify your shell PATH."
            ))
        } else {
            AppError::Io(err)
        }
    })?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        let detail = if !stderr.is_empty() { stderr } else { stdout };
        return Err(AppError::CommandFailed {
            cmd: format!("{bin} {}", args.join(" ")),
            stderr: detail,
        });
    }

    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

pub async fn command_exists(bin: &str) -> bool {
    let mut cmd = Command::new("which");
    cmd.arg(bin)
        .env("PATH", augmented_path())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    cmd.status().await.map(|s| s.success()).unwrap_or(false)
}
