use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, State};

use crate::agent_tools::{ApprovalDecision, ApprovalRegistry};
use crate::browser_mcp::{
    build_browser_system_prompt, BrowserBridgeState, BROWSER_MCP_ALLOWED_TOOLS,
};
use crate::cmd::command_exists;
use crate::config::{
    add_recent_repo, load_config, save_config, threads_dir, validate_localhost_preview_url,
    validate_proxy_url, AgentBackend, AppConfig, BrowserCheckMode,
};
use crate::cost::UsageSummary;
use crate::error::{AppError, AppResult};
use crate::github::{GhStatus, PrDetail, PrSummary};
use crate::ports::LocalPortInfo;
use crate::preview_proxy::{PreviewProxyState, PreviewProxyTarget};
use crate::prompts::{
    build_address_comments_prompt, build_draft_pr_prompt, build_explain_pr_prompt,
    build_fix_ci_prompt, build_review_guide_prompt, parse_review_guide_steps, ReviewGuideStep,
};
use crate::proxy::{
    list_models as proxy_list_models, run_claude_cli_stream, run_oneshot_prompt, AgentRunResult,
    CancelRegistry, ChatMessagePayload,
};

mod agent_loop;
mod agent_tools;
mod browser_mcp;
mod cmd;
mod config;
mod cost;
mod error;
mod git;
mod github;
mod ports;
mod preview_proxy;
mod prompts;
mod proxy;

pub struct AppState {
    pub cancels: CancelRegistry,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvironmentStatus {
    pub git_installed: bool,
    pub gh_status: GhStatus,
    pub claude_installed: bool,
    pub allowed_proxy_host: Option<String>,
    pub zero_telemetry: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DraftPrResult {
    pub title: String,
    pub body: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedThreadMessage {
    #[serde(default)]
    pub id: String,
    pub role: String,
    pub content: String,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub tool_events: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedThread {
    pub id: String,
    pub repo_path: String,
    #[serde(default)]
    pub worktree_path: Option<String>,
    pub title: String,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub updated_at: String,
    #[serde(default)]
    pub messages: Vec<SavedThreadMessage>,
}

fn validate_thread_id(thread_id: &str) -> AppResult<&str> {
    let trimmed = thread_id.trim();
    if trimmed.is_empty()
        || !trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
    {
        return Err(AppError::Message(format!(
            "Invalid thread ID `{thread_id}`"
        )));
    }
    Ok(trimmed)
}

fn thread_file_path(thread_id: &str) -> AppResult<PathBuf> {
    let valid = validate_thread_id(thread_id)?;
    Ok(threads_dir()?.join(format!("{valid}.json")))
}

fn parse_draft_pr_result(raw: &str, branch: &str) -> DraftPrResult {
    let trimmed = raw.trim();
    let candidate = if let (Some(start), Some(end)) = (trimmed.find('{'), trimmed.rfind('}')) {
        if start <= end {
            &trimmed[start..=end]
        } else {
            trimmed
        }
    } else {
        trimmed
    };

    if let Ok(mut parsed) = serde_json::from_str::<DraftPrResult>(candidate) {
        if parsed.title.trim().is_empty() {
            parsed.title = format!("feat: {branch}");
        }
        return parsed;
    }

    DraftPrResult {
        title: format!("feat: {branch}"),
        body: trimmed.to_string(),
    }
}

#[tauri::command]
async fn get_environment_status() -> AppResult<EnvironmentStatus> {
    let (git_installed, gh_status, claude_installed) = tokio::join!(
        command_exists("git"),
        github::check_gh_status(),
        command_exists("claude")
    );

    let cfg = load_config().unwrap_or_default();
    let allowed_proxy_host = cfg
        .base_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|u| validate_proxy_url(u).ok())
        .and_then(|u| u.host_str().map(ToString::to_string));

    Ok(EnvironmentStatus {
        git_installed,
        gh_status,
        claude_installed,
        allowed_proxy_host,
        zero_telemetry: true,
    })
}

#[tauri::command]
fn get_config() -> AppResult<AppConfig> {
    load_config()
}

#[tauri::command]
fn update_config(config: AppConfig) -> AppResult<AppConfig> {
    save_config(&config)?;
    load_config()
}

#[tauri::command]
async fn inspect_repo(path: String) -> AppResult<git::RepoInfo> {
    let info = git::inspect_repo(&path).await?;
    add_recent_repo(&info.path)?;
    Ok(info)
}

#[tauri::command]
async fn list_worktrees(repo_path: String) -> AppResult<Vec<git::WorktreeInfo>> {
    git::list_worktrees(&repo_path).await
}

#[tauri::command]
async fn create_worktree(
    repo_path: String,
    branch: String,
    base_ref: Option<String>,
) -> AppResult<git::WorktreeInfo> {
    git::create_worktree(&repo_path, &branch, base_ref.as_deref()).await
}

#[tauri::command]
async fn remove_worktree(repo_path: String, worktree_path: String, force: bool) -> AppResult<()> {
    git::remove_worktree(&repo_path, &worktree_path, force).await
}

#[tauri::command]
async fn get_local_diff(repo_path: String) -> AppResult<git::LocalDiffSummary> {
    git::get_local_diff(&repo_path).await
}

#[tauri::command]
async fn commit_and_push(
    repo_path: String,
    message: String,
    stage_all: bool,
    push: bool,
) -> AppResult<String> {
    git::commit_and_push(&repo_path, &message, stage_all, push).await
}

#[tauri::command]
async fn list_prs(repo_path: String, state: String) -> AppResult<Vec<PrSummary>> {
    github::list_prs(&repo_path, &state).await
}

#[tauri::command]
async fn get_pr_detail(repo_path: String, number: u64) -> AppResult<PrDetail> {
    github::get_pr_detail(&repo_path, number).await
}

#[tauri::command]
async fn get_pr_failed_logs(repo_path: String, number: u64) -> AppResult<String> {
    github::get_pr_failed_logs(&repo_path, number).await
}

#[tauri::command]
async fn checkout_pr_worktree(repo_path: String, number: u64) -> AppResult<git::WorktreeInfo> {
    github::checkout_pr_worktree(&repo_path, number).await
}

#[tauri::command]
async fn create_pr(
    repo_path: String,
    title: String,
    body: String,
    base: Option<String>,
    draft: bool,
) -> AppResult<String> {
    github::create_pr(&repo_path, &title, &body, base.as_deref(), draft).await
}

#[tauri::command]
async fn merge_pr(repo_path: String, number: u64, method: String) -> AppResult<String> {
    github::merge_pr(&repo_path, number, &method).await
}

#[tauri::command]
async fn submit_pr_review(
    repo_path: String,
    number: u64,
    event: String,
    body: String,
) -> AppResult<String> {
    github::submit_pr_review(&repo_path, number, &event, &body).await
}

#[tauri::command]
async fn list_models() -> AppResult<Vec<String>> {
    let cfg = load_config()?;
    proxy_list_models(&cfg).await
}

#[tauri::command]
async fn discover_local_ports() -> AppResult<Vec<LocalPortInfo>> {
    ports::discover_local_ports().await
}

#[tauri::command]
fn validate_preview_url(raw_url: String) -> AppResult<String> {
    validate_localhost_preview_url(&raw_url)
}

#[tauri::command]
async fn get_preview_proxy_url(
    state: State<'_, PreviewProxyState>,
    target_url: String,
) -> AppResult<PreviewProxyTarget> {
    state.get_proxy_url(&target_url).await
}

#[tauri::command]
async fn submit_browser_bridge_result(
    browser_bridge: State<'_, BrowserBridgeState>,
    request_id: String,
    result: Option<serde_json::Value>,
    error: Option<String>,
) -> AppResult<()> {
    browser_bridge
        .resolve_request(&request_id, result, error)
        .await;
    Ok(())
}

#[tauri::command]
async fn explain_pr(
    app: AppHandle,
    state: State<'_, AppState>,
    repo_path: String,
    number: u64,
    run_id: String,
) -> AppResult<AgentRunResult> {
    let cfg = load_config()?;
    let detail = github::get_pr_detail(&repo_path, number).await?;
    let prompt = build_explain_pr_prompt(&detail);
    run_oneshot_prompt(
        &app,
        &cfg,
        &state.cancels,
        &run_id,
        Path::new(&repo_path),
        &prompt,
    )
    .await
}

#[tauri::command]
async fn generate_pr_review_guide(
    app: AppHandle,
    state: State<'_, AppState>,
    repo_path: String,
    number: u64,
    run_id: String,
) -> AppResult<Vec<ReviewGuideStep>> {
    let cfg = load_config()?;
    let detail = github::get_pr_detail(&repo_path, number).await?;
    let prompt = build_review_guide_prompt(&detail);
    let result = run_oneshot_prompt(
        &app,
        &cfg,
        &state.cancels,
        &run_id,
        Path::new(&repo_path),
        &prompt,
    )
    .await?;
    Ok(parse_review_guide_steps(&result.text))
}

#[tauri::command]
async fn draft_pr_content(
    app: AppHandle,
    state: State<'_, AppState>,
    repo_path: String,
    base_ref: String,
    run_id: String,
) -> AppResult<DraftPrResult> {
    let cfg = load_config()?;
    let repo = git::inspect_repo(&repo_path).await?;
    let diff = git::get_branch_diff(&repo_path, &base_ref).await?;
    let prompt = build_draft_pr_prompt(&repo.branch, &base_ref, &diff);
    let result = run_oneshot_prompt(
        &app,
        &cfg,
        &state.cancels,
        &run_id,
        Path::new(&repo_path),
        &prompt,
    )
    .await?;
    Ok(parse_draft_pr_result(&result.text, &repo.branch))
}

#[tauri::command]
async fn build_address_pr_comments_prompt(repo_path: String, number: u64) -> AppResult<String> {
    let detail = github::get_pr_detail(&repo_path, number).await?;
    Ok(build_address_comments_prompt(&detail))
}

#[tauri::command]
async fn build_fix_pr_ci_prompt(repo_path: String, number: u64) -> AppResult<String> {
    let detail = github::get_pr_detail(&repo_path, number).await?;
    let failed_logs = github::get_pr_failed_logs(&repo_path, number).await?;
    Ok(build_fix_ci_prompt(&detail, &failed_logs))
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn run_agent_turn(
    app: AppHandle,
    state: State<'_, AppState>,
    approvals: State<'_, ApprovalRegistry>,
    browser_bridge: State<'_, BrowserBridgeState>,
    run_id: String,
    repo_path: String,
    prompt: String,
    history: Vec<ChatMessagePayload>,
    resume_session_id: Option<String>,
    enable_browser_tools: Option<bool>,
    browser_check_mode: Option<BrowserCheckMode>,
    active_preview_url: Option<String>,
) -> AppResult<AgentRunResult> {
    let cfg = load_config()?;
    let effective_mode = match browser_check_mode {
        Some(mode) => mode,
        None if enable_browser_tools == Some(false) => BrowserCheckMode::Off,
        None => cfg.browser_check_mode,
    };

    match cfg.backend {
        AgentBackend::DirectProxy => {
            agent_loop::run_direct_agent_loop(
                &app,
                &cfg,
                &state.cancels,
                &approvals,
                &browser_bridge,
                &run_id,
                Path::new(&repo_path),
                &prompt,
                history,
                effective_mode,
                active_preview_url.as_deref(),
            )
            .await
        }
        AgentBackend::ClaudeCli => {
            let (mcp_config_json, allowed_tools, append_system_prompt): (
                Option<String>,
                &[&str],
                Option<String>,
            ) = if effective_mode != BrowserCheckMode::Off {
                let discovered_ports = ports::discover_local_ports().await.unwrap_or_default();
                let valid_preview_url = active_preview_url
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .and_then(|u| validate_localhost_preview_url(u).ok());
                let sys_prompt = build_browser_system_prompt(
                    effective_mode,
                    valid_preview_url.as_deref(),
                    &discovered_ports,
                );
                let mcp_cfg = browser_bridge.ensure_started(app.clone()).await?;
                (Some(mcp_cfg), BROWSER_MCP_ALLOWED_TOOLS, sys_prompt)
            } else {
                (None, &[], None)
            };

            run_claude_cli_stream(
                &app,
                &cfg,
                &state.cancels,
                &run_id,
                Path::new(&repo_path),
                &prompt,
                resume_session_id.as_deref(),
                mcp_config_json.as_deref(),
                allowed_tools,
                append_system_prompt.as_deref(),
            )
            .await
        }
    }
}

#[tauri::command]
async fn cancel_agent_run(state: State<'_, AppState>, run_id: String) -> AppResult<bool> {
    Ok(state.cancels.cancel(&run_id).await)
}

#[tauri::command]
fn get_usage_summary() -> AppResult<UsageSummary> {
    let cfg = load_config()?;
    cost::get_usage_summary(&cfg)
}

#[tauri::command]
async fn resolve_agent_approval(
    approvals: State<'_, ApprovalRegistry>,
    approval_id: String,
    decision: String,
) -> AppResult<bool> {
    let parsed = match decision.trim() {
        "allow" => ApprovalDecision::AllowOnce,
        "allow_session" => ApprovalDecision::AllowSession,
        _ => ApprovalDecision::Deny,
    };
    Ok(approvals.resolve_approval(&approval_id, parsed).await)
}

#[tauri::command]
fn list_threads(repo_path: String) -> AppResult<Vec<SavedThread>> {
    let dir = threads_dir()?;
    if !dir.exists() {
        return Ok(Vec::new());
    }

    let filter_repo = repo_path.trim();
    let mut threads = Vec::new();
    for entry in fs::read_dir(&dir)? {
        let entry = entry?;
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        if let Ok(raw) = fs::read_to_string(&path) {
            if let Ok(thread) = serde_json::from_str::<SavedThread>(&raw) {
                if filter_repo.is_empty() || thread.repo_path == filter_repo {
                    threads.push(thread);
                }
            }
        }
    }

    threads.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    Ok(threads)
}

#[tauri::command]
fn save_thread(thread: SavedThread) -> AppResult<()> {
    let dir = threads_dir()?;
    fs::create_dir_all(&dir)?;
    let path = thread_file_path(&thread.id)?;
    let serialized = serde_json::to_string_pretty(&thread)?;
    fs::write(path, format!("{serialized}\n"))?;
    Ok(())
}

#[tauri::command]
fn delete_thread(thread_id: String) -> AppResult<()> {
    let path = thread_file_path(&thread_id)?;
    if path.exists() {
        fs::remove_file(path)?;
    }
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(AppState {
            cancels: CancelRegistry::new(),
        })
        .manage(ApprovalRegistry::new())
        .manage(PreviewProxyState::default())
        .manage(BrowserBridgeState::default())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            get_environment_status,
            get_config,
            update_config,
            inspect_repo,
            list_worktrees,
            create_worktree,
            remove_worktree,
            get_local_diff,
            commit_and_push,
            list_prs,
            get_pr_detail,
            get_pr_failed_logs,
            checkout_pr_worktree,
            create_pr,
            merge_pr,
            submit_pr_review,
            list_models,
            discover_local_ports,
            validate_preview_url,
            get_preview_proxy_url,
            submit_browser_bridge_result,
            explain_pr,
            generate_pr_review_guide,
            draft_pr_content,
            build_address_pr_comments_prompt,
            build_fix_pr_ci_prompt,
            run_agent_turn,
            cancel_agent_run,
            get_usage_summary,
            resolve_agent_approval,
            list_threads,
            save_thread,
            delete_thread,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Code Deck");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_fenced_draft_pr_json_with_fallback() {
        let fenced = "```json\n{\"title\":\"feat: add proxy guard\",\"body\":\"## Summary\\nAdds NetGuard\"}\n```";
        let parsed = parse_draft_pr_result(fenced, "feat/proxy");
        assert_eq!(parsed.title, "feat: add proxy guard");
        assert!(parsed.body.contains("Adds NetGuard"));

        let plain = "Just a markdown summary";
        let fallback = parse_draft_pr_result(plain, "fix/ci");
        assert_eq!(fallback.title, "feat: fix/ci");
        assert_eq!(fallback.body, "Just a markdown summary");
    }
}
