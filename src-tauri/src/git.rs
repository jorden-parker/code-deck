use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

use crate::cmd::run_cmd;
use crate::error::{AppError, AppResult};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoInfo {
    pub path: String,
    pub name: String,
    pub branch: String,
    pub remote_url: Option<String>,
    pub github_slug: Option<String>,
    pub dirty_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeInfo {
    pub path: String,
    pub head: String,
    pub branch: Option<String>,
    pub is_main: bool,
    pub is_detached: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalDiffSummary {
    pub status_lines: Vec<String>,
    pub unstaged_diff: String,
    pub staged_diff: String,
}

pub fn validate_git_ref_name(name: &str) -> AppResult<()> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err(AppError::Message("Branch name cannot be empty".to_string()));
    }
    if trimmed.starts_with('-') || trimmed.contains("..") || trimmed.contains(' ') {
        return Err(AppError::Message(format!(
            "Invalid branch name `{trimmed}`"
        )));
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '-' | '_' | '.'))
    {
        return Err(AppError::Message(format!(
            "Branch name `{trimmed}` contains disallowed characters"
        )));
    }
    Ok(())
}

pub fn parse_github_slug(remote: &str) -> Option<String> {
    let trimmed = remote.trim().trim_end_matches(".git");
    if let Some(rest) = trimmed.strip_prefix("git@") {
        let (_, path) = rest.split_once(':')?;
        let parts: Vec<&str> = path.split('/').filter(|p| !p.is_empty()).collect();
        if parts.len() >= 2 {
            return Some(format!(
                "{}/{}",
                parts[parts.len() - 2],
                parts[parts.len() - 1]
            ));
        }
        return None;
    }
    if trimmed.starts_with("https://")
        || trimmed.starts_with("http://")
        || trimmed.starts_with("ssh://")
    {
        let parsed = url::Url::parse(trimmed).ok()?;
        let parts: Vec<&str> = parsed.path().split('/').filter(|p| !p.is_empty()).collect();
        if parts.len() >= 2 {
            return Some(format!(
                "{}/{}",
                parts[parts.len() - 2],
                parts[parts.len() - 1]
            ));
        }
    }
    None
}

pub fn parse_worktree_porcelain(stdout: &str) -> Vec<WorktreeInfo> {
    let mut worktrees = Vec::new();
    let mut current_path: Option<String> = None;
    let mut current_head = String::new();
    let mut current_branch: Option<String> = None;
    let mut is_detached = false;

    let flush = |worktrees: &mut Vec<WorktreeInfo>,
                 path: &mut Option<String>,
                 head: &mut String,
                 branch: &mut Option<String>,
                 detached: &mut bool| {
        if let Some(p) = path.take() {
            let is_main = worktrees.is_empty();
            worktrees.push(WorktreeInfo {
                path: p,
                head: std::mem::take(head),
                branch: branch.take(),
                is_main,
                is_detached: *detached,
            });
            *detached = false;
        }
    };

    for line in stdout.lines() {
        if line.trim().is_empty() {
            flush(
                &mut worktrees,
                &mut current_path,
                &mut current_head,
                &mut current_branch,
                &mut is_detached,
            );
            continue;
        }
        if let Some(p) = line.strip_prefix("worktree ") {
            current_path = Some(p.trim().to_string());
        } else if let Some(h) = line.strip_prefix("HEAD ") {
            current_head = h.trim().chars().take(12).collect();
        } else if let Some(b) = line.strip_prefix("branch ") {
            let clean = b
                .trim()
                .strip_prefix("refs/heads/")
                .unwrap_or(b.trim())
                .to_string();
            current_branch = Some(clean);
        } else if line.trim() == "detached" {
            is_detached = true;
        }
    }

    flush(
        &mut worktrees,
        &mut current_path,
        &mut current_head,
        &mut current_branch,
        &mut is_detached,
    );

    worktrees
}

pub async fn inspect_repo(path: &str) -> AppResult<RepoInfo> {
    let dir = Path::new(path);
    let root = run_cmd("git", &["rev-parse", "--show-toplevel"], Some(dir), true)
        .await?
        .trim()
        .to_string();
    let root_path = Path::new(&root);

    let branch = run_cmd(
        "git",
        &["rev-parse", "--abbrev-ref", "HEAD"],
        Some(root_path),
        true,
    )
    .await
    .map(|s| s.trim().to_string())
    .unwrap_or_else(|_| "HEAD".to_string());

    let remote_url = run_cmd(
        "git",
        &["remote", "get-url", "origin"],
        Some(root_path),
        true,
    )
    .await
    .ok()
    .map(|s| s.trim().to_string())
    .filter(|s| !s.is_empty());

    let github_slug = remote_url.as_deref().and_then(parse_github_slug);

    let status_out = run_cmd("git", &["status", "--porcelain"], Some(root_path), true)
        .await
        .unwrap_or_default();
    let dirty_count = status_out.lines().filter(|l| !l.trim().is_empty()).count();

    let name = root_path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| root.clone());

    Ok(RepoInfo {
        path: root,
        name,
        branch,
        remote_url,
        github_slug,
        dirty_count,
    })
}

pub async fn list_worktrees(repo_path: &str) -> AppResult<Vec<WorktreeInfo>> {
    let out = run_cmd(
        "git",
        &["worktree", "list", "--porcelain"],
        Some(Path::new(repo_path)),
        true,
    )
    .await?;
    Ok(parse_worktree_porcelain(&out))
}

pub fn worktree_target_dir(repo_path: &str, slug: &str) -> AppResult<PathBuf> {
    let repo = Path::new(repo_path);
    let parent = repo
        .parent()
        .ok_or_else(|| AppError::Message("Repository has no parent directory".to_string()))?;
    let repo_name = repo
        .file_name()
        .ok_or_else(|| AppError::Message("Repository path has no directory name".to_string()))?
        .to_string_lossy();
    let safe_slug: String = slug
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .collect();
    Ok(parent
        .join(format!("{repo_name}-worktrees"))
        .join(safe_slug))
}

pub async fn create_worktree(
    repo_path: &str,
    branch: &str,
    base_ref: Option<&str>,
) -> AppResult<WorktreeInfo> {
    validate_git_ref_name(branch)?;
    if let Some(base) = base_ref {
        if !base.trim().is_empty() {
            validate_git_ref_name(base)?;
        }
    }

    let target = worktree_target_dir(repo_path, branch)?;
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let target_str = target.to_string_lossy().into_owned();

    // Check if branch already exists locally
    let branch_exists = run_cmd(
        "git",
        &[
            "show-ref",
            "--verify",
            "--quiet",
            &format!("refs/heads/{branch}"),
        ],
        Some(Path::new(repo_path)),
        true,
    )
    .await
    .is_ok();

    if branch_exists {
        run_cmd(
            "git",
            &["worktree", "add", "--", &target_str, branch],
            Some(Path::new(repo_path)),
            true,
        )
        .await?;
    } else if let Some(base) = base_ref.filter(|b| !b.trim().is_empty()) {
        run_cmd(
            "git",
            &["worktree", "add", "-b", branch, "--", &target_str, base],
            Some(Path::new(repo_path)),
            true,
        )
        .await?;
    } else {
        run_cmd(
            "git",
            &["worktree", "add", "-b", branch, "--", &target_str],
            Some(Path::new(repo_path)),
            true,
        )
        .await?;
    }

    let trees = list_worktrees(repo_path).await?;
    trees
        .into_iter()
        .find(|w| w.path == target_str || w.branch.as_deref() == Some(branch))
        .ok_or_else(|| AppError::Message("Worktree created but not found in list".to_string()))
}

pub async fn remove_worktree(repo_path: &str, worktree_path: &str, force: bool) -> AppResult<()> {
    let mut args = vec!["worktree", "remove"];
    if force {
        args.push("--force");
    }
    args.push("--");
    args.push(worktree_path);
    run_cmd("git", &args, Some(Path::new(repo_path)), true).await?;
    Ok(())
}

pub async fn get_local_diff(repo_path: &str) -> AppResult<LocalDiffSummary> {
    let dir = Path::new(repo_path);
    let status = run_cmd("git", &["status", "--short"], Some(dir), true).await?;
    let unstaged = run_cmd("git", &["diff"], Some(dir), true).await?;
    let staged = run_cmd("git", &["diff", "--cached"], Some(dir), true).await?;

    Ok(LocalDiffSummary {
        status_lines: status
            .lines()
            .filter(|l| !l.trim().is_empty())
            .map(ToString::to_string)
            .collect(),
        unstaged_diff: unstaged,
        staged_diff: staged,
    })
}

pub async fn get_branch_diff(repo_path: &str, base_ref: &str) -> AppResult<String> {
    validate_git_ref_name(base_ref)?;
    let range = format!("{base_ref}...HEAD");
    run_cmd("git", &["diff", &range], Some(Path::new(repo_path)), true).await
}

pub async fn commit_and_push(
    repo_path: &str,
    message: &str,
    stage_all: bool,
    push: bool,
) -> AppResult<String> {
    let trimmed = message.trim();
    if trimmed.is_empty() {
        return Err(AppError::Message(
            "Commit message cannot be empty".to_string(),
        ));
    }
    let dir = Path::new(repo_path);
    if stage_all {
        run_cmd("git", &["add", "-A"], Some(dir), true).await?;
    }
    let commit_out = run_cmd("git", &["commit", "-m", trimmed], Some(dir), true).await?;
    if push {
        let branch = run_cmd(
            "git",
            &["rev-parse", "--abbrev-ref", "HEAD"],
            Some(dir),
            true,
        )
        .await?
        .trim()
        .to_string();
        let push_out = run_cmd("git", &["push", "-u", "origin", &branch], Some(dir), true).await?;
        return Ok(format!("{commit_out}\n{push_out}").trim().to_string());
    }
    Ok(commit_out.trim().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_github_slugs() {
        assert_eq!(
            parse_github_slug("git@github.com:jorden/code-deck.git").as_deref(),
            Some("jorden/code-deck")
        );
        assert_eq!(
            parse_github_slug("https://github.enterprise.local/org/repo.git").as_deref(),
            Some("org/repo")
        );
    }

    #[test]
    fn validates_branch_names() {
        assert!(validate_git_ref_name("feat/pr-viewer").is_ok());
        assert!(validate_git_ref_name("--exec=bad").is_err());
        assert!(validate_git_ref_name("bad branch").is_err());
        assert!(validate_git_ref_name("a..b").is_err());
    }

    #[test]
    fn parses_porcelain_worktrees() {
        let sample = "\
worktree /Users/jorden/src/app
HEAD 1234567890abcdef1234567890
branch refs/heads/main

worktree /Users/jorden/src/app-worktrees/pr-42
HEAD abcdef1234567890abcdef1234
detached
";
        let trees = parse_worktree_porcelain(sample);
        assert_eq!(trees.len(), 2);
        assert!(trees[0].is_main);
        assert_eq!(trees[0].branch.as_deref(), Some("main"));
        assert!(!trees[1].is_main);
        assert!(trees[1].is_detached);
    }
}
