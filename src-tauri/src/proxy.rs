use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;
use std::process::Stdio;
use std::sync::Arc;
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::{oneshot, Mutex};
use url::Url;

use crate::cmd::augmented_path;
use crate::config::{validate_proxy_url, AgentBackend, AppConfig};
use crate::cost::{self, TokenUsage};
use crate::error::{AppError, AppResult};

const ANTHROPIC_VERSION: &str = "2023-06-01";
const DEFAULT_MAX_TOKENS: u32 = 8192;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessagePayload {
    pub role: String,
    pub content: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentStreamEvent {
    pub run_id: String,
    pub kind: String,
    pub text: String,
    pub session_id: Option<String>,
    pub done: bool,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRunResult {
    pub run_id: String,
    pub text: String,
    pub session_id: Option<String>,
    pub backend: String,
}

#[derive(Clone, Default)]
pub struct CancelRegistry {
    inner: Arc<Mutex<HashMap<String, oneshot::Sender<()>>>>,
}

impl CancelRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub async fn register(&self, run_id: &str) -> oneshot::Receiver<()> {
        let (tx, rx) = oneshot::channel();
        let mut guard = self.inner.lock().await;
        guard.insert(run_id.to_string(), tx);
        rx
    }

    pub async fn cancel(&self, run_id: &str) -> bool {
        let tx = {
            let mut guard = self.inner.lock().await;
            guard.remove(run_id)
        };
        if let Some(sender) = tx {
            let _ = sender.send(());
            true
        } else {
            false
        }
    }

    pub async fn remove(&self, run_id: &str) {
        let mut guard = self.inner.lock().await;
        guard.remove(run_id);
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ClaudeStreamUpdate {
    pub session_id: Option<String>,
    pub is_assistant_summary: bool,
    pub delta_text: Option<String>,
    pub assistant_text: Option<String>,
    pub tool_uses: Vec<String>,
    pub result_text: Option<String>,
    pub error_text: Option<String>,
}

/// Builds an HTTP client with redirects disabled so NetGuard host checks cannot be bypassed.
pub(crate) fn build_proxy_http_client() -> AppResult<reqwest::Client> {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(AppError::Http)
}

/// Validates `base_url`, appends `suffix` without duplicating `/v1`, and re-verifies the host.
pub(crate) fn build_endpoint_url(base_url: &str, suffix: &str) -> AppResult<Url> {
    let base = validate_proxy_url(base_url)?;
    let allowed_host = base
        .host_str()
        .ok_or_else(|| AppError::BlockedUrl("Proxy URL missing host".to_string()))?
        .to_ascii_lowercase();

    let trimmed_suffix = suffix.trim();
    if trimmed_suffix.contains("://") || trimmed_suffix.starts_with("//") {
        return Err(AppError::BlockedUrl(format!(
            "Endpoint suffix `{trimmed_suffix}` cannot specify a host or scheme"
        )));
    }

    let clean_suffix = if trimmed_suffix.starts_with('/') {
        trimmed_suffix.to_string()
    } else {
        format!("/{trimmed_suffix}")
    };

    let base_path = base.path().trim_end_matches('/');
    let effective_suffix = if base_path.ends_with("/v1") && clean_suffix.starts_with("/v1/") {
        clean_suffix.strip_prefix("/v1").unwrap_or(&clean_suffix)
    } else if base_path.ends_with("/v1") && clean_suffix == "/v1" {
        ""
    } else {
        &clean_suffix
    };

    let mut target = base.clone();
    target.set_path(&format!("{base_path}{effective_suffix}"));
    target.set_query(None);
    target.set_fragment(None);

    let verified = validate_proxy_url(target.as_str())?;
    let target_host = verified
        .host_str()
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    if target_host != allowed_host || verified.port() != base.port() {
        return Err(AppError::BlockedUrl(format!(
            "Endpoint host `{target_host}` does not match allowed proxy host `{allowed_host}`"
        )));
    }

    Ok(verified)
}

pub(crate) fn resolve_model_alias(model: &str) -> &str {
    match model.trim() {
        "" | "sonnet" => "claude-sonnet-4-5-20250929",
        "opus" => "claude-opus-4-1-20250805",
        "haiku" => "claude-3-5-haiku-20241022",
        other => other,
    }
}

async fn run_shell_command(cmd_str: &str, label: &str) -> AppResult<String> {
    let output = Command::new("/bin/sh")
        .args(["-lc", cmd_str])
        .env("PATH", augmented_path())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .await?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        let detail = if !stderr.is_empty() { stderr } else { stdout };
        return Err(AppError::CommandFailed {
            cmd: label.to_string(),
            stderr: detail,
        });
    }

    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

pub async fn resolve_api_key(cfg: &AppConfig) -> AppResult<String> {
    if let Some(cmd) = cfg
        .api_key_command
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let stdout = run_shell_command(cmd, "apiKeyCommand").await?;
        let trimmed = stdout.trim();
        if trimmed.is_empty() || trimmed == "null" {
            return Err(AppError::Message(
                "apiKeyCommand returned an empty or null API key".to_string(),
            ));
        }
        return Ok(trimmed.to_string());
    }

    let env_key = std::env::var("ANTHROPIC_API_KEY").unwrap_or_default();
    let trimmed = env_key.trim();
    if trimmed.is_empty() || trimmed == "null" {
        return Err(AppError::Message(
            "No API key configured (set apiKeyCommand or ANTHROPIC_API_KEY)".to_string(),
        ));
    }
    Ok(trimmed.to_string())
}

pub(crate) async fn send_with_auth_retry<F>(
    client: &reqwest::Client,
    cfg: &AppConfig,
    build_req: F,
) -> AppResult<reqwest::Response>
where
    F: Fn(&reqwest::Client) -> reqwest::RequestBuilder,
{
    let key = resolve_api_key(cfg).await?;
    let resp = build_req(client)
        .header("Authorization", format!("Bearer {key}"))
        .header("x-api-key", &key)
        .header("anthropic-version", ANTHROPIC_VERSION)
        .header("content-type", "application/json")
        .send()
        .await?;

    if resp.status() == reqwest::StatusCode::UNAUTHORIZED {
        if let Some(refresh_cmd) = cfg
            .token_refresh_command
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            run_shell_command(refresh_cmd, "tokenRefreshCommand").await?;
            let refreshed_key = resolve_api_key(cfg).await?;
            return build_req(client)
                .header("Authorization", format!("Bearer {refreshed_key}"))
                .header("x-api-key", &refreshed_key)
                .header("anthropic-version", ANTHROPIC_VERSION)
                .header("content-type", "application/json")
                .send()
                .await
                .map_err(AppError::Http);
        }
    }

    Ok(resp)
}

fn default_model_aliases() -> Vec<String> {
    vec![
        "opus".to_string(),
        "sonnet".to_string(),
        "haiku".to_string(),
    ]
}

fn extract_model_ids(val: &serde_json::Value) -> Vec<String> {
    let entries = val
        .get("data")
        .and_then(|d| d.as_array())
        .or_else(|| val.get("models").and_then(|m| m.as_array()))
        .or_else(|| val.as_array());

    let Some(items) = entries else {
        return Vec::new();
    };

    items
        .iter()
        .filter_map(|item| {
            if let Some(s) = item.as_str() {
                return Some(s.to_string());
            }
            item.get("id")
                .or_else(|| item.get("name"))
                .and_then(|v| v.as_str())
                .map(ToString::to_string)
        })
        .collect()
}

pub async fn list_models(cfg: &AppConfig) -> AppResult<Vec<String>> {
    let Some(base_url) = cfg
        .base_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Ok(default_model_aliases());
    };

    let url = build_endpoint_url(base_url, "/v1/models")?;
    let client = build_proxy_http_client()?;
    let resp = send_with_auth_retry(&client, cfg, |c| c.get(url.clone())).await?;

    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(AppError::Message(format!(
            "Failed to list models (HTTP {status}): {}",
            body.trim()
        )));
    }

    let payload: serde_json::Value = resp.json().await?;
    let ids = extract_model_ids(&payload);
    if ids.is_empty() {
        Ok(default_model_aliases())
    } else {
        Ok(ids)
    }
}

pub(crate) fn emit_stream_event(
    app: &AppHandle,
    run_id: &str,
    kind: &str,
    text: impl Into<String>,
    session_id: Option<&str>,
    done: bool,
    error: Option<String>,
) {
    let event = AgentStreamEvent {
        run_id: run_id.to_string(),
        kind: kind.to_string(),
        text: text.into(),
        session_id: session_id.map(ToString::to_string),
        done,
        error,
    };
    let _ = app.emit("agent-stream", &event);
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AgentUsageEvent {
    pub model: String,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_write_tokens: u64,
    pub cache_read_tokens: u64,
    pub turn_cost_usd: f64,
    pub session_cost_usd: f64,
    pub today_cost_usd: f64,
    pub daily_budget_usd: Option<f64>,
    pub budget_exceeded: bool,
}

pub(crate) fn record_and_emit_usage(
    app: &AppHandle,
    cfg: &AppConfig,
    run_id: &str,
    model: &str,
    usage: &TokenUsage,
    session_cost_usd: &mut f64,
) -> f64 {
    let turn_cost_usd = match cost::record_usage(cfg, model, usage) {
        Ok(record) => record.cost_usd,
        Err(_) => cost::calculate_cost_usd(model, usage, cfg.price_multiplier),
    };
    *session_cost_usd += turn_cost_usd;

    let summary = cost::get_usage_summary(cfg).ok();
    let today_cost_usd = summary
        .as_ref()
        .map(|s| s.today_usd)
        .unwrap_or(turn_cost_usd);
    let daily_budget_usd = cfg.daily_budget_usd;
    let budget_exceeded = summary
        .as_ref()
        .map(|s| s.budget_exceeded)
        .unwrap_or_else(|| daily_budget_usd.is_some_and(|limit| today_cost_usd >= limit));

    let payload = AgentUsageEvent {
        model: model.to_string(),
        input_tokens: usage.input_tokens,
        output_tokens: usage.output_tokens,
        cache_write_tokens: usage.cache_write_tokens,
        cache_read_tokens: usage.cache_read_tokens,
        turn_cost_usd,
        session_cost_usd: *session_cost_usd,
        today_cost_usd,
        daily_budget_usd,
        budget_exceeded,
    };

    if let Ok(json_text) = serde_json::to_string(&payload) {
        emit_stream_event(app, run_id, "usage", json_text, None, false, None);
    }

    turn_cost_usd
}

pub(crate) fn parse_sse_data_json(line: &str) -> Option<serde_json::Value> {
    let trimmed = line.trim();
    let payload = trimmed.strip_prefix("data:")?.trim();
    if payload.is_empty() || payload == "[DONE]" {
        return None;
    }
    serde_json::from_str(payload).ok()
}

pub(crate) fn update_usage_from_sse_json(val: &serde_json::Value, usage: &mut TokenUsage) {
    match val.get("type").and_then(|t| t.as_str()).unwrap_or("") {
        "message_start" => {
            if let Some(u) = val.get("message").and_then(|m| m.get("usage")) {
                if let Some(v) = u.get("input_tokens").and_then(|n| n.as_u64()) {
                    usage.input_tokens = v;
                }
                if let Some(v) = u
                    .get("cache_creation_input_tokens")
                    .and_then(|n| n.as_u64())
                {
                    usage.cache_write_tokens = v;
                }
                if let Some(v) = u.get("cache_read_input_tokens").and_then(|n| n.as_u64()) {
                    usage.cache_read_tokens = v;
                }
                if let Some(v) = u.get("output_tokens").and_then(|n| n.as_u64()) {
                    usage.output_tokens = v;
                }
            }
        }
        "message_delta" => {
            if let Some(u) = val.get("usage") {
                if let Some(v) = u.get("output_tokens").and_then(|n| n.as_u64()) {
                    usage.output_tokens = v;
                }
                if usage.input_tokens == 0 {
                    if let Some(v) = u.get("input_tokens").and_then(|n| n.as_u64()) {
                        usage.input_tokens = v;
                    }
                }
                if usage.cache_write_tokens == 0 {
                    if let Some(v) = u
                        .get("cache_creation_input_tokens")
                        .and_then(|n| n.as_u64())
                    {
                        usage.cache_write_tokens = v;
                    }
                }
                if usage.cache_read_tokens == 0 {
                    if let Some(v) = u.get("cache_read_input_tokens").and_then(|n| n.as_u64()) {
                        usage.cache_read_tokens = v;
                    }
                }
            }
        }
        _ => {}
    }
}

pub(crate) fn extract_sse_error_message(val: &serde_json::Value) -> Option<String> {
    if val.get("type").and_then(|t| t.as_str()) == Some("error") {
        return val
            .get("error")
            .and_then(|e| e.get("message"))
            .and_then(|m| m.as_str())
            .or_else(|| val.get("message").and_then(|m| m.as_str()))
            .map(ToString::to_string);
    }
    None
}

#[allow(dead_code)]
pub fn parse_anthropic_sse_delta(line: &str) -> Option<String> {
    let val = parse_sse_data_json(line)?;
    if val.get("type").and_then(|t| t.as_str()) == Some("content_block_delta") {
        return val
            .get("delta")
            .and_then(|d| d.get("text"))
            .and_then(|t| t.as_str())
            .map(ToString::to_string);
    }

    None
}

pub fn parse_claude_stream_line(line: &str) -> Option<ClaudeStreamUpdate> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return None;
    }

    let val: serde_json::Value = serde_json::from_str(trimmed).ok()?;
    let mut update = ClaudeStreamUpdate {
        session_id: val
            .get("session_id")
            .and_then(|s| s.as_str())
            .map(ToString::to_string),
        ..Default::default()
    };

    match val.get("type").and_then(|t| t.as_str()).unwrap_or("") {
        "stream_event" => {
            if let Some(event) = val.get("event") {
                match event.get("type").and_then(|t| t.as_str()).unwrap_or("") {
                    "content_block_delta" => {
                        update.delta_text = event
                            .get("delta")
                            .and_then(|d| d.get("text"))
                            .and_then(|t| t.as_str())
                            .map(ToString::to_string);
                    }
                    "content_block_start" => {
                        if let Some(cb) = event.get("content_block") {
                            if cb.get("type").and_then(|t| t.as_str()) == Some("tool_use") {
                                let name = cb
                                    .get("name")
                                    .and_then(|n| n.as_str())
                                    .unwrap_or("tool")
                                    .to_string();
                                update.tool_uses.push(name);
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
        "assistant" => {
            update.is_assistant_summary = true;
            if let Some(blocks) = val
                .get("message")
                .and_then(|m| m.get("content"))
                .and_then(|c| c.as_array())
            {
                let mut combined = String::new();
                for block in blocks {
                    match block.get("type").and_then(|t| t.as_str()).unwrap_or("") {
                        "text" => {
                            if let Some(text) = block.get("text").and_then(|t| t.as_str()) {
                                combined.push_str(text);
                            }
                        }
                        "tool_use" => {
                            let name = block
                                .get("name")
                                .and_then(|n| n.as_str())
                                .unwrap_or("tool")
                                .to_string();
                            update.tool_uses.push(name);
                        }
                        _ => {}
                    }
                }
                if !combined.is_empty() {
                    update.assistant_text = Some(combined);
                }
            }
        }
        "result" => {
            let is_error = val
                .get("is_error")
                .and_then(|b| b.as_bool())
                .unwrap_or(false);
            let result_str = val
                .get("result")
                .and_then(|r| r.as_str())
                .map(ToString::to_string);
            if is_error {
                update.error_text = result_str;
            } else {
                update.result_text = result_str;
            }
        }
        "error" => {
            update.error_text = val
                .get("error")
                .and_then(|e| e.get("message"))
                .and_then(|m| m.as_str())
                .or_else(|| val.get("message").and_then(|m| m.as_str()))
                .map(ToString::to_string);
        }
        _ => {}
    }

    Some(update)
}

pub async fn run_direct_proxy_stream(
    app: &AppHandle,
    cfg: &AppConfig,
    cancel_reg: &CancelRegistry,
    run_id: &str,
    messages: Vec<ChatMessagePayload>,
    system_prompt: Option<String>,
) -> AppResult<AgentRunResult> {
    cost::check_budget(cfg)?;

    let base_url = cfg
        .base_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            AppError::Message(
                "DirectProxy backend requires a configured proxy base URL".to_string(),
            )
        })?;

    let url = build_endpoint_url(base_url, "/v1/messages")?;
    let client = build_proxy_http_client()?;
    let model = resolve_model_alias(&cfg.model).to_string();

    let mut body = serde_json::json!({
        "model": model,
        "max_tokens": DEFAULT_MAX_TOKENS,
        "stream": true,
        "messages": messages,
    });
    if let Some(sys) = system_prompt.as_deref().filter(|s| !s.trim().is_empty()) {
        body["system"] = serde_json::json!([{
            "type": "text",
            "text": sys,
            "cache_control": { "type": "ephemeral" }
        }]);
    }

    let mut cancel_rx = cancel_reg.register(run_id).await;

    let resp = tokio::select! {
        _ = &mut cancel_rx => {
            cancel_reg.remove(run_id).await;
            emit_stream_event(app, run_id, "cancelled", "", None, true, Some("Cancelled".to_string()));
            return Err(AppError::Message("Run cancelled".to_string()));
        }
        res = send_with_auth_retry(&client, cfg, |c| c.post(url.clone()).json(&body)) => {
            match res {
                Ok(r) => r,
                Err(err) => {
                    cancel_reg.remove(run_id).await;
                    emit_stream_event(app, run_id, "error", "", None, true, Some(err.to_string()));
                    return Err(err);
                }
            }
        }
    };

    if !resp.status().is_success() {
        cancel_reg.remove(run_id).await;
        let status = resp.status();
        let err_body = resp.text().await.unwrap_or_default();
        let msg = format!("Proxy returned HTTP {status}: {}", err_body.trim());
        emit_stream_event(app, run_id, "error", "", None, true, Some(msg.clone()));
        return Err(AppError::Message(msg));
    }

    let mut stream = resp.bytes_stream();
    let mut byte_buf: Vec<u8> = Vec::new();
    let mut full_text = String::new();
    let mut usage = TokenUsage::default();

    loop {
        tokio::select! {
            _ = &mut cancel_rx => {
                cancel_reg.remove(run_id).await;
                emit_stream_event(app, run_id, "cancelled", "", None, true, Some("Cancelled".to_string()));
                return Err(AppError::Message("Run cancelled".to_string()));
            }
            next = stream.next() => {
                match next {
                    Some(Ok(chunk)) => {
                        byte_buf.extend_from_slice(&chunk);
                        while let Some(pos) = byte_buf.iter().position(|&b| b == b'\n') {
                            let line_bytes: Vec<u8> = byte_buf.drain(..=pos).collect();
                            let line = String::from_utf8_lossy(&line_bytes);
                            let line = line.trim_end_matches(['\r', '\n']);

                            let Some(val) = parse_sse_data_json(line) else {
                                continue;
                            };

                            if let Some(err_msg) = extract_sse_error_message(&val) {
                                cancel_reg.remove(run_id).await;
                                emit_stream_event(app, run_id, "error", "", None, true, Some(err_msg.clone()));
                                return Err(AppError::Message(err_msg));
                            }

                            update_usage_from_sse_json(&val, &mut usage);

                            if val.get("type").and_then(|t| t.as_str()) == Some("content_block_delta") {
                                if let Some(delta) = val
                                    .get("delta")
                                    .and_then(|d| d.get("text"))
                                    .and_then(|t| t.as_str())
                                {
                                    full_text.push_str(delta);
                                    emit_stream_event(app, run_id, "delta", delta, None, false, None);
                                }
                            }
                        }
                    }
                    Some(Err(err)) => {
                        cancel_reg.remove(run_id).await;
                        let msg = err.to_string();
                        emit_stream_event(app, run_id, "error", "", None, true, Some(msg.clone()));
                        return Err(AppError::Http(err));
                    }
                    None => break,
                }
            }
        }
    }

    if !byte_buf.is_empty() {
        let trailing = String::from_utf8_lossy(&byte_buf);
        if let Some(val) = parse_sse_data_json(trailing.trim()) {
            if let Some(err_msg) = extract_sse_error_message(&val) {
                cancel_reg.remove(run_id).await;
                emit_stream_event(app, run_id, "error", "", None, true, Some(err_msg.clone()));
                return Err(AppError::Message(err_msg));
            }
            update_usage_from_sse_json(&val, &mut usage);
            if val.get("type").and_then(|t| t.as_str()) == Some("content_block_delta") {
                if let Some(delta) = val
                    .get("delta")
                    .and_then(|d| d.get("text"))
                    .and_then(|t| t.as_str())
                {
                    full_text.push_str(delta);
                    emit_stream_event(app, run_id, "delta", delta, None, false, None);
                }
            }
        }
    }

    cancel_reg.remove(run_id).await;

    if usage.input_tokens > 0
        || usage.output_tokens > 0
        || usage.cache_write_tokens > 0
        || usage.cache_read_tokens > 0
    {
        let mut session_cost = 0.0;
        record_and_emit_usage(app, cfg, run_id, &model, &usage, &mut session_cost);
    }

    emit_stream_event(app, run_id, "done", "", None, true, None);

    Ok(AgentRunResult {
        run_id: run_id.to_string(),
        text: full_text,
        session_id: None,
        backend: "direct_proxy".to_string(),
    })
}

pub fn build_claude_cli_args(
    cfg: &AppConfig,
    prompt: &str,
    resume_session_id: Option<&str>,
    mcp_config_json: Option<&str>,
    allowed_tools: &[&str],
    append_system_prompt: Option<&str>,
) -> Vec<String> {
    let mut args: Vec<String> = vec![
        "-p".to_string(),
        prompt.to_string(),
        "--output-format".to_string(),
        "stream-json".to_string(),
        "--verbose".to_string(),
        "--include-partial-messages".to_string(),
    ];
    if !cfg.model.trim().is_empty() {
        args.push("--model".to_string());
        args.push(cfg.model.trim().to_string());
    }
    if let Some(sid) = resume_session_id.map(str::trim).filter(|s| !s.is_empty()) {
        args.push("--resume".to_string());
        args.push(sid.to_string());
    }
    if let Some(mcp_json) = mcp_config_json.map(str::trim).filter(|s| !s.is_empty()) {
        args.push("--mcp-config".to_string());
        args.push(mcp_json.to_string());
        if !allowed_tools.is_empty() {
            args.push("--allowedTools".to_string());
            for tool in allowed_tools {
                args.push((*tool).to_string());
            }
        }
    }
    if let Some(sys) = append_system_prompt
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        args.push("--append-system-prompt".to_string());
        args.push(sys.to_string());
    }
    args
}

#[allow(clippy::too_many_arguments)]
pub async fn run_claude_cli_stream(
    app: &AppHandle,
    cfg: &AppConfig,
    cancel_reg: &CancelRegistry,
    run_id: &str,
    cwd: &Path,
    prompt: &str,
    resume_session_id: Option<&str>,
    mcp_config_json: Option<&str>,
    allowed_tools: &[&str],
    append_system_prompt: Option<&str>,
) -> AppResult<AgentRunResult> {
    let args = build_claude_cli_args(
        cfg,
        prompt,
        resume_session_id,
        mcp_config_json,
        allowed_tools,
        append_system_prompt,
    );

    let mut cmd = Command::new("claude");
    cmd.args(&args)
        .current_dir(cwd)
        .env("PATH", augmented_path())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    // If no custom ANTHROPIC_BASE_URL is configured, avoid letting a stale
    // ANTHROPIC_API_KEY env var override the user's claude.ai OAuth login.
    let has_custom_base = std::env::var("ANTHROPIC_BASE_URL")
        .map(|v| !v.trim().is_empty())
        .unwrap_or(false);
    if !has_custom_base {
        cmd.env_remove("ANTHROPIC_API_KEY");
    }

    let mut child = cmd.spawn().map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            AppError::Message(
                "`claude` was not found on PATH. Please install Claude Code CLI or switch backend to DirectProxy."
                    .to_string(),
            )
        } else {
            AppError::Io(err)
        }
    })?;

    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| AppError::Message("Failed to capture claude stdout".to_string()))?;
    let stderr_handle = child.stderr.take().map(|stderr| {
        tokio::spawn(async move {
            let mut reader = BufReader::new(stderr).lines();
            let mut buf = String::new();
            while let Ok(Some(line)) = reader.next_line().await {
                if !buf.is_empty() {
                    buf.push('\n');
                }
                buf.push_str(&line);
            }
            buf
        })
    });

    let mut cancel_rx = cancel_reg.register(run_id).await;
    let mut lines = BufReader::new(stdout).lines();

    let mut session_id: Option<String> = resume_session_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let mut full_text = String::new();
    let mut saw_partial_in_turn = false;
    let mut saw_tool_in_turn = false;
    let mut result_error: Option<String> = None;

    loop {
        tokio::select! {
            _ = &mut cancel_rx => {
                let _ = child.kill().await;
                let _ = child.wait().await;
                cancel_reg.remove(run_id).await;
                emit_stream_event(
                    app,
                    run_id,
                    "cancelled",
                    "",
                    session_id.as_deref(),
                    true,
                    Some("Cancelled".to_string()),
                );
                return Err(AppError::Message("Run cancelled".to_string()));
            }
            line_res = lines.next_line() => {
                match line_res {
                    Ok(Some(line)) => {
                        let Some(update) = parse_claude_stream_line(&line) else {
                            continue;
                        };
                        if let Some(sid) = update.session_id {
                            session_id = Some(sid);
                        }

                        if let Some(delta) = update.delta_text {
                            saw_partial_in_turn = true;
                            full_text.push_str(&delta);
                            emit_stream_event(
                                app,
                                run_id,
                                "delta",
                                delta,
                                session_id.as_deref(),
                                false,
                                None,
                            );
                        }

                        if let Some(assistant_text) = update.assistant_text {
                            if !saw_partial_in_turn {
                                full_text.push_str(&assistant_text);
                                emit_stream_event(
                                    app,
                                    run_id,
                                    "delta",
                                    assistant_text,
                                    session_id.as_deref(),
                                    false,
                                    None,
                                );
                            }
                            saw_partial_in_turn = false;
                        }

                        if !update.tool_uses.is_empty() {
                            if !update.is_assistant_summary || !saw_tool_in_turn {
                                for tool in update.tool_uses {
                                    emit_stream_event(
                                        app,
                                        run_id,
                                        "tool",
                                        tool,
                                        session_id.as_deref(),
                                        false,
                                        None,
                                    );
                                }
                            }
                            if !update.is_assistant_summary {
                                saw_tool_in_turn = true;
                            }
                        }

                        if update.is_assistant_summary {
                            saw_tool_in_turn = false;
                        }

                        if let Some(res_text) = update.result_text {
                            if full_text.is_empty() && !res_text.trim().is_empty() {
                                full_text = res_text.clone();
                                emit_stream_event(
                                    app,
                                    run_id,
                                    "delta",
                                    res_text,
                                    session_id.as_deref(),
                                    false,
                                    None,
                                );
                            }
                        }

                        if let Some(err) = update.error_text {
                            result_error = Some(err);
                        }
                    }
                    Ok(None) => break,
                    Err(err) => {
                        let _ = child.kill().await;
                        cancel_reg.remove(run_id).await;
                        emit_stream_event(
                            app,
                            run_id,
                            "error",
                            "",
                            session_id.as_deref(),
                            true,
                            Some(err.to_string()),
                        );
                        return Err(AppError::Io(err));
                    }
                }
            }
        }
    }

    let status = child.wait().await?;
    let stderr_text = match stderr_handle {
        Some(h) => h.await.unwrap_or_default(),
        None => String::new(),
    };
    cancel_reg.remove(run_id).await;

    if !status.success() || result_error.is_some() {
        let detail = result_error
            .or_else(|| {
                let s = stderr_text.trim();
                if s.is_empty() {
                    None
                } else {
                    Some(s.to_string())
                }
            })
            .unwrap_or_else(|| format!("claude exited with status {status}"));
        emit_stream_event(
            app,
            run_id,
            "error",
            "",
            session_id.as_deref(),
            true,
            Some(detail.clone()),
        );
        return Err(AppError::CommandFailed {
            cmd: "claude".to_string(),
            stderr: detail,
        });
    }

    emit_stream_event(app, run_id, "done", "", session_id.as_deref(), true, None);

    Ok(AgentRunResult {
        run_id: run_id.to_string(),
        text: full_text,
        session_id,
        backend: "claude_cli".to_string(),
    })
}

pub async fn run_oneshot_prompt(
    app: &AppHandle,
    cfg: &AppConfig,
    cancel_reg: &CancelRegistry,
    run_id: &str,
    cwd: &Path,
    prompt: &str,
) -> AppResult<AgentRunResult> {
    match cfg.backend {
        AgentBackend::DirectProxy => {
            let messages = vec![ChatMessagePayload {
                role: "user".to_string(),
                content: prompt.to_string(),
            }];
            run_direct_proxy_stream(app, cfg, cancel_reg, run_id, messages, None).await
        }
        AgentBackend::ClaudeCli => {
            run_claude_cli_stream(
                app,
                cfg,
                cancel_reg,
                run_id,
                cwd,
                prompt,
                None,
                None,
                &[],
                None,
            )
            .await
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_endpoint_urls_without_duplicating_v1_and_rejects_disallowed_hosts() {
        assert_eq!(
            build_endpoint_url("https://proxy.corp/v1", "/v1/messages")
                .unwrap()
                .as_str(),
            "https://proxy.corp/v1/messages"
        );
        assert_eq!(
            build_endpoint_url("https://proxy.corp/", "/v1/messages")
                .unwrap()
                .as_str(),
            "https://proxy.corp/v1/messages"
        );
        assert_eq!(
            build_endpoint_url("http://localhost:8080", "/v1/models")
                .unwrap()
                .as_str(),
            "http://localhost:8080/v1/models"
        );
        assert_eq!(
            build_endpoint_url("https://proxy.corp/api/v1/", "/v1/models")
                .unwrap()
                .as_str(),
            "https://proxy.corp/api/v1/models"
        );

        // Plain HTTP remote host is blocked
        assert!(build_endpoint_url("http://proxy.corp/v1", "/v1/messages").is_err());
        // Suffix trying to redirect to another host is blocked
        assert!(
            build_endpoint_url("https://proxy.corp/v1", "https://evil.com/v1/messages").is_err()
        );
        assert!(build_endpoint_url("https://proxy.corp/v1", "//evil.com/v1/messages").is_err());
    }

    #[test]
    fn parses_anthropic_sse_deltas() {
        let line = r#"data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hello, world"}}"#;
        assert_eq!(
            parse_anthropic_sse_delta(line).as_deref(),
            Some("Hello, world")
        );
        assert_eq!(parse_anthropic_sse_delta("data: [DONE]"), None);
        assert_eq!(
            parse_anthropic_sse_delta(r#"data: {"type":"message_stop"}"#),
            None
        );
    }

    #[test]
    fn parses_claude_stream_json_lines() {
        let partial = r#"{"type":"stream_event","session_id":"sess-123","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"chunk"}}}"#;
        let parsed = parse_claude_stream_line(partial).unwrap();
        assert_eq!(parsed.session_id.as_deref(), Some("sess-123"));
        assert_eq!(parsed.delta_text.as_deref(), Some("chunk"));

        let tool_start = r#"{"type":"stream_event","session_id":"sess-123","event":{"type":"content_block_start","content_block":{"type":"tool_use","name":"Read"}}}"#;
        let parsed_tool = parse_claude_stream_line(tool_start).unwrap();
        assert_eq!(parsed_tool.tool_uses, vec!["Read".to_string()]);

        let assistant = r#"{"type":"assistant","session_id":"sess-123","message":{"content":[{"type":"text","text":"Final reply"}]}}"#;
        let parsed_assistant = parse_claude_stream_line(assistant).unwrap();
        assert_eq!(
            parsed_assistant.assistant_text.as_deref(),
            Some("Final reply")
        );
    }

    #[test]
    fn builds_claude_cli_args_with_optional_mcp_config() {
        let cfg = AppConfig::default();
        let without_mcp = build_claude_cli_args(&cfg, "hello", None, None, &[], None);
        assert!(!without_mcp.contains(&"--mcp-config".to_string()));
        assert!(!without_mcp.contains(&"--allowedTools".to_string()));
        assert!(!without_mcp.contains(&"--append-system-prompt".to_string()));

        let blank_sys = build_claude_cli_args(&cfg, "hello", None, None, &[], Some("   "));
        assert!(!blank_sys.contains(&"--append-system-prompt".to_string()));

        let with_mcp = build_claude_cli_args(
            &cfg,
            "verify page",
            Some("sess-1"),
            Some("{\"mcpServers\":{}}"),
            &["mcp__codedeck_browser__browser_snapshot"],
            Some("Verify UI at http://localhost:5173/"),
        );
        assert!(with_mcp.windows(2).any(|w| w == ["--resume", "sess-1"]));
        assert!(with_mcp
            .windows(2)
            .any(|w| w == ["--mcp-config", "{\"mcpServers\":{}}"]));
        assert!(with_mcp
            .windows(2)
            .any(|w| w == ["--allowedTools", "mcp__codedeck_browser__browser_snapshot"]));
        assert!(with_mcp.windows(2).any(|w| w
            == [
                "--append-system-prompt",
                "Verify UI at http://localhost:5173/"
            ]));
    }
}
