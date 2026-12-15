use futures_util::StreamExt;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use tauri::AppHandle;
use tokio::sync::oneshot;
use url::Url;

use crate::agent_tools::{
    core_anthropic_tool_schemas, preview_edit_detail, resolve_repo_path, tool_edit_file,
    tool_grep_files, tool_list_files, tool_read_file, tool_run_command, tool_write_file,
    AgentApprovalRequest, ApprovalDecision, ApprovalRegistry,
};
use crate::browser_mcp::{
    browser_anthropic_tool_schemas, build_browser_system_prompt, BrowserBridgeState,
};
use crate::config::{AppConfig, BrowserCheckMode};
use crate::cost::{self, TokenUsage};
use crate::error::{AppError, AppResult};
use crate::ports::discover_local_ports;
use crate::proxy::{
    build_endpoint_url, build_proxy_http_client, emit_stream_event, extract_sse_error_message,
    parse_sse_data_json, record_and_emit_usage, resolve_model_alias, send_with_auth_retry,
    update_usage_from_sse_json, AgentRunResult, CancelRegistry, ChatMessagePayload,
};

const DEFAULT_MAX_TOKENS: u32 = 8192;
const EXPLORE_MAX_TOKENS: u32 = 4096;
const COMPACT_MAX_TOKENS: u32 = 2048;
const MAX_AGENT_ITERATIONS: usize = 25;
const MAX_EXPLORE_TURNS: usize = 5;
const COMPACT_TRIGGER_MESSAGES: usize = 16;
const COMPACT_TRIGGER_CHARS: usize = 55_000;
const COMPACT_KEEP_RECENT: usize = 6;
const MAX_COMPACT_TRANSCRIPT_CHARS: usize = 80_000;
const MAX_PROJECT_INSTRUCTIONS_CHARS: usize = 4_000;

const PROJECT_INSTRUCTION_FILES: &[&str] = &["HARNESS.md", "CLAUDE.md", "AGENTS.md"];

#[derive(Debug, Clone, PartialEq)]
pub struct ToolUseCall {
    pub id: String,
    pub name: String,
    pub input: Value,
}

#[derive(Debug, Clone, Default)]
pub struct SseTurnResult {
    pub content_blocks: Vec<Value>,
    pub text: String,
    pub tool_uses: Vec<ToolUseCall>,
    pub usage: TokenUsage,
    #[allow(dead_code)]
    pub stop_reason: Option<String>,
}

#[derive(Debug)]
enum InFlightBlock {
    Text {
        text: String,
    },
    ToolUse {
        id: String,
        name: String,
        initial_input: Value,
        input_json: String,
    },
}

#[derive(Debug, Default)]
pub struct SseTurnParser {
    in_flight: BTreeMap<usize, InFlightBlock>,
    last_index: usize,
    content_blocks: Vec<Value>,
    text: String,
    tool_uses: Vec<ToolUseCall>,
    usage: TokenUsage,
    stop_reason: Option<String>,
}

impl SseTurnParser {
    pub fn new() -> Self {
        Self::default()
    }

    /// Feeds a single SSE line (e.g. `data: {...}`). Returns `Ok(Some(delta))` when a text delta
    /// was received so callers can stream UI updates incrementally.
    pub fn feed_line(&mut self, line: &str) -> AppResult<Option<String>> {
        let Some(val) = parse_sse_data_json(line) else {
            return Ok(None);
        };

        if let Some(err_msg) = extract_sse_error_message(&val) {
            return Err(AppError::Message(err_msg));
        }

        update_usage_from_sse_json(&val, &mut self.usage);

        let event_type = val.get("type").and_then(|t| t.as_str()).unwrap_or("");
        match event_type {
            "content_block_start" => {
                let index = val
                    .get("index")
                    .and_then(|v| v.as_u64())
                    .map(|n| n as usize)
                    .unwrap_or(self.in_flight.len());
                self.last_index = index;

                if let Some(cb) = val.get("content_block") {
                    match cb.get("type").and_then(|t| t.as_str()).unwrap_or("") {
                        "tool_use" => {
                            let id = cb
                                .get("id")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string();
                            let name = cb
                                .get("name")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string();
                            let initial_input =
                                cb.get("input").cloned().unwrap_or_else(|| json!({}));
                            self.in_flight.insert(
                                index,
                                InFlightBlock::ToolUse {
                                    id,
                                    name,
                                    initial_input,
                                    input_json: String::new(),
                                },
                            );
                        }
                        "text" => {
                            let initial = cb
                                .get("text")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string();
                            let emitted = if initial.is_empty() {
                                None
                            } else {
                                self.text.push_str(&initial);
                                Some(initial.clone())
                            };
                            self.in_flight
                                .insert(index, InFlightBlock::Text { text: initial });
                            return Ok(emitted);
                        }
                        _ => {}
                    }
                }
            }
            "content_block_delta" => {
                let index = val
                    .get("index")
                    .and_then(|v| v.as_u64())
                    .map(|n| n as usize)
                    .unwrap_or(self.last_index);
                if let Some(delta) = val.get("delta") {
                    let delta_type = delta.get("type").and_then(|t| t.as_str()).unwrap_or("");
                    if delta_type == "text_delta" || delta.get("text").is_some() {
                        if let Some(chunk) = delta.get("text").and_then(|t| t.as_str()) {
                            if !chunk.is_empty() {
                                self.text.push_str(chunk);
                                match self.in_flight.get_mut(&index) {
                                    Some(InFlightBlock::Text { text }) => text.push_str(chunk),
                                    _ => {
                                        self.in_flight.insert(
                                            index,
                                            InFlightBlock::Text {
                                                text: chunk.to_string(),
                                            },
                                        );
                                    }
                                }
                                return Ok(Some(chunk.to_string()));
                            }
                        }
                    } else if delta_type == "input_json_delta"
                        || delta.get("partial_json").is_some()
                    {
                        if let Some(partial) = delta.get("partial_json").and_then(|p| p.as_str()) {
                            if let Some(InFlightBlock::ToolUse { input_json, .. }) =
                                self.in_flight.get_mut(&index)
                            {
                                input_json.push_str(partial);
                            }
                        }
                    }
                }
            }
            "content_block_stop" => {
                let index = val
                    .get("index")
                    .and_then(|v| v.as_u64())
                    .map(|n| n as usize)
                    .unwrap_or(self.last_index);
                if let Some(block) = self.in_flight.remove(&index) {
                    self.finalize_block(block)?;
                }
            }
            "message_delta" => {
                if let Some(reason) = val
                    .get("delta")
                    .and_then(|d| d.get("stop_reason"))
                    .and_then(|r| r.as_str())
                {
                    self.stop_reason = Some(reason.to_string());
                }
            }
            _ => {}
        }

        Ok(None)
    }

    fn finalize_block(&mut self, block: InFlightBlock) -> AppResult<()> {
        match block {
            InFlightBlock::Text { text } => {
                if !text.is_empty() {
                    self.content_blocks.push(json!({
                        "type": "text",
                        "text": text,
                    }));
                }
            }
            InFlightBlock::ToolUse {
                id,
                name,
                initial_input,
                input_json,
            } => {
                let parsed_input = if input_json.trim().is_empty() {
                    if initial_input.is_object() {
                        initial_input
                    } else {
                        json!({})
                    }
                } else {
                    serde_json::from_str::<Value>(&input_json).map_err(|err| {
                        AppError::Message(format!("Invalid JSON input for tool `{name}`: {err}"))
                    })?
                };
                self.content_blocks.push(json!({
                    "type": "tool_use",
                    "id": id,
                    "name": name,
                    "input": parsed_input,
                }));
                self.tool_uses.push(ToolUseCall {
                    id,
                    name,
                    input: parsed_input,
                });
            }
        }
        Ok(())
    }

    pub fn finish(mut self) -> AppResult<SseTurnResult> {
        let remaining: Vec<InFlightBlock> =
            std::mem::take(&mut self.in_flight).into_values().collect();
        for block in remaining {
            self.finalize_block(block)?;
        }

        Ok(SseTurnResult {
            content_blocks: self.content_blocks,
            text: self.text,
            tool_uses: self.tool_uses,
            usage: self.usage,
            stop_reason: self.stop_reason,
        })
    }
}

/// Applies Anthropic ephemeral prompt cache breakpoints (system + last tool + latest user message)
/// while stripping stale breakpoints from earlier messages to stay within the 4-breakpoint cap.
pub fn apply_prompt_cache_breakpoints(
    system_text: &str,
    tools: &mut [Value],
    messages: &mut [Value],
) -> Value {
    for tool in tools.iter_mut() {
        if let Some(obj) = tool.as_object_mut() {
            obj.remove("cache_control");
        }
    }
    if let Some(last_tool) = tools.last_mut().and_then(|t| t.as_object_mut()) {
        last_tool.insert("cache_control".to_string(), json!({ "type": "ephemeral" }));
    }

    for msg in messages.iter_mut() {
        if let Some(blocks) = msg.get_mut("content").and_then(|c| c.as_array_mut()) {
            for block in blocks.iter_mut() {
                if let Some(obj) = block.as_object_mut() {
                    obj.remove("cache_control");
                }
            }
        }
    }

    if let Some(last_user) = messages
        .iter_mut()
        .rev()
        .find(|m| m.get("role").and_then(|r| r.as_str()) == Some("user"))
    {
        match last_user.get_mut("content") {
            Some(Value::String(text)) => {
                let text_owned = text.clone();
                last_user["content"] = json!([{
                    "type": "text",
                    "text": text_owned,
                    "cache_control": { "type": "ephemeral" }
                }]);
            }
            Some(Value::Array(blocks)) => {
                if let Some(last_block) = blocks.last_mut().and_then(|b| b.as_object_mut()) {
                    last_block.insert("cache_control".to_string(), json!({ "type": "ephemeral" }));
                }
            }
            _ => {}
        }
    }

    if system_text.trim().is_empty() {
        Value::Array(Vec::new())
    } else {
        json!([{
            "type": "text",
            "text": system_text,
            "cache_control": { "type": "ephemeral" }
        }])
    }
}

pub fn build_direct_agent_system_prompt(repo_root: &Path, browser_prompt: Option<&str>) -> String {
    let mut prompt = format!(
        "You are Code Deck's coding agent operating inside `{}`.\n\
        Follow these engineering practices:\n\
        - Inspect before editing: locate files first and understand surrounding code before modifying anything.\n\
        - Prefer `explore` for broad or multi-file codebase questions so exploration stays fast and low-cost.\n\
        - Use `read_file` with `start_line` and `end_line` for targeted reads rather than dumping large sections.\n\
        - Keep edits minimal and focused; use `edit_file` for surgical replacements and `write_file` only for new files or complete rewrites.\n\
        - Verify changes by running relevant checks or tests with `run_command` when appropriate.\n\
        - `edit_file`, `write_file`, and `run_command` may require user approval. If the user denies an action, respect the denial and adapt without repeating it unchanged.\n\
        - Only state file paths, symbol names, behaviors, and test outputs you directly observed.",
        repo_root.display()
    );

    for filename in PROJECT_INSTRUCTION_FILES {
        let candidate = repo_root.join(filename);
        if candidate.is_file() {
            if let Ok(raw) = fs::read_to_string(&candidate) {
                let trimmed = raw.trim();
                if !trimmed.is_empty() {
                    let snippet: String = trimmed
                        .chars()
                        .take(MAX_PROJECT_INSTRUCTIONS_CHARS)
                        .collect();
                    let truncated_note = if trimmed.chars().count() > MAX_PROJECT_INSTRUCTIONS_CHARS
                    {
                        "\n...[truncated]"
                    } else {
                        ""
                    };
                    prompt.push_str(&format!(
                        "\n\n## Project Instructions ({filename})\n{snippet}{truncated_note}"
                    ));
                    break;
                }
            }
        }
    }

    if let Some(bp) = browser_prompt.map(str::trim).filter(|s| !s.is_empty()) {
        prompt.push_str("\n\n");
        prompt.push_str(bp);
    }

    prompt
}

enum RunFailure {
    Cancelled,
    Error(AppError),
}

impl From<AppError> for RunFailure {
    fn from(err: AppError) -> Self {
        Self::Error(err)
    }
}

#[allow(clippy::too_many_arguments)]
async fn parse_sse_stream_turn(
    app: &AppHandle,
    run_id: &str,
    resp: reqwest::Response,
    cancel_rx: &mut oneshot::Receiver<()>,
    emit_deltas: bool,
    prepend_separator: &mut bool,
    full_text: Option<&mut String>,
) -> Result<SseTurnResult, RunFailure> {
    let mut stream = resp.bytes_stream();
    let mut byte_buf: Vec<u8> = Vec::new();
    let mut parser = SseTurnParser::new();
    let mut full_text = full_text;

    let mut handle_line = |line: &str| -> Result<(), RunFailure> {
        let delta_opt = parser.feed_line(line)?;
        if let Some(delta) = delta_opt {
            if *prepend_separator {
                *prepend_separator = false;
                if let Some(ft) = full_text.as_deref_mut() {
                    if !ft.is_empty() && !ft.ends_with('\n') {
                        ft.push_str("\n\n");
                        if emit_deltas {
                            emit_stream_event(app, run_id, "delta", "\n\n", None, false, None);
                        }
                    }
                }
            }
            if let Some(ft) = full_text.as_deref_mut() {
                ft.push_str(&delta);
            }
            if emit_deltas {
                emit_stream_event(app, run_id, "delta", delta, None, false, None);
            }
        }
        Ok(())
    };

    loop {
        tokio::select! {
            _ = &mut *cancel_rx => {
                return Err(RunFailure::Cancelled);
            }
            next = stream.next() => {
                match next {
                    Some(Ok(chunk)) => {
                        byte_buf.extend_from_slice(&chunk);
                        while let Some(pos) = byte_buf.iter().position(|&b| b == b'\n') {
                            let line_bytes: Vec<u8> = byte_buf.drain(..=pos).collect();
                            let line = String::from_utf8_lossy(&line_bytes);
                            let line = line.trim_end_matches(['\r', '\n']);
                            handle_line(line)?;
                        }
                    }
                    Some(Err(err)) => {
                        return Err(RunFailure::Error(AppError::Http(err)));
                    }
                    None => break,
                }
            }
        }
    }

    if !byte_buf.is_empty() {
        let trailing = String::from_utf8_lossy(&byte_buf);
        handle_line(trailing.trim())?;
    }

    parser.finish().map_err(RunFailure::Error)
}

#[allow(clippy::too_many_arguments)]
async fn send_streaming_messages_request(
    app: &AppHandle,
    client: &reqwest::Client,
    url: &Url,
    cfg: &AppConfig,
    run_id: &str,
    model: &str,
    max_tokens: u32,
    system_text: &str,
    tools: &mut [Value],
    messages: &mut [Value],
    cancel_rx: &mut oneshot::Receiver<()>,
    emit_deltas: bool,
    prepend_separator: &mut bool,
    full_text: Option<&mut String>,
    session_cost_usd: &mut f64,
) -> Result<SseTurnResult, RunFailure> {
    let system_val = apply_prompt_cache_breakpoints(system_text, tools, messages);

    let mut body = json!({
        "model": model,
        "max_tokens": max_tokens,
        "stream": true,
        "messages": messages,
    });
    if system_val.as_array().is_some_and(|arr| !arr.is_empty()) {
        body["system"] = system_val;
    }
    if !tools.is_empty() {
        body["tools"] = Value::Array(tools.to_vec());
    }

    let resp = tokio::select! {
        _ = &mut *cancel_rx => {
            return Err(RunFailure::Cancelled);
        }
        res = send_with_auth_retry(client, cfg, |c| c.post(url.clone()).json(&body)) => {
            res.map_err(RunFailure::Error)?
        }
    };

    if !resp.status().is_success() {
        let status = resp.status();
        let err_body = resp.text().await.unwrap_or_default();
        return Err(RunFailure::Error(AppError::Message(format!(
            "Proxy returned HTTP {status}: {}",
            err_body.trim()
        ))));
    }

    let turn = parse_sse_stream_turn(
        app,
        run_id,
        resp,
        cancel_rx,
        emit_deltas,
        prepend_separator,
        full_text,
    )
    .await?;

    if turn.usage.input_tokens > 0
        || turn.usage.output_tokens > 0
        || turn.usage.cache_write_tokens > 0
        || turn.usage.cache_read_tokens > 0
    {
        record_and_emit_usage(app, cfg, run_id, model, &turn.usage, session_cost_usd);
    }

    Ok(turn)
}

fn push_coalesced_message(out: &mut Vec<Value>, role: &str, content: &str) {
    let trimmed_role = match role.trim() {
        "assistant" => "assistant",
        _ => "user",
    };
    if content.trim().is_empty() {
        return;
    }

    if let Some(last) = out.last_mut() {
        if last.get("role").and_then(|r| r.as_str()) == Some(trimmed_role) {
            if let Some(prev) = last.get("content").and_then(|c| c.as_str()) {
                let merged = format!("{prev}\n\n{content}");
                last["content"] = Value::String(merged);
                return;
            }
        }
    }

    out.push(json!({
        "role": trimmed_role,
        "content": content,
    }));
}

fn history_to_messages(history: &[ChatMessagePayload]) -> Vec<Value> {
    let mut out = Vec::new();
    for msg in history {
        push_coalesced_message(&mut out, &msg.role, &msg.content);
    }
    // Anthropic requires the conversation to begin with a user message.
    while out
        .first()
        .and_then(|m| m.get("role"))
        .and_then(|r| r.as_str())
        == Some("assistant")
    {
        out.remove(0);
    }
    out
}

fn should_compact_history(history: &[ChatMessagePayload]) -> bool {
    if history.len() <= COMPACT_KEEP_RECENT {
        return false;
    }
    if history.len() > COMPACT_TRIGGER_MESSAGES {
        return true;
    }
    let total_chars: usize = history.iter().map(|m| m.content.chars().count()).sum();
    total_chars > COMPACT_TRIGGER_CHARS
}

fn build_compacted_messages(summary: &str, recent: &[ChatMessagePayload]) -> Vec<Value> {
    let mut out = Vec::new();
    let trimmed_summary = summary.trim();
    if !trimmed_summary.is_empty() {
        push_coalesced_message(
            &mut out,
            "user",
            "[Earlier conversation summary]\nPlease use this summary of our earlier conversation for context.",
        );
        push_coalesced_message(
            &mut out,
            "assistant",
            &format!("[Earlier conversation summary]\n{trimmed_summary}"),
        );
    }
    for msg in recent {
        push_coalesced_message(&mut out, &msg.role, &msg.content);
    }
    while out
        .first()
        .and_then(|m| m.get("role"))
        .and_then(|r| r.as_str())
        == Some("assistant")
    {
        out.remove(0);
    }
    out
}

#[allow(clippy::too_many_arguments)]
async fn maybe_compact_history(
    app: &AppHandle,
    client: &reqwest::Client,
    url: &Url,
    cfg: &AppConfig,
    run_id: &str,
    history: &[ChatMessagePayload],
    cancel_rx: &mut oneshot::Receiver<()>,
    session_cost_usd: &mut f64,
) -> Result<Vec<Value>, RunFailure> {
    if !should_compact_history(history) {
        return Ok(history_to_messages(history));
    }

    let split_idx = history.len() - COMPACT_KEEP_RECENT;
    let older = &history[..split_idx];
    let recent = &history[split_idx..];

    let mut transcript = String::new();
    for msg in older {
        let line = format!("[{}]: {}\n\n", msg.role.trim(), msg.content.trim());
        if transcript.chars().count() + line.chars().count() > MAX_COMPACT_TRANSCRIPT_CHARS {
            let remaining = MAX_COMPACT_TRANSCRIPT_CHARS.saturating_sub(transcript.chars().count());
            let clipped: String = line.chars().take(remaining).collect();
            transcript.push_str(&clipped);
            transcript.push_str("\n...[transcript truncated]");
            break;
        }
        transcript.push_str(&line);
    }

    let explore_model = resolve_model_alias(&cfg.explore_model).to_string();
    let system_text = "Summarize the earlier software engineering conversation concisely for context continuity. Preserve exact file paths, symbol names, completed edits, command/test results, and open issues. Output plain text only.";
    let mut compact_messages = vec![json!({
        "role": "user",
        "content": format!("Summarize this earlier conversation:\n\n{transcript}"),
    })];
    let mut no_tools: Vec<Value> = Vec::new();
    let mut unused_sep = false;

    let turn = send_streaming_messages_request(
        app,
        client,
        url,
        cfg,
        run_id,
        &explore_model,
        COMPACT_MAX_TOKENS,
        system_text,
        &mut no_tools,
        &mut compact_messages,
        cancel_rx,
        false,
        &mut unused_sep,
        None,
        session_cost_usd,
    )
    .await?;

    Ok(build_compacted_messages(&turn.text, recent))
}

#[allow(clippy::too_many_arguments)]
async fn run_explore_subcall(
    app: &AppHandle,
    client: &reqwest::Client,
    url: &Url,
    cfg: &AppConfig,
    run_id: &str,
    repo_root: &Path,
    question: &str,
    cancel_rx: &mut oneshot::Receiver<()>,
    session_cost_usd: &mut f64,
) -> Result<String, RunFailure> {
    let trimmed = question.trim();
    if trimmed.is_empty() {
        return Ok("Explore question cannot be empty.".to_string());
    }

    let explore_model = resolve_model_alias(&cfg.explore_model).to_string();
    let mut tools: Vec<Value> = core_anthropic_tool_schemas(false)
        .into_iter()
        .filter(|t| {
            matches!(
                t.get("name").and_then(|n| n.as_str()),
                Some("list_files" | "read_file" | "grep_files")
            )
        })
        .collect();

    let system_text = format!(
        "You are a fast, read-only codebase exploration sub-agent working in `{}`.\n\
        Use ONLY `list_files`, `grep_files`, and `read_file` (with `start_line`/`end_line`) to answer the question.\n\
        Keep your investigation focused (at most {MAX_EXPLORE_TURNS} steps) and return a concise summary citing exact file paths, symbol names, and line numbers.",
        repo_root.display()
    );

    let mut messages = vec![json!({
        "role": "user",
        "content": trimmed,
    })];
    let mut last_text = String::new();
    let mut unused_sep = false;

    for _ in 0..MAX_EXPLORE_TURNS {
        cost::check_budget(cfg).map_err(RunFailure::Error)?;

        let turn = send_streaming_messages_request(
            app,
            client,
            url,
            cfg,
            run_id,
            &explore_model,
            EXPLORE_MAX_TOKENS,
            &system_text,
            &mut tools,
            &mut messages,
            cancel_rx,
            false,
            &mut unused_sep,
            None,
            session_cost_usd,
        )
        .await?;

        if !turn.text.trim().is_empty() {
            last_text = turn.text.clone();
        }

        if turn.tool_uses.is_empty() {
            return Ok(if turn.text.trim().is_empty() {
                "Explore completed with no text output.".to_string()
            } else {
                turn.text
            });
        }

        messages.push(json!({
            "role": "assistant",
            "content": turn.content_blocks,
        }));

        let mut results = Vec::with_capacity(turn.tool_uses.len());
        for call in turn.tool_uses {
            let (content, is_error) = match call.name.as_str() {
                "list_files" => {
                    let path = call.input.get("path").and_then(|v| v.as_str());
                    let max_depth = call
                        .input
                        .get("max_depth")
                        .and_then(|v| v.as_u64())
                        .map(|n| n as usize);
                    match tool_list_files(repo_root, path, max_depth) {
                        Ok(out) => (out, false),
                        Err(err) => (err.to_string(), true),
                    }
                }
                "read_file" => {
                    let path = call
                        .input
                        .get("path")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    let start = call
                        .input
                        .get("start_line")
                        .and_then(|v| v.as_u64())
                        .map(|n| n as usize);
                    let end = call
                        .input
                        .get("end_line")
                        .and_then(|v| v.as_u64())
                        .map(|n| n as usize);
                    match tool_read_file(repo_root, path, start, end) {
                        Ok(out) => (out, false),
                        Err(err) => (err.to_string(), true),
                    }
                }
                "grep_files" => {
                    let pattern = call
                        .input
                        .get("pattern")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    let path = call.input.get("path").and_then(|v| v.as_str());
                    match tool_grep_files(repo_root, pattern, path).await {
                        Ok(out) => (out, false),
                        Err(err) => (err.to_string(), true),
                    }
                }
                other => (
                    format!("Tool `{other}` is not available in read-only explore mode."),
                    true,
                ),
            };

            results.push(json!({
                "type": "tool_result",
                "tool_use_id": call.id,
                "content": content,
                "is_error": is_error,
            }));
        }

        messages.push(json!({
            "role": "user",
            "content": results,
        }));
    }

    if last_text.trim().is_empty() {
        Ok("Explore reached the 5-turn limit without a final summary.".to_string())
    } else {
        Ok(format!(
            "{last_text}\n\n[explore reached the {MAX_EXPLORE_TURNS}-turn limit]"
        ))
    }
}

async fn request_cancellable_approval(
    app: &AppHandle,
    approvals: &ApprovalRegistry,
    req: AgentApprovalRequest,
    cancel_rx: &mut oneshot::Receiver<()>,
) -> Result<ApprovalDecision, RunFailure> {
    let approval_id = req.approval_id.clone();
    tokio::select! {
        _ = &mut *cancel_rx => {
            approvals.remove_pending(&approval_id).await;
            Err(RunFailure::Cancelled)
        }
        res = approvals.request_approval(app, req) => {
            res.map_err(RunFailure::Error)
        }
    }
}

fn preview_write_detail(content: &str) -> String {
    const MAX_PREVIEW_BYTES: usize = 1500;
    if content.len() <= MAX_PREVIEW_BYTES {
        return content.to_string();
    }
    let mut end = MAX_PREVIEW_BYTES;
    while end > 0 && !content.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}\n... [{} bytes total]", &content[..end], content.len())
}

#[allow(clippy::too_many_arguments)]
async fn execute_tool_call(
    app: &AppHandle,
    client: &reqwest::Client,
    url: &Url,
    cfg: &AppConfig,
    approvals: &ApprovalRegistry,
    browser_bridge: &BrowserBridgeState,
    run_id: &str,
    repo_root: &Path,
    browser_mode: BrowserCheckMode,
    call: &ToolUseCall,
    session_allow_edits: &mut bool,
    session_allow_commands: &mut bool,
    cancel_rx: &mut oneshot::Receiver<()>,
    session_cost_usd: &mut f64,
) -> Result<(String, bool), RunFailure> {
    match call.name.as_str() {
        "list_files" => {
            let path = call.input.get("path").and_then(|v| v.as_str());
            let max_depth = call
                .input
                .get("max_depth")
                .and_then(|v| v.as_u64())
                .map(|n| n as usize);
            Ok(match tool_list_files(repo_root, path, max_depth) {
                Ok(out) => (out, false),
                Err(err) => (err.to_string(), true),
            })
        }
        "read_file" => {
            let path = call
                .input
                .get("path")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let start = call
                .input
                .get("start_line")
                .and_then(|v| v.as_u64())
                .map(|n| n as usize);
            let end = call
                .input
                .get("end_line")
                .and_then(|v| v.as_u64())
                .map(|n| n as usize);
            Ok(match tool_read_file(repo_root, path, start, end) {
                Ok(out) => (out, false),
                Err(err) => (err.to_string(), true),
            })
        }
        "grep_files" => {
            let pattern = call
                .input
                .get("pattern")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let path = call.input.get("path").and_then(|v| v.as_str());
            Ok(match tool_grep_files(repo_root, pattern, path).await {
                Ok(out) => (out, false),
                Err(err) => (err.to_string(), true),
            })
        }
        "explore" => {
            let question = call
                .input
                .get("question")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let summary = run_explore_subcall(
                app,
                client,
                url,
                cfg,
                run_id,
                repo_root,
                question,
                cancel_rx,
                session_cost_usd,
            )
            .await?;
            Ok((summary, false))
        }
        "edit_file" => {
            let path = call
                .input
                .get("path")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let target = call
                .input
                .get("target")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let replacement = call
                .input
                .get("replacement")
                .and_then(|v| v.as_str())
                .unwrap_or("");

            let detail = match preview_edit_detail(repo_root, path, target, replacement) {
                Ok(d) => d,
                Err(err) => return Ok((err.to_string(), true)),
            };

            if !*session_allow_edits {
                let req = AgentApprovalRequest {
                    approval_id: uuid::Uuid::new_v4().to_string(),
                    run_id: run_id.to_string(),
                    tool: "edit_file".to_string(),
                    summary: format!("Edit `{path}`"),
                    detail,
                    path: Some(path.to_string()),
                    command: None,
                };
                match request_cancellable_approval(app, approvals, req, cancel_rx).await? {
                    ApprovalDecision::AllowOnce => {}
                    ApprovalDecision::AllowSession => *session_allow_edits = true,
                    ApprovalDecision::Deny => {
                        return Ok(("User denied this action.".to_string(), true));
                    }
                }
            }

            Ok(match tool_edit_file(repo_root, path, target, replacement) {
                Ok(out) => (out, false),
                Err(err) => (err.to_string(), true),
            })
        }
        "write_file" => {
            let path = call
                .input
                .get("path")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let content = call
                .input
                .get("content")
                .and_then(|v| v.as_str())
                .unwrap_or("");

            if let Err(err) = resolve_repo_path(repo_root, path) {
                return Ok((err.to_string(), true));
            }

            if !*session_allow_edits {
                let req = AgentApprovalRequest {
                    approval_id: uuid::Uuid::new_v4().to_string(),
                    run_id: run_id.to_string(),
                    tool: "write_file".to_string(),
                    summary: format!("Write `{path}`"),
                    detail: preview_write_detail(content),
                    path: Some(path.to_string()),
                    command: None,
                };
                match request_cancellable_approval(app, approvals, req, cancel_rx).await? {
                    ApprovalDecision::AllowOnce => {}
                    ApprovalDecision::AllowSession => *session_allow_edits = true,
                    ApprovalDecision::Deny => {
                        return Ok(("User denied this action.".to_string(), true));
                    }
                }
            }

            Ok(match tool_write_file(repo_root, path, content) {
                Ok(out) => (out, false),
                Err(err) => (err.to_string(), true),
            })
        }
        "run_command" => {
            let command = call
                .input
                .get("command")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if command.trim().is_empty() {
                return Ok(("Command cannot be empty".to_string(), true));
            }

            if !*session_allow_commands {
                let req = AgentApprovalRequest {
                    approval_id: uuid::Uuid::new_v4().to_string(),
                    run_id: run_id.to_string(),
                    tool: "run_command".to_string(),
                    summary: "Run shell command".to_string(),
                    detail: command.to_string(),
                    path: None,
                    command: Some(command.to_string()),
                };
                match request_cancellable_approval(app, approvals, req, cancel_rx).await? {
                    ApprovalDecision::AllowOnce => {}
                    ApprovalDecision::AllowSession => *session_allow_commands = true,
                    ApprovalDecision::Deny => {
                        return Ok(("User denied this action.".to_string(), true));
                    }
                }
            }

            Ok(match tool_run_command(repo_root, command).await {
                Ok(out) => (out, false),
                Err(err) => (err.to_string(), true),
            })
        }
        name if name.starts_with("browser_") => {
            if browser_mode == BrowserCheckMode::Off {
                return Ok(("Browser tools are disabled for this run.".to_string(), true));
            }
            match browser_bridge
                .execute_tool_direct(app, name, &call.input)
                .await
            {
                Ok(val) => {
                    let text =
                        serde_json::to_string_pretty(&val).unwrap_or_else(|_| val.to_string());
                    Ok((text, false))
                }
                Err(err) => Ok((err, true)),
            }
        }
        other => Ok((format!("Unknown tool `{other}`"), true)),
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_direct_agent_loop_inner(
    app: &AppHandle,
    cfg: &AppConfig,
    approvals: &ApprovalRegistry,
    browser_bridge: &BrowserBridgeState,
    run_id: &str,
    repo_root: &Path,
    prompt: &str,
    history: Vec<ChatMessagePayload>,
    browser_mode: BrowserCheckMode,
    active_preview_url: Option<&str>,
    cancel_rx: &mut oneshot::Receiver<()>,
) -> Result<AgentRunResult, RunFailure> {
    cost::check_budget(cfg).map_err(RunFailure::Error)?;

    let base_url = cfg
        .base_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            RunFailure::Error(AppError::Message(
                "DirectProxy backend requires a configured proxy base URL".to_string(),
            ))
        })?;

    let url = build_endpoint_url(base_url, "/v1/messages").map_err(RunFailure::Error)?;
    let client = build_proxy_http_client().map_err(RunFailure::Error)?;
    let main_model = resolve_model_alias(&cfg.model).to_string();

    let mut tools = core_anthropic_tool_schemas(true);
    let browser_prompt = if browser_mode != BrowserCheckMode::Off {
        tools.extend(browser_anthropic_tool_schemas());
        let ports = discover_local_ports().await.unwrap_or_default();
        build_browser_system_prompt(browser_mode, active_preview_url, &ports)
    } else {
        None
    };

    let system_prompt = build_direct_agent_system_prompt(repo_root, browser_prompt.as_deref());
    let mut session_cost_usd = 0.0f64;

    let mut messages = maybe_compact_history(
        app,
        &client,
        &url,
        cfg,
        run_id,
        &history,
        cancel_rx,
        &mut session_cost_usd,
    )
    .await?;

    if !prompt.trim().is_empty() {
        push_coalesced_message(&mut messages, "user", prompt);
    }
    if messages.is_empty() {
        return Err(RunFailure::Error(AppError::Message(
            "Prompt cannot be empty".to_string(),
        )));
    }

    let mut session_allow_edits = cfg.auto_approve_edits;
    let mut session_allow_commands = cfg.auto_approve_commands;
    let mut full_text = String::new();

    for iter in 0..MAX_AGENT_ITERATIONS {
        cost::check_budget(cfg).map_err(RunFailure::Error)?;

        let mut prepend_separator = iter > 0 && !full_text.is_empty();
        let turn = send_streaming_messages_request(
            app,
            &client,
            &url,
            cfg,
            run_id,
            &main_model,
            DEFAULT_MAX_TOKENS,
            &system_prompt,
            &mut tools,
            &mut messages,
            cancel_rx,
            true,
            &mut prepend_separator,
            Some(&mut full_text),
            &mut session_cost_usd,
        )
        .await?;

        if turn.tool_uses.is_empty() {
            break;
        }

        messages.push(json!({
            "role": "assistant",
            "content": turn.content_blocks,
        }));

        let mut tool_results = Vec::with_capacity(turn.tool_uses.len());
        for call in &turn.tool_uses {
            emit_stream_event(app, run_id, "tool", &call.name, None, false, None);

            let (output, is_error) = execute_tool_call(
                app,
                &client,
                &url,
                cfg,
                approvals,
                browser_bridge,
                run_id,
                repo_root,
                browser_mode,
                call,
                &mut session_allow_edits,
                &mut session_allow_commands,
                cancel_rx,
                &mut session_cost_usd,
            )
            .await?;

            tool_results.push(json!({
                "type": "tool_result",
                "tool_use_id": call.id,
                "content": output,
                "is_error": is_error,
            }));
        }

        messages.push(json!({
            "role": "user",
            "content": tool_results,
        }));
    }

    Ok(AgentRunResult {
        run_id: run_id.to_string(),
        text: full_text,
        session_id: None,
        backend: "direct_proxy".to_string(),
    })
}

#[allow(clippy::too_many_arguments)]
pub async fn run_direct_agent_loop(
    app: &AppHandle,
    cfg: &AppConfig,
    cancel_reg: &CancelRegistry,
    approvals: &ApprovalRegistry,
    browser_bridge: &BrowserBridgeState,
    run_id: &str,
    repo_root: &Path,
    prompt: &str,
    history: Vec<ChatMessagePayload>,
    browser_mode: BrowserCheckMode,
    active_preview_url: Option<&str>,
) -> AppResult<AgentRunResult> {
    let mut cancel_rx = cancel_reg.register(run_id).await;

    let outcome = run_direct_agent_loop_inner(
        app,
        cfg,
        approvals,
        browser_bridge,
        run_id,
        repo_root,
        prompt,
        history,
        browser_mode,
        active_preview_url,
        &mut cancel_rx,
    )
    .await;

    cancel_reg.remove(run_id).await;

    match outcome {
        Ok(result) => {
            emit_stream_event(app, run_id, "done", "", None, true, None);
            Ok(result)
        }
        Err(RunFailure::Cancelled) => {
            emit_stream_event(
                app,
                run_id,
                "cancelled",
                "",
                None,
                true,
                Some("Cancelled".to_string()),
            );
            Err(AppError::Message("Run cancelled".to_string()))
        }
        Err(RunFailure::Error(err)) => {
            emit_stream_event(app, run_id, "error", "", None, true, Some(err.to_string()));
            Err(err)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn apply_prompt_cache_breakpoints_places_markers_and_strips_stale_ones() {
        let mut tools = vec![
            json!({
                "name": "list_files",
                "input_schema": {},
                "cache_control": { "type": "ephemeral" }
            }),
            json!({
                "name": "read_file",
                "input_schema": {}
            }),
        ];

        let mut messages = vec![
            json!({
                "role": "user",
                "content": [{
                    "type": "text",
                    "text": "Earlier user question",
                    "cache_control": { "type": "ephemeral" }
                }]
            }),
            json!({
                "role": "assistant",
                "content": [{
                    "type": "text",
                    "text": "Earlier reply",
                    "cache_control": { "type": "ephemeral" }
                }]
            }),
            json!({
                "role": "user",
                "content": "Latest user question"
            }),
        ];

        let system =
            apply_prompt_cache_breakpoints("System instructions", &mut tools, &mut messages);

        // System has a single ephemeral cache breakpoint
        assert_eq!(
            system,
            json!([{
                "type": "text",
                "text": "System instructions",
                "cache_control": { "type": "ephemeral" }
            }])
        );

        // Only the last tool has cache_control
        assert!(tools[0].get("cache_control").is_none());
        assert_eq!(tools[1]["cache_control"], json!({ "type": "ephemeral" }));

        // Earlier messages had stale cache_control stripped
        assert!(messages[0]["content"][0].get("cache_control").is_none());
        assert!(messages[1]["content"][0].get("cache_control").is_none());

        // Latest user string content was converted to a block with cache_control
        assert_eq!(
            messages[2]["content"],
            json!([{
                "type": "text",
                "text": "Latest user question",
                "cache_control": { "type": "ephemeral" }
            }])
        );

        // If latest user message already has block array (e.g. tool_result), only last block gets cache_control
        let mut tool_round_messages = vec![
            json!({
                "role": "user",
                "content": [{ "type": "text", "text": "Fix it", "cache_control": { "type": "ephemeral" } }]
            }),
            json!({
                "role": "assistant",
                "content": [{ "type": "tool_use", "id": "tu_1", "name": "read_file", "input": { "path": "a.rs" } }]
            }),
            json!({
                "role": "user",
                "content": [
                    { "type": "tool_result", "tool_use_id": "tu_1", "content": "ok" },
                    { "type": "tool_result", "tool_use_id": "tu_2", "content": "ok2" }
                ]
            }),
        ];
        apply_prompt_cache_breakpoints("Sys", &mut tools, &mut tool_round_messages);
        assert!(tool_round_messages[0]["content"][0]
            .get("cache_control")
            .is_none());
        assert!(tool_round_messages[2]["content"][0]
            .get("cache_control")
            .is_none());
        assert_eq!(
            tool_round_messages[2]["content"][1]["cache_control"],
            json!({ "type": "ephemeral" })
        );
    }

    #[test]
    fn parses_sse_tool_use_text_deltas_and_usage() {
        let lines = [
            r#"event: message_start"#,
            r#"data: {"type":"message_start","message":{"id":"msg_1","usage":{"input_tokens":120,"cache_creation_input_tokens":450,"cache_read_input_tokens":900}}}"#,
            r#"data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}"#,
            r#"data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Let me "}}"#,
            r#"data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"check that."}}"#,
            r#"data: {"type":"content_block_stop","index":0}"#,
            r#"data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_1","name":"read_file","input":{}}}"#,
            r#"data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\"path\":\"src/"}}"#,
            r#"data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"lib.rs\",\"start_line\":1}"}}"#,
            r#"data: {"type":"content_block_stop","index":1}"#,
            r#"data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":58}}"#,
            r#"data: {"type":"message_stop"}"#,
        ];

        let mut parser = SseTurnParser::new();
        let mut streamed_deltas = Vec::new();
        for line in lines {
            if let Some(delta) = parser.feed_line(line).unwrap() {
                streamed_deltas.push(delta);
            }
        }
        let turn = parser.finish().unwrap();

        assert_eq!(streamed_deltas, vec!["Let me ", "check that."]);
        assert_eq!(turn.text, "Let me check that.");
        assert_eq!(turn.stop_reason.as_deref(), Some("tool_use"));
        assert_eq!(turn.usage.input_tokens, 120);
        assert_eq!(turn.usage.cache_write_tokens, 450);
        assert_eq!(turn.usage.cache_read_tokens, 900);
        assert_eq!(turn.usage.output_tokens, 58);

        assert_eq!(turn.tool_uses.len(), 1);
        assert_eq!(turn.tool_uses[0].id, "toolu_1");
        assert_eq!(turn.tool_uses[0].name, "read_file");
        assert_eq!(
            turn.tool_uses[0].input,
            json!({ "path": "src/lib.rs", "start_line": 1 })
        );
        assert_eq!(turn.content_blocks.len(), 2);
        assert_eq!(turn.content_blocks[0]["type"], "text");
        assert_eq!(turn.content_blocks[1]["type"], "tool_use");
    }

    #[test]
    fn builds_system_prompt_with_project_instructions_and_browser_prompt() {
        let tmp = std::env::temp_dir().join(format!("code-deck-sys-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&tmp).unwrap();
        fs::write(tmp.join("CLAUDE.md"), "Always run cargo test.").unwrap();

        let prompt =
            build_direct_agent_system_prompt(&tmp, Some("Browser check: http://localhost:5173/"));
        assert!(prompt.contains("explore"));
        assert!(prompt.contains("read_file"));
        assert!(prompt.contains("Project Instructions (CLAUDE.md)"));
        assert!(prompt.contains("Always run cargo test."));
        assert!(prompt.contains("Browser check: http://localhost:5173/"));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn compaction_triggers_above_message_or_char_threshold_and_preserves_last_six() {
        let short_history: Vec<ChatMessagePayload> = (0..16)
            .map(|i| ChatMessagePayload {
                role: if i % 2 == 0 { "user" } else { "assistant" }.to_string(),
                content: format!("msg {i}"),
            })
            .collect();
        assert!(!should_compact_history(&short_history));

        let mut long_history = short_history.clone();
        long_history.push(ChatMessagePayload {
            role: "user".to_string(),
            content: "msg 16".to_string(),
        });
        assert!(should_compact_history(&long_history));

        let huge_history = (0..7)
            .map(|i| ChatMessagePayload {
                role: if i % 2 == 0 { "user" } else { "assistant" }.to_string(),
                content: "x".repeat(9_000),
            })
            .collect::<Vec<_>>();
        assert!(should_compact_history(&huge_history));

        let recent = &long_history[long_history.len() - 6..];
        let compacted = build_compacted_messages("Summary of earlier edits", recent);
        assert_eq!(compacted[0]["role"], "user");
        assert!(compacted[0]["content"]
            .as_str()
            .unwrap()
            .contains("[Earlier conversation summary]"));
        assert_eq!(compacted[1]["role"], "assistant");
        assert!(compacted[1]["content"]
            .as_str()
            .unwrap()
            .contains("Summary of earlier edits"));
    }
}
