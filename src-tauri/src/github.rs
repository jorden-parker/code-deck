use serde::{Deserialize, Serialize};
use std::path::Path;

use crate::cmd::run_cmd;
use crate::error::{AppError, AppResult};
use crate::git::{list_worktrees, worktree_target_dir, WorktreeInfo};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GhStatus {
    pub installed: bool,
    pub authenticated: bool,
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrSummary {
    pub number: u64,
    pub title: String,
    pub state: String,
    pub is_draft: bool,
    pub author: String,
    pub head_ref_name: String,
    pub base_ref_name: String,
    pub updated_at: String,
    pub additions: u64,
    pub deletions: u64,
    pub changed_files: u64,
    pub review_decision: String,
    pub checks_state: String,
    pub url: String,
    pub labels: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrCheckItem {
    pub name: String,
    pub status: String,
    pub conclusion: String,
    pub details_url: Option<String>,
    pub run_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrCommentItem {
    pub id: String,
    pub author: String,
    pub body: String,
    pub created_at: String,
    pub path: Option<String>,
    pub line: Option<u64>,
    pub is_review_comment: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrFileItem {
    pub path: String,
    pub additions: u64,
    pub deletions: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrDetail {
    pub summary: PrSummary,
    pub body: String,
    pub mergeable: String,
    pub checks: Vec<PrCheckItem>,
    pub comments: Vec<PrCommentItem>,
    pub files: Vec<PrFileItem>,
    pub diff: String,
}

pub async fn check_gh_status() -> GhStatus {
    match run_cmd("gh", &["auth", "status"], None, true).await {
        Ok(out) => {
            let first = out
                .lines()
                .find(|l| !l.trim().is_empty())
                .unwrap_or("Authenticated with gh CLI")
                .trim()
                .to_string();
            GhStatus {
                installed: true,
                authenticated: true,
                summary: first,
            }
        }
        Err(AppError::Message(msg)) if msg.contains("was not found") => GhStatus {
            installed: false,
            authenticated: false,
            summary: msg,
        },
        Err(err) => GhStatus {
            installed: true,
            authenticated: false,
            summary: err.to_string(),
        },
    }
}

fn summarize_checks(rollup: &[serde_json::Value]) -> (String, Vec<PrCheckItem>) {
    let mut items = Vec::new();
    let mut has_fail = false;
    let mut has_pending = false;

    for entry in rollup {
        let name = entry
            .get("name")
            .or_else(|| entry.get("context"))
            .and_then(|v| v.as_str())
            .unwrap_or("check")
            .to_string();
        let status = entry
            .get("status")
            .or_else(|| entry.get("state"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_uppercase();
        let conclusion = entry
            .get("conclusion")
            .or_else(|| entry.get("state"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_uppercase();
        let details_url = entry
            .get("detailsUrl")
            .or_else(|| entry.get("targetUrl"))
            .and_then(|v| v.as_str())
            .map(ToString::to_string);

        let run_id = details_url.as_deref().and_then(extract_actions_run_id);

        if matches!(
            conclusion.as_str(),
            "FAILURE" | "ERROR" | "TIMED_OUT" | "CANCELLED" | "ACTION_REQUIRED"
        ) {
            has_fail = true;
        } else if matches!(
            status.as_str(),
            "IN_PROGRESS" | "QUEUED" | "PENDING" | "WAITING"
        ) || conclusion.is_empty()
        {
            has_pending = true;
        }

        items.push(PrCheckItem {
            name,
            status,
            conclusion,
            details_url,
            run_id,
        });
    }

    let overall = if items.is_empty() {
        "NONE"
    } else if has_fail {
        "FAILURE"
    } else if has_pending {
        "PENDING"
    } else {
        "SUCCESS"
    };

    (overall.to_string(), items)
}

pub fn extract_actions_run_id(url: &str) -> Option<String> {
    let marker = "/actions/runs/";
    let idx = url.find(marker)?;
    let rest = &url[idx + marker.len()..];
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    if digits.is_empty() {
        None
    } else {
        Some(digits)
    }
}

fn parse_pr_summary(v: &serde_json::Value) -> (PrSummary, Vec<PrCheckItem>) {
    let rollup = v
        .get("statusCheckRollup")
        .and_then(|r| r.as_array())
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let (checks_state, checks) = summarize_checks(rollup);

    let labels = v
        .get("labels")
        .and_then(|l| l.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|item| {
                    item.get("name")
                        .and_then(|n| n.as_str())
                        .map(ToString::to_string)
                })
                .collect()
        })
        .unwrap_or_default();

    let summary = PrSummary {
        number: v.get("number").and_then(|n| n.as_u64()).unwrap_or(0),
        title: v
            .get("title")
            .and_then(|s| s.as_str())
            .unwrap_or("")
            .to_string(),
        state: v
            .get("state")
            .and_then(|s| s.as_str())
            .unwrap_or("OPEN")
            .to_string(),
        is_draft: v.get("isDraft").and_then(|b| b.as_bool()).unwrap_or(false),
        author: v
            .get("author")
            .and_then(|a| a.get("login"))
            .and_then(|s| s.as_str())
            .unwrap_or("unknown")
            .to_string(),
        head_ref_name: v
            .get("headRefName")
            .and_then(|s| s.as_str())
            .unwrap_or("")
            .to_string(),
        base_ref_name: v
            .get("baseRefName")
            .and_then(|s| s.as_str())
            .unwrap_or("main")
            .to_string(),
        updated_at: v
            .get("updatedAt")
            .and_then(|s| s.as_str())
            .unwrap_or("")
            .to_string(),
        additions: v.get("additions").and_then(|n| n.as_u64()).unwrap_or(0),
        deletions: v.get("deletions").and_then(|n| n.as_u64()).unwrap_or(0),
        changed_files: v.get("changedFiles").and_then(|n| n.as_u64()).unwrap_or(0),
        review_decision: v
            .get("reviewDecision")
            .and_then(|s| s.as_str())
            .unwrap_or("")
            .to_string(),
        checks_state,
        url: v
            .get("url")
            .and_then(|s| s.as_str())
            .unwrap_or("")
            .to_string(),
        labels,
    };

    (summary, checks)
}

pub async fn list_prs(repo_path: &str, state: &str) -> AppResult<Vec<PrSummary>> {
    let valid_state = match state {
        "open" | "closed" | "merged" | "all" => state,
        _ => "open",
    };

    let out = run_cmd(
        "gh",
        &[
            "pr",
            "list",
            "--state",
            valid_state,
            "--limit",
            "30",
            "--json",
            "number,title,state,isDraft,author,headRefName,baseRefName,updatedAt,additions,deletions,changedFiles,reviewDecision,statusCheckRollup,url,labels",
        ],
        Some(Path::new(repo_path)),
        true,
    )
    .await?;

    let raw: Vec<serde_json::Value> = serde_json::from_str(&out)?;
    Ok(raw.iter().map(|v| parse_pr_summary(v).0).collect())
}

pub async fn get_pr_detail(repo_path: &str, number: u64) -> AppResult<PrDetail> {
    let dir = Path::new(repo_path);
    let num_str = number.to_string();

    let view_out = run_cmd(
        "gh",
        &[
            "pr",
            "view",
            &num_str,
            "--json",
            "number,title,body,state,isDraft,author,headRefName,baseRefName,updatedAt,additions,deletions,changedFiles,reviewDecision,mergeable,statusCheckRollup,url,labels,files,comments,reviews",
        ],
        Some(dir),
        true,
    )
    .await?;

    let val: serde_json::Value = serde_json::from_str(&view_out)?;
    let (summary, checks) = parse_pr_summary(&val);

    let body = val
        .get("body")
        .and_then(|s| s.as_str())
        .unwrap_or("")
        .to_string();
    let mergeable = val
        .get("mergeable")
        .and_then(|s| s.as_str())
        .unwrap_or("UNKNOWN")
        .to_string();

    let files = val
        .get("files")
        .and_then(|f| f.as_array())
        .map(|arr| {
            arr.iter()
                .map(|item| PrFileItem {
                    path: item
                        .get("path")
                        .and_then(|s| s.as_str())
                        .unwrap_or("")
                        .to_string(),
                    additions: item.get("additions").and_then(|n| n.as_u64()).unwrap_or(0),
                    deletions: item.get("deletions").and_then(|n| n.as_u64()).unwrap_or(0),
                })
                .collect()
        })
        .unwrap_or_default();

    let mut comments = Vec::new();
    if let Some(arr) = val.get("comments").and_then(|c| c.as_array()) {
        for item in arr {
            comments.push(PrCommentItem {
                id: item
                    .get("id")
                    .and_then(|s| s.as_str())
                    .unwrap_or("")
                    .to_string(),
                author: item
                    .get("author")
                    .and_then(|a| a.get("login"))
                    .and_then(|s| s.as_str())
                    .unwrap_or("unknown")
                    .to_string(),
                body: item
                    .get("body")
                    .and_then(|s| s.as_str())
                    .unwrap_or("")
                    .to_string(),
                created_at: item
                    .get("createdAt")
                    .and_then(|s| s.as_str())
                    .unwrap_or("")
                    .to_string(),
                path: None,
                line: None,
                is_review_comment: false,
            });
        }
    }

    // Fetch inline review comments via gh api (best-effort; works with GitHub.com and GHE)
    let api_path = format!("repos/{{owner}}/{{repo}}/pulls/{num_str}/comments");
    if let Ok(inline_raw) = run_cmd("gh", &["api", &api_path], Some(dir), true).await {
        if let Ok(inline_arr) = serde_json::from_str::<Vec<serde_json::Value>>(&inline_raw) {
            for item in inline_arr {
                comments.push(PrCommentItem {
                    id: item
                        .get("id")
                        .and_then(|n| n.as_u64())
                        .map(|n| n.to_string())
                        .unwrap_or_default(),
                    author: item
                        .get("user")
                        .and_then(|u| u.get("login"))
                        .and_then(|s| s.as_str())
                        .unwrap_or("unknown")
                        .to_string(),
                    body: item
                        .get("body")
                        .and_then(|s| s.as_str())
                        .unwrap_or("")
                        .to_string(),
                    created_at: item
                        .get("created_at")
                        .and_then(|s| s.as_str())
                        .unwrap_or("")
                        .to_string(),
                    path: item
                        .get("path")
                        .and_then(|s| s.as_str())
                        .map(ToString::to_string),
                    line: item
                        .get("line")
                        .or_else(|| item.get("original_line"))
                        .and_then(|n| n.as_u64()),
                    is_review_comment: true,
                });
            }
        }
    }

    let diff = run_cmd("gh", &["pr", "diff", &num_str], Some(dir), true)
        .await
        .unwrap_or_default();

    Ok(PrDetail {
        summary,
        body,
        mergeable,
        checks,
        comments,
        files,
        diff,
    })
}

pub async fn get_pr_failed_logs(repo_path: &str, number: u64) -> AppResult<String> {
    let detail = get_pr_detail(repo_path, number).await?;
    let mut run_ids: Vec<String> = detail
        .checks
        .iter()
        .filter(|c| {
            matches!(
                c.conclusion.as_str(),
                "FAILURE" | "ERROR" | "TIMED_OUT" | "CANCELLED"
            )
        })
        .filter_map(|c| c.run_id.clone())
        .collect();
    run_ids.sort();
    run_ids.dedup();

    if run_ids.is_empty() {
        return Ok("No failed GitHub Actions runs found for this pull request.".to_string());
    }

    let mut sections = Vec::new();
    for run_id in run_ids.into_iter().take(3) {
        let log = run_cmd(
            "gh",
            &["run", "view", &run_id, "--log-failed"],
            Some(Path::new(repo_path)),
            true,
        )
        .await
        .unwrap_or_else(|err| format!("Failed to fetch log for run {run_id}: {err}"));

        let truncated: String = log.chars().take(12_000).collect();
        sections.push(format!("=== Run {run_id} ===\n{truncated}"));
    }

    Ok(sections.join("\n\n"))
}

pub async fn checkout_pr_worktree(repo_path: &str, number: u64) -> AppResult<WorktreeInfo> {
    let dir = Path::new(repo_path);
    let local_branch = format!("pr-{number}");
    let refspec = format!("pull/{number}/head:{local_branch}");

    // Fetch PR ref without modifying current branch
    run_cmd("git", &["fetch", "origin", &refspec], Some(dir), true).await?;

    let existing = list_worktrees(repo_path).await?;
    if let Some(found) = existing
        .into_iter()
        .find(|w| w.branch.as_deref() == Some(local_branch.as_str()))
    {
        return Ok(found);
    }

    let target = worktree_target_dir(repo_path, &local_branch)?;
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let target_str = target.to_string_lossy().into_owned();

    run_cmd(
        "git",
        &["worktree", "add", "--", &target_str, &local_branch],
        Some(dir),
        true,
    )
    .await?;

    let trees = list_worktrees(repo_path).await?;
    trees
        .into_iter()
        .find(|w| w.path == target_str || w.branch.as_deref() == Some(local_branch.as_str()))
        .ok_or_else(|| AppError::Message("Checked out PR worktree was not found".to_string()))
}

pub async fn create_pr(
    repo_path: &str,
    title: &str,
    body: &str,
    base: Option<&str>,
    draft: bool,
) -> AppResult<String> {
    if title.trim().is_empty() {
        return Err(AppError::Message("PR title cannot be empty".to_string()));
    }
    let mut args = vec!["pr", "create", "--title", title.trim(), "--body", body];
    if let Some(b) = base.filter(|s| !s.trim().is_empty()) {
        args.push("--base");
        args.push(b.trim());
    }
    if draft {
        args.push("--draft");
    }
    let out = run_cmd("gh", &args, Some(Path::new(repo_path)), true).await?;
    Ok(out.trim().to_string())
}

pub async fn merge_pr(repo_path: &str, number: u64, method: &str) -> AppResult<String> {
    let num_str = number.to_string();
    let flag = match method {
        "squash" => "--squash",
        "rebase" => "--rebase",
        _ => "--merge",
    };
    let out = run_cmd(
        "gh",
        &["pr", "merge", &num_str, flag],
        Some(Path::new(repo_path)),
        true,
    )
    .await?;
    Ok(out.trim().to_string())
}

pub async fn submit_pr_review(
    repo_path: &str,
    number: u64,
    event: &str,
    body: &str,
) -> AppResult<String> {
    let num_str = number.to_string();
    let flag = match event {
        "approve" => "--approve",
        "request_changes" => "--request-changes",
        _ => "--comment",
    };
    let mut args = vec!["pr", "review", &num_str, flag];
    if !body.trim().is_empty() {
        args.push("--body");
        args.push(body.trim());
    }
    let out = run_cmd("gh", &args, Some(Path::new(repo_path)), true).await?;
    Ok(out.trim().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_run_id_from_github_actions_url() {
        assert_eq!(
            extract_actions_run_id("https://github.com/acme/web/actions/runs/987654321/job/111"),
            Some("987654321".to_string())
        );
        assert_eq!(extract_actions_run_id("https://example.com/status"), None);
    }
}
