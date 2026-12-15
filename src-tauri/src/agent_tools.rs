use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tokio::process::Command;
use tokio::sync::{oneshot, Mutex};

use crate::cmd::{augmented_path, run_cmd};
use crate::error::{AppError, AppResult};

const MAX_LIST_ENTRIES: usize = 200;
const DEFAULT_LIST_MAX_DEPTH: usize = 5;
const MAX_READ_LINES: usize = 250;
const MAX_READ_BYTES: usize = 16 * 1024;
const MAX_GREP_MATCHES: usize = 60;
const MAX_GREP_BYTES: usize = 12 * 1024;
const MAX_COMMAND_BYTES: usize = 12 * 1024;
const COMMAND_TIMEOUT: Duration = Duration::from_secs(60);

const SKIPPED_DIRS: &[&str] = &[".git", "node_modules", "target", "dist", ".next", "build"];
const SKIPPED_FILES: &[&str] = &["pnpm-lock.yaml", "Cargo.lock"];

const STRIPPED_SECRET_VARS: &[&str] = &[
    "ANTHROPIC_API_KEY",
    "HARNESS_API_KEY_COMMAND",
    "HARNESS_TOKEN_REFRESH_COMMAND",
    "AWS_BEARER_TOKEN_BEDROCK",
];

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalDecision {
    AllowOnce,
    AllowSession,
    Deny,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentApprovalRequest {
    pub approval_id: String,
    pub run_id: String,
    pub tool: String,
    pub summary: String,
    pub detail: String,
    pub path: Option<String>,
    pub command: Option<String>,
}

#[derive(Clone, Default)]
pub struct ApprovalRegistry {
    pending: Arc<Mutex<HashMap<String, oneshot::Sender<ApprovalDecision>>>>,
}

impl ApprovalRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub async fn request_approval(
        &self,
        app: &AppHandle,
        req: AgentApprovalRequest,
    ) -> AppResult<ApprovalDecision> {
        let approval_id = req.approval_id.clone();
        let (tx, rx) = oneshot::channel();
        {
            let mut guard = self.pending.lock().await;
            guard.insert(approval_id.clone(), tx);
        }

        if let Err(err) = app.emit("agent-approval", &req) {
            let mut guard = self.pending.lock().await;
            guard.remove(&approval_id);
            return Err(AppError::Message(format!(
                "Failed to emit approval request: {err}"
            )));
        }

        rx.await
            .map_err(|_| AppError::Message("Approval request was cancelled or dropped".to_string()))
    }

    pub async fn resolve_approval(&self, approval_id: &str, decision: ApprovalDecision) -> bool {
        let sender = {
            let mut guard = self.pending.lock().await;
            guard.remove(approval_id)
        };
        if let Some(tx) = sender {
            let _ = tx.send(decision);
            true
        } else {
            false
        }
    }

    pub async fn remove_pending(&self, approval_id: &str) {
        let mut guard = self.pending.lock().await;
        guard.remove(approval_id);
    }
}

fn contains_git_segment(path: &Path) -> bool {
    path.components().any(|c| match c {
        Component::Normal(seg) => seg == ".git",
        _ => false,
    })
}

fn normalize_lexical(path: &Path) -> Option<PathBuf> {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::Prefix(p) => out.push(p.as_os_str()),
            Component::RootDir => out.push(Component::RootDir.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    return None;
                }
            }
            Component::Normal(seg) => out.push(seg),
        }
    }
    Some(out)
}

/// Resolves a repository-relative (or in-repo absolute) path safely within `repo_root`.
/// Rejects empty paths, absolute paths outside `repo_root`, `..` escapes, symlinks escaping
/// `repo_root`, and any access inside `.git/`.
pub fn resolve_repo_path(repo_root: &Path, rel_path: &str) -> AppResult<PathBuf> {
    let trimmed = rel_path.trim();
    if trimmed.is_empty() {
        return Err(AppError::Message("Path cannot be empty".to_string()));
    }

    let canonical_root = repo_root
        .canonicalize()
        .map_err(|err| AppError::Message(format!("Invalid repository root: {err}")))?;

    let input_path = Path::new(trimmed);
    let lexical = if input_path.is_absolute() {
        normalize_lexical(input_path)
            .ok_or_else(|| AppError::Message(format!("Invalid path `{trimmed}`")))?
    } else {
        let mut current = canonical_root.clone();
        for comp in input_path.components() {
            match comp {
                Component::CurDir => {}
                Component::ParentDir => {
                    if current == canonical_root || !current.pop() {
                        return Err(AppError::Message(format!(
                            "Path `{trimmed}` escapes the repository root"
                        )));
                    }
                    if !current.starts_with(&canonical_root) {
                        return Err(AppError::Message(format!(
                            "Path `{trimmed}` escapes the repository root"
                        )));
                    }
                }
                Component::Normal(seg) => {
                    if seg == ".git" {
                        return Err(AppError::Message(format!(
                            "Access inside `.git/` is not allowed: `{trimmed}`"
                        )));
                    }
                    current.push(seg);
                }
                Component::RootDir | Component::Prefix(_) => {
                    return Err(AppError::Message(format!("Invalid path `{trimmed}`")));
                }
            }
        }
        current
    };

    // Find the nearest existing ancestor (without following non-existent suffixes) and canonicalize it.
    let mut existing = lexical.as_path();
    let mut suffix_parts: Vec<&std::ffi::OsStr> = Vec::new();
    while fs::symlink_metadata(existing).is_err() {
        let Some(name) = existing.file_name() else {
            return Err(AppError::Message(format!(
                "Path `{trimmed}` is outside the repository root"
            )));
        };
        suffix_parts.push(name);
        existing = existing.parent().ok_or_else(|| {
            AppError::Message(format!("Path `{trimmed}` is outside the repository root"))
        })?;
    }

    let canonical_ancestor = existing
        .canonicalize()
        .map_err(|err| AppError::Message(format!("Could not resolve path `{trimmed}`: {err}")))?;

    if !canonical_ancestor.starts_with(&canonical_root) {
        return Err(AppError::Message(format!(
            "Path `{trimmed}` is outside the repository root"
        )));
    }

    let mut resolved = canonical_ancestor;
    for part in suffix_parts.into_iter().rev() {
        resolved.push(part);
    }

    let rel_inside = resolved.strip_prefix(&canonical_root).map_err(|_| {
        AppError::Message(format!("Path `{trimmed}` is outside the repository root"))
    })?;
    if contains_git_segment(rel_inside) {
        return Err(AppError::Message(format!(
            "Access inside `.git/` is not allowed: `{trimmed}`"
        )));
    }

    Ok(resolved)
}

pub fn core_anthropic_tool_schemas(include_explore: bool) -> Vec<Value> {
    let mut tools = vec![
        json!({
            "name": "list_files",
            "description": "List files in the repository (skips .git, node_modules, target, dist, .next, build, lockfiles; capped at 200 entries).",
            "input_schema": {
                "type": "object",
                "properties": {
                    "path": {
                        "type": "string",
                        "description": "Optional directory relative to the repository root (defaults to repo root)."
                    },
                    "max_depth": {
                        "type": "integer",
                        "description": "Optional maximum traversal depth (default 5)."
                    }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "read_file",
            "description": "Read a text file in the repository with 1-based line numbers (capped at 250 lines / 16 KB per call).",
            "input_schema": {
                "type": "object",
                "properties": {
                    "path": {
                        "type": "string",
                        "description": "File path relative to the repository root."
                    },
                    "start_line": {
                        "type": "integer",
                        "description": "Optional 1-based starting line number."
                    },
                    "end_line": {
                        "type": "integer",
                        "description": "Optional 1-based inclusive ending line number."
                    }
                },
                "required": ["path"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "grep_files",
            "description": "Search tracked text files in the repository using `git grep` (capped at 60 matches / 12 KB).",
            "input_schema": {
                "type": "object",
                "properties": {
                    "pattern": {
                        "type": "string",
                        "description": "Pattern to search for."
                    },
                    "path": {
                        "type": "string",
                        "description": "Optional file or directory path relative to the repository root."
                    }
                },
                "required": ["pattern"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "edit_file",
            "description": "Replace an exact unique string in an existing repository file. Requires user approval unless auto-approved.",
            "input_schema": {
                "type": "object",
                "properties": {
                    "path": {
                        "type": "string",
                        "description": "File path relative to the repository root."
                    },
                    "target": {
                        "type": "string",
                        "description": "Exact existing text to replace (must match uniquely)."
                    },
                    "replacement": {
                        "type": "string",
                        "description": "Replacement text."
                    }
                },
                "required": ["path", "target", "replacement"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "write_file",
            "description": "Create or overwrite a file in the repository (creates parent directories as needed). Requires user approval unless auto-approved.",
            "input_schema": {
                "type": "object",
                "properties": {
                    "path": {
                        "type": "string",
                        "description": "File path relative to the repository root."
                    },
                    "content": {
                        "type": "string",
                        "description": "Full content to write to the file."
                    }
                },
                "required": ["path", "content"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "run_command",
            "description": "Run a shell command inside the repository root (60s timeout, 12 KB output cap). Requires user approval unless auto-approved.",
            "input_schema": {
                "type": "object",
                "properties": {
                    "command": {
                        "type": "string",
                        "description": "Shell command to execute via /bin/sh -lc."
                    }
                },
                "required": ["command"],
                "additionalProperties": false
            }
        }),
    ];

    if include_explore {
        tools.push(json!({
            "name": "explore",
            "description": "Delegate a read-only codebase question to a faster, cheaper sub-agent that lists, searches, and reads files and returns a concise summary.",
            "input_schema": {
                "type": "object",
                "properties": {
                    "question": {
                        "type": "string",
                        "description": "What to investigate in the repository, including any hints on where to look."
                    }
                },
                "required": ["question"],
                "additionalProperties": false
            }
        }));
    }

    tools
}

pub fn tool_list_files(
    repo_root: &Path,
    rel_dir: Option<&str>,
    max_depth: Option<usize>,
) -> AppResult<String> {
    let canonical_root = repo_root
        .canonicalize()
        .map_err(|err| AppError::Message(format!("Invalid repository root: {err}")))?;

    let start_dir = match rel_dir
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != ".")
    {
        Some(dir) => resolve_repo_path(&canonical_root, dir)?,
        None => canonical_root.clone(),
    };

    if !start_dir.is_dir() {
        return Err(AppError::Message(format!(
            "`{}` is not a directory",
            rel_dir.unwrap_or(".")
        )));
    }

    let depth_limit = max_depth.unwrap_or(DEFAULT_LIST_MAX_DEPTH).max(1);
    let mut entries = Vec::new();
    let mut truncated = false;

    collect_files_recursive(
        &canonical_root,
        &start_dir,
        1,
        depth_limit,
        &mut entries,
        &mut truncated,
    )?;

    if entries.is_empty() {
        return Ok("No files found.".to_string());
    }

    let mut out = entries.join("\n");
    if truncated {
        out.push_str(&format!("\n[truncated at {MAX_LIST_ENTRIES} entries]"));
    }
    Ok(out)
}

fn collect_files_recursive(
    canonical_root: &Path,
    dir: &Path,
    depth: usize,
    max_depth: usize,
    entries: &mut Vec<String>,
    truncated: &mut bool,
) -> AppResult<()> {
    if entries.len() >= MAX_LIST_ENTRIES {
        *truncated = true;
        return Ok(());
    }

    let mut children: Vec<fs::DirEntry> = fs::read_dir(dir)?.filter_map(Result::ok).collect();
    children.sort_by_key(|entry| entry.file_name());

    for entry in children {
        if entries.len() >= MAX_LIST_ENTRIES {
            *truncated = true;
            return Ok(());
        }

        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        let file_type = match entry.file_type() {
            Ok(ft) => ft,
            Err(_) => continue,
        };

        if file_type.is_symlink() {
            continue;
        }

        if file_type.is_dir() {
            if SKIPPED_DIRS.contains(&name_str.as_ref()) {
                continue;
            }
            if depth >= max_depth {
                if let Ok(rel) = entry.path().strip_prefix(canonical_root) {
                    entries.push(format!("{}/", rel.to_string_lossy().replace('\\', "/")));
                }
            } else {
                collect_files_recursive(
                    canonical_root,
                    &entry.path(),
                    depth + 1,
                    max_depth,
                    entries,
                    truncated,
                )?;
            }
        } else if file_type.is_file() {
            if SKIPPED_FILES.contains(&name_str.as_ref()) {
                continue;
            }
            if let Ok(rel) = entry.path().strip_prefix(canonical_root) {
                entries.push(rel.to_string_lossy().replace('\\', "/"));
            }
        }
    }

    Ok(())
}

pub fn tool_read_file(
    repo_root: &Path,
    path: &str,
    start_line: Option<usize>,
    end_line: Option<usize>,
) -> AppResult<String> {
    let abs = resolve_repo_path(repo_root, path)?;
    if abs.is_dir() {
        return Err(AppError::Message(format!(
            "`{path}` is a directory, not a file"
        )));
    }

    let content = fs::read_to_string(&abs).map_err(|err| {
        if err.kind() == std::io::ErrorKind::InvalidData {
            AppError::Message(format!("`{path}` is not valid UTF-8 text"))
        } else {
            AppError::Io(err)
        }
    })?;

    let lines: Vec<&str> = content.lines().collect();
    if lines.is_empty() {
        return Ok("(empty file)".to_string());
    }

    let total_lines = lines.len();
    let start = start_line.unwrap_or(1).max(1);
    if start > total_lines {
        return Ok(format!(
            "File `{path}` has {total_lines} lines; requested start_line {start} is past EOF."
        ));
    }

    let max_end = start.saturating_add(MAX_READ_LINES - 1);
    let end = end_line.unwrap_or(max_end).min(max_end).min(total_lines);
    if end < start {
        return Err(AppError::Message(format!(
            "Invalid line range {start}..={end} for `{path}` ({total_lines} lines)"
        )));
    }

    let mut out = String::new();
    let mut last_shown = start - 1;
    let mut byte_truncated = false;

    for (idx, line) in lines[start - 1..end].iter().enumerate() {
        let line_no = start + idx;
        let formatted = format!("{line_no:>4} | {line}");
        let needed = formatted.len() + usize::from(!out.is_empty());

        if out.len() + needed > MAX_READ_BYTES {
            if out.is_empty() {
                let clipped = truncate_utf8_prefix(&formatted, MAX_READ_BYTES);
                out.push_str(clipped);
                last_shown = line_no;
            }
            byte_truncated = true;
            break;
        }

        if !out.is_empty() {
            out.push('\n');
        }
        out.push_str(&formatted);
        last_shown = line_no;
    }

    if last_shown < total_lines || byte_truncated {
        out.push_str(&format!(
            "\n[showing lines {start}-{last_shown} of {total_lines}]"
        ));
    }

    Ok(out)
}

pub async fn tool_grep_files(
    repo_root: &Path,
    pattern: &str,
    rel_path: Option<&str>,
) -> AppResult<String> {
    let trimmed_pattern = pattern.trim();
    if trimmed_pattern.is_empty() {
        return Err(AppError::Message(
            "Search pattern cannot be empty".to_string(),
        ));
    }

    let canonical_root = repo_root
        .canonicalize()
        .map_err(|err| AppError::Message(format!("Invalid repository root: {err}")))?;

    let rel_target = match rel_path
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != ".")
    {
        Some(p) => {
            let abs = resolve_repo_path(&canonical_root, p)?;
            let rel = abs
                .strip_prefix(&canonical_root)
                .map_err(|_| AppError::Message(format!("Path `{p}` escapes repository root")))?;
            let rel_str = rel.to_string_lossy().replace('\\', "/");
            if rel_str.is_empty() {
                None
            } else {
                Some(rel_str)
            }
        }
        None => None,
    };

    let mut args = vec![
        "grep",
        "-n",
        "-I",
        "--max-count",
        "5",
        "--",
        trimmed_pattern,
    ];
    if let Some(target) = rel_target.as_deref() {
        args.push(target);
    }

    match run_cmd("git", &args, Some(&canonical_root), true).await {
        Ok(stdout) => Ok(cap_grep_output(&stdout)),
        Err(AppError::CommandFailed { stderr, .. }) if stderr.is_empty() => {
            Ok("No matches found.".to_string())
        }
        Err(err) => Err(err),
    }
}

fn cap_grep_output(raw: &str) -> String {
    let mut out = String::new();
    let mut count = 0usize;
    let mut truncated = false;

    for line in raw.lines() {
        if count >= MAX_GREP_MATCHES {
            truncated = true;
            break;
        }
        let needed = line.len() + usize::from(!out.is_empty());
        if out.len() + needed > MAX_GREP_BYTES {
            if out.is_empty() {
                out.push_str(truncate_utf8_prefix(line, MAX_GREP_BYTES));
            }
            truncated = true;
            break;
        }
        if !out.is_empty() {
            out.push('\n');
        }
        out.push_str(line);
        count += 1;
    }

    if out.is_empty() {
        return "No matches found.".to_string();
    }
    if truncated {
        out.push_str(&format!(
            "\n[truncated at {count} matches / {} KB]",
            MAX_GREP_BYTES / 1024
        ));
    }
    out
}

pub fn preview_edit_detail(
    repo_root: &Path,
    path: &str,
    target: &str,
    replacement: &str,
) -> AppResult<String> {
    let abs = resolve_repo_path(repo_root, path)?;
    if !abs.exists() {
        return Err(AppError::Message(format!("File not found: `{path}`")));
    }

    let shorten = |text: &str| -> String {
        if text.len() > 1500 {
            format!("{}\n...", truncate_utf8_prefix(text, 1500))
        } else {
            text.to_string()
        }
    };

    let removed = shorten(target)
        .lines()
        .map(|line| format!("- {line}"))
        .collect::<Vec<_>>()
        .join("\n");
    let added = shorten(replacement)
        .lines()
        .map(|line| format!("+ {line}"))
        .collect::<Vec<_>>()
        .join("\n");

    Ok(format!("{removed}\n{added}"))
}

pub fn tool_edit_file(
    repo_root: &Path,
    path: &str,
    target: &str,
    replacement: &str,
) -> AppResult<String> {
    if target.is_empty() {
        return Err(AppError::Message("`target` cannot be empty".to_string()));
    }

    let abs = resolve_repo_path(repo_root, path)?;
    if !abs.exists() {
        return Err(AppError::Message(format!("File not found: `{path}`")));
    }
    if abs.is_dir() {
        return Err(AppError::Message(format!(
            "`{path}` is a directory, not a file"
        )));
    }

    let content = fs::read_to_string(&abs)?;
    let matches = content.matches(target).count();
    if matches == 0 {
        return Err(AppError::Message(format!(
            "Target text not found in `{path}`. Re-read the file and match exact text."
        )));
    }
    if matches > 1 {
        return Err(AppError::Message(format!(
            "Target text matched {matches} times in `{path}`; include more surrounding context so it matches uniquely."
        )));
    }

    let updated = content.replacen(target, replacement, 1);
    let old_lines = content.lines().count() as isize;
    let new_lines = updated.lines().count() as isize;
    let delta = new_lines - old_lines;

    fs::write(&abs, &updated)?;
    Ok(format!(
        "Edited `{path}` ({new_lines} lines, {delta:+} lines)"
    ))
}

pub fn tool_write_file(repo_root: &Path, path: &str, content: &str) -> AppResult<String> {
    let abs = resolve_repo_path(repo_root, path)?;
    if abs.is_dir() {
        return Err(AppError::Message(format!(
            "`{path}` is a directory, not a file"
        )));
    }

    let existed = abs.exists();
    if let Some(parent) = abs.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::write(&abs, content)?;

    let action = if existed { "Updated" } else { "Created" };
    Ok(format!(
        "{action} `{path}` ({} bytes, {} lines)",
        content.len(),
        content.lines().count()
    ))
}

pub async fn tool_run_command(repo_root: &Path, command: &str) -> AppResult<String> {
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return Err(AppError::Message("Command cannot be empty".to_string()));
    }

    let canonical_root = repo_root
        .canonicalize()
        .map_err(|err| AppError::Message(format!("Invalid repository root: {err}")))?;

    let mut cmd = Command::new("/bin/sh");
    cmd.args(["-lc", trimmed])
        .current_dir(&canonical_root)
        .env("PATH", augmented_path())
        .env("CI", "1")
        .env("FORCE_COLOR", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    for var in STRIPPED_SECRET_VARS {
        cmd.env_remove(var);
    }

    let output = tokio::time::timeout(COMMAND_TIMEOUT, cmd.output())
        .await
        .map_err(|_| {
            AppError::Message(format!(
                "Command timed out after {}s",
                COMMAND_TIMEOUT.as_secs()
            ))
        })?
        .map_err(AppError::Io)?;

    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);

    let mut combined = String::new();
    if !stdout.trim().is_empty() {
        combined.push_str(stdout.trim_end());
    }
    if !stderr.trim().is_empty() {
        if !combined.is_empty() {
            combined.push('\n');
        }
        combined.push_str(stderr.trim_end());
    }

    let capped = if combined.len() > MAX_COMMAND_BYTES {
        format!(
            "{}\n[output truncated at {} KB]",
            truncate_utf8_prefix(&combined, MAX_COMMAND_BYTES),
            MAX_COMMAND_BYTES / 1024
        )
    } else {
        combined
    };

    let code = output.code_or_signal();
    if capped.is_empty() {
        Ok(format!("[exit code {code}]"))
    } else {
        Ok(format!("{capped}\n[exit code {code}]"))
    }
}

trait OutputCodeExt {
    fn code_or_signal(&self) -> String;
}

impl OutputCodeExt for std::process::Output {
    fn code_or_signal(&self) -> String {
        match self.status.code() {
            Some(c) => c.to_string(),
            None => "terminated".to_string(),
        }
    }
}

fn truncate_utf8_prefix(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        fn new(label: &str) -> Self {
            let dir = std::env::temp_dir()
                .join(format!("code-deck-test-{label}-{}", uuid::Uuid::new_v4()));
            fs::create_dir_all(&dir).unwrap();
            Self { path: dir }
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    #[test]
    fn blocks_path_traversal_and_git_directory() {
        let tmp = TempDir::new("paths");
        fs::create_dir_all(tmp.path.join(".git")).unwrap();
        fs::write(tmp.path.join(".git/config"), "[core]\n").unwrap();
        fs::create_dir_all(tmp.path.join("src")).unwrap();
        fs::write(tmp.path.join("src/main.rs"), "fn main() {}\n").unwrap();

        assert!(resolve_repo_path(&tmp.path, "../../etc/passwd").is_err());
        assert!(resolve_repo_path(&tmp.path, "src/../../etc/passwd").is_err());
        assert!(resolve_repo_path(&tmp.path, "/etc/passwd").is_err());
        assert!(resolve_repo_path(&tmp.path, "").is_err());
        assert!(resolve_repo_path(&tmp.path, ".git/config").is_err());
        assert!(resolve_repo_path(&tmp.path, ".git").is_err());

        let valid = resolve_repo_path(&tmp.path, "src/main.rs").unwrap();
        assert!(valid.ends_with("src/main.rs"));

        let new_nested = resolve_repo_path(&tmp.path, "nested/dir/file.txt").unwrap();
        assert!(new_nested.ends_with("nested/dir/file.txt"));
    }

    #[test]
    fn read_file_slices_numbered_lines() {
        let tmp = TempDir::new("read");
        fs::write(
            tmp.path.join("notes.txt"),
            "alpha\nbeta\ngamma\ndelta\nepsilon\n",
        )
        .unwrap();

        let sliced = tool_read_file(&tmp.path, "notes.txt", Some(2), Some(4)).unwrap();
        assert!(sliced.contains("   2 | beta"));
        assert!(sliced.contains("   3 | gamma"));
        assert!(sliced.contains("   4 | delta"));
        assert!(!sliced.contains("alpha"));
        assert!(!sliced.contains("epsilon"));
        assert!(sliced.contains("[showing lines 2-4 of 5]"));
    }

    #[test]
    fn edit_file_replaces_exact_match_and_errors_on_missing_target() {
        let tmp = TempDir::new("edit");
        fs::write(
            tmp.path.join("lib.rs"),
            "pub fn greet() -> &'static str {\n    \"hi\"\n}\n",
        )
        .unwrap();

        let res = tool_edit_file(&tmp.path, "lib.rs", "\"hi\"", "\"hello\"").unwrap();
        assert!(res.contains("Edited `lib.rs`"));
        let updated = fs::read_to_string(tmp.path.join("lib.rs")).unwrap();
        assert!(updated.contains("\"hello\""));

        let err = tool_edit_file(&tmp.path, "lib.rs", "nonexistent snippet", "x").unwrap_err();
        assert!(err.to_string().contains("not found"));
    }

    #[test]
    fn write_file_creates_parents_inside_temp_dir() {
        let tmp = TempDir::new("write");
        let msg = tool_write_file(&tmp.path, "deep/dir/hello.txt", "line1\nline2\n").unwrap();
        assert!(msg.contains("Created `deep/dir/hello.txt`"));
        assert_eq!(
            fs::read_to_string(tmp.path.join("deep/dir/hello.txt")).unwrap(),
            "line1\nline2\n"
        );

        // Cannot write inside .git/
        assert!(tool_write_file(&tmp.path, ".git/hooks/pre-commit", "#!/bin/sh\n").is_err());
    }

    #[test]
    fn core_schemas_include_explore_only_when_enabled() {
        let without = core_anthropic_tool_schemas(false);
        assert_eq!(without.len(), 6);
        assert!(without.iter().all(|t| t["name"] != "explore"));

        let with = core_anthropic_tool_schemas(true);
        assert_eq!(with.len(), 7);
        assert!(with.iter().any(|t| t["name"] == "explore"));
    }
}
