use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{oneshot, Mutex};

use crate::config::{validate_localhost_preview_url, BrowserCheckMode};
use crate::error::AppResult;
use crate::ports::LocalPortInfo;

const MAX_HEADER_BYTES: usize = 64 * 1024;
const MAX_BODY_BYTES: usize = 4 * 1024 * 1024;
const COMMAND_TIMEOUT: Duration = Duration::from_secs(15);

pub const BROWSER_MCP_ALLOWED_TOOLS: &[&str] = &[
    "mcp__codedeck_browser__browser_navigate",
    "mcp__codedeck_browser__browser_snapshot",
    "mcp__codedeck_browser__browser_click",
    "mcp__codedeck_browser__browser_fill",
    "mcp__codedeck_browser__browser_inspect_element",
    "mcp__codedeck_browser__browser_set_viewport",
    "mcp__codedeck_browser__browser_list_ports",
    "mcp__codedeck_browser__browser_reload",
];

/// Builds an optional system prompt extension instructing Claude how to use `codedeck_browser`
/// and injecting live localhost preview URL / listening dev server port context.
pub fn build_browser_system_prompt(
    mode: BrowserCheckMode,
    active_preview_url: Option<&str>,
    ports: &[LocalPortInfo],
) -> Option<String> {
    if mode == BrowserCheckMode::Off {
        return None;
    }

    let valid_preview_url = active_preview_url
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|u| validate_localhost_preview_url(u).ok());

    let ports_summary = if ports.is_empty() {
        "none detected (call browser_list_ports if you start one)".to_string()
    } else {
        ports
            .iter()
            .take(8)
            .map(|p| format!(":{} ({})", p.port, p.process))
            .collect::<Vec<_>>()
            .join(", ")
    };

    let mut context_parts = Vec::new();
    if let Some(url) = valid_preview_url {
        context_parts.push(format!("Active preview URL: {url}"));
    }
    context_parts.push(format!("Listening local ports: {ports_summary}"));
    let live_context = format!("Live preview context: {}", context_parts.join(" | "));

    let instructions = match mode {
        BrowserCheckMode::Auto => {
            "Code Deck Browser Verification (Auto):\n\
            - After finishing UI/frontend edits (HTML, CSS, components, routes, client state) once build/typecheck passes — or when debugging a visual/runtime bug or addressing pinned element comments — verify the live app using `codedeck_browser` (`browser_navigate` -> `browser_snapshot` -> check `consoleErrors`, `brokenImages`, `hasHorizontalOverflow` -> test the changed interaction via `browser_click`/`browser_fill` -> check `browser_set_viewport(\"mobile\")` for overflow -> restore `\"full\"` if changed).\n\
            - If verification finds console errors, overflow, broken images, or broken interactions, fix them and re-verify with `browser_snapshot` before finishing.\n\
            - Skip browser checks for pure backend, Rust, config, docs, Git, or unit-test-only tasks, while builds are failing, or when no dev server is running (do not start background servers unless asked).\n\
            - End UI verification with a brief 1-line summary (URL checked, viewports tested, console errors, overflow)."
        }
        BrowserCheckMode::Manual => {
            "Code Deck Browser Tools (Manual):\n\
            - Use `codedeck_browser` tools ONLY when the user explicitly asks to inspect, preview, or verify in the browser, or sends pinned element comments."
        }
        BrowserCheckMode::Off => return None,
    };

    Some(format!("{instructions}\n{live_context}"))
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserCommandEvent {
    pub request_id: String,
    pub action: String,
    pub payload: Value,
}

type PendingMap = Arc<Mutex<HashMap<String, oneshot::Sender<Result<Value, String>>>>>;

#[derive(Clone)]
pub struct BrowserBridgeState {
    port: Arc<Mutex<Option<u16>>>,
    token: String,
    pending: PendingMap,
}

impl Default for BrowserBridgeState {
    fn default() -> Self {
        Self::new()
    }
}

impl BrowserBridgeState {
    pub fn new() -> Self {
        Self {
            port: Arc::new(Mutex::new(None)),
            token: uuid::Uuid::new_v4().to_string(),
            pending: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub async fn ensure_started(&self, app: AppHandle) -> AppResult<String> {
        let mut guard = self.port.lock().await;
        let port = if let Some(port) = *guard {
            port
        } else {
            let listener = TcpListener::bind("127.0.0.1:0").await?;
            let bound_port = listener.local_addr()?.port();
            let state = self.clone();
            tokio::spawn(async move {
                run_mcp_server_loop(listener, state, app).await;
            });
            *guard = Some(bound_port);
            bound_port
        };

        Ok(self.build_mcp_config_json(port))
    }

    pub fn build_mcp_config_json(&self, port: u16) -> String {
        json!({
            "mcpServers": {
                "codedeck_browser": {
                    "type": "http",
                    "url": format!("http://127.0.0.1:{port}/mcp"),
                    "headers": {
                        "Authorization": format!("Bearer {}", self.token)
                    }
                }
            }
        })
        .to_string()
    }

    pub async fn resolve_request(
        &self,
        request_id: &str,
        result: Option<Value>,
        error: Option<String>,
    ) {
        let sender = {
            let mut guard = self.pending.lock().await;
            guard.remove(request_id)
        };

        if let Some(tx) = sender {
            let outcome = match error {
                Some(err) if !err.trim().is_empty() => Err(err),
                _ => Ok(result.unwrap_or_else(|| json!({ "ok": true }))),
            };
            let _ = tx.send(outcome);
        }
    }

    async fn register_pending(&self, request_id: &str) -> oneshot::Receiver<Result<Value, String>> {
        let (tx, rx) = oneshot::channel();
        let mut guard = self.pending.lock().await;
        guard.insert(request_id.to_string(), tx);
        rx
    }

    async fn remove_pending(&self, request_id: &str) {
        let mut guard = self.pending.lock().await;
        guard.remove(request_id);
    }

    pub async fn execute_tool_direct(
        &self,
        app: &AppHandle,
        name: &str,
        args: &Value,
    ) -> Result<Value, String> {
        if name == "browser_list_ports" {
            return list_ports_value().await;
        }

        let empty_map = serde_json::Map::new();
        let args_map = if args.is_null() {
            &empty_map
        } else if let Some(obj) = args.as_object() {
            obj
        } else {
            return Err("Tool arguments must be a JSON object".to_string());
        };

        let (action, payload) = parse_browser_command(name, args_map)?;
        dispatch_browser_command_raw(self, app, action, payload).await
    }
}

pub fn browser_anthropic_tool_schemas() -> Vec<Value> {
    mcp_tool_schemas()
        .into_iter()
        .filter_map(|schema| {
            let name = schema.get("name")?.clone();
            let description = schema.get("description")?.clone();
            let input_schema = schema.get("inputSchema")?.clone();
            Some(json!({
                "name": name,
                "description": description,
                "input_schema": input_schema,
            }))
        })
        .collect()
}

async fn run_mcp_server_loop(listener: TcpListener, state: BrowserBridgeState, app: AppHandle) {
    loop {
        match listener.accept().await {
            Ok((stream, _addr)) => {
                let state = state.clone();
                let app = app.clone();
                tokio::spawn(async move {
                    let _ = handle_connection(stream, state, app).await;
                });
            }
            Err(_) => {
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        }
    }
}

struct ParsedMcpHttpRequest {
    method: String,
    path: String,
    authorization: Option<String>,
    body: Vec<u8>,
}

async fn handle_connection(
    mut stream: TcpStream,
    state: BrowserBridgeState,
    app: AppHandle,
) -> std::io::Result<()> {
    let req = match read_http_request(&mut stream).await {
        Ok(req) => req,
        Err((status, reason)) => {
            return write_http_response(
                &mut stream,
                status,
                reason,
                "text/plain; charset=utf-8",
                reason.as_bytes(),
            )
            .await;
        }
    };

    if !is_bearer_authorized(req.authorization.as_deref(), &state.token) {
        return write_http_response(
            &mut stream,
            401,
            "Unauthorized",
            "text/plain; charset=utf-8",
            b"Unauthorized",
        )
        .await;
    }

    let clean_path = req.path.split('?').next().unwrap_or(&req.path);
    if clean_path != "/mcp" {
        return write_http_response(
            &mut stream,
            404,
            "Not Found",
            "text/plain; charset=utf-8",
            b"Not Found",
        )
        .await;
    }

    if !req.method.eq_ignore_ascii_case("POST") {
        return write_http_response_with_headers(
            &mut stream,
            405,
            "Method Not Allowed",
            &[("allow", "POST")],
            "text/plain; charset=utf-8",
            b"Method Not Allowed",
        )
        .await;
    }

    let rpc_req: Value = match serde_json::from_slice(&req.body) {
        Ok(v) => v,
        Err(err) => {
            let err_body = serde_json::to_vec(&jsonrpc_error(
                Value::Null,
                -32700,
                format!("Parse error: {err}"),
            ))
            .unwrap_or_default();
            return write_http_response(
                &mut stream,
                400,
                "Bad Request",
                "application/json",
                &err_body,
            )
            .await;
        }
    };

    match handle_mcp_jsonrpc(&state, Some(&app), rpc_req).await {
        None => write_http_response(&mut stream, 202, "Accepted", "application/json", &[]).await,
        Some(resp) => {
            let bytes = serde_json::to_vec(&resp).unwrap_or_default();
            write_http_response(&mut stream, 200, "OK", "application/json", &bytes).await
        }
    }
}

pub fn is_bearer_authorized(header_value: Option<&str>, expected_token: &str) -> bool {
    let Some(raw) = header_value else {
        return false;
    };
    let trimmed = raw.trim();
    let Some((scheme, token)) = trimmed.split_once(' ') else {
        return false;
    };
    if !scheme.eq_ignore_ascii_case("bearer") {
        return false;
    }
    let candidate = token.trim();
    !candidate.is_empty() && constant_time_eq(candidate.as_bytes(), expected_token.as_bytes())
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

pub async fn handle_mcp_jsonrpc(
    state: &BrowserBridgeState,
    app: Option<&AppHandle>,
    req: Value,
) -> Option<Value> {
    let id = req.get("id").cloned();
    let method = req.get("method").and_then(|m| m.as_str()).unwrap_or("");

    // Notifications have no `id` (e.g. `notifications/initialized`)
    let id_val = id?;

    if method.is_empty() {
        return Some(jsonrpc_error(
            id_val,
            -32600,
            "Invalid Request: missing method".to_string(),
        ));
    }

    let response = match method {
        "initialize" => jsonrpc_result(
            id_val,
            json!({
                "protocolVersion": "2024-11-05",
                "capabilities": {
                    "tools": {}
                },
                "serverInfo": {
                    "name": "codedeck-browser",
                    "version": "0.1.0"
                }
            }),
        ),
        "ping" => jsonrpc_result(id_val, json!({})),
        "tools/list" => jsonrpc_result(
            id_val,
            json!({
                "tools": mcp_tool_schemas()
            }),
        ),
        "tools/call" => {
            let params = req.get("params").cloned().unwrap_or_else(|| json!({}));
            let tool_result = handle_tool_call(state, app, params).await;
            jsonrpc_result(id_val, tool_result)
        }
        other => jsonrpc_error(id_val, -32601, format!("Method not found: {other}")),
    };

    Some(response)
}

async fn list_ports_value() -> Result<Value, String> {
    let ports = crate::ports::discover_local_ports()
        .await
        .map_err(|err| format!("Failed to discover local ports: {err}"))?;
    serde_json::to_value(&ports).map_err(|err| format!("Failed to serialize local ports: {err}"))
}

fn parse_browser_command(
    tool_name: &str,
    args: &serde_json::Map<String, Value>,
) -> Result<(&'static str, Value), String> {
    match tool_name {
        "browser_navigate" => {
            let raw_url = args
                .get("url")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "Missing required string argument `url`".to_string())?;

            let validated_url =
                validate_localhost_preview_url(raw_url).map_err(|err| err.to_string())?;

            let mut obj = serde_json::Map::new();
            obj.insert("url".to_string(), Value::String(validated_url));

            if let Some(vp_val) = args.get("viewport") {
                if !vp_val.is_null() {
                    let vp = vp_val
                        .as_str()
                        .filter(|v| is_valid_viewport(v))
                        .ok_or_else(|| {
                            "Invalid `viewport`: expected one of \"full\", \"tablet\", \"mobile\""
                                .to_string()
                        })?;
                    obj.insert("viewport".to_string(), Value::String(vp.to_string()));
                }
            }

            Ok(("navigate", Value::Object(obj)))
        }
        "browser_snapshot" => Ok(("snapshot", json!({}))),
        "browser_click" => {
            let selector = args
                .get("selector")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "Missing required string argument `selector`".to_string())?;
            Ok(("click", json!({ "selector": selector })))
        }
        "browser_fill" => {
            let selector = args
                .get("selector")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "Missing required string argument `selector`".to_string())?;
            let value = args
                .get("value")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "Missing required string argument `value`".to_string())?;
            Ok(("fill", json!({ "selector": selector, "value": value })))
        }
        "browser_inspect_element" => {
            let selector = args
                .get("selector")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "Missing required string argument `selector`".to_string())?;
            Ok(("inspect_element", json!({ "selector": selector })))
        }
        "browser_set_viewport" => {
            let viewport = args
                .get("viewport")
                .and_then(|v| v.as_str())
                .filter(|v| is_valid_viewport(v))
                .ok_or_else(|| {
                    "Invalid or missing `viewport`: expected one of \"full\", \"tablet\", \"mobile\""
                        .to_string()
                })?;
            Ok(("set_viewport", json!({ "viewport": viewport })))
        }
        "browser_reload" => Ok(("reload", json!({}))),
        unknown => Err(format!("Unknown browser MCP tool: {unknown}")),
    }
}

async fn handle_tool_call(
    state: &BrowserBridgeState,
    app: Option<&AppHandle>,
    params: Value,
) -> Value {
    let Some(tool_name) = params.get("name").and_then(|n| n.as_str()) else {
        return mcp_tool_error("Missing tool name in tools/call params");
    };
    let args = params
        .get("arguments")
        .and_then(|a| a.as_object())
        .cloned()
        .unwrap_or_default();

    if tool_name == "browser_list_ports" {
        return match list_ports_value().await {
            Ok(val) => mcp_tool_success(&val),
            Err(err) => mcp_tool_error(err),
        };
    }

    let (action, payload) = match parse_browser_command(tool_name, &args) {
        Ok(parsed) => parsed,
        Err(err) => return mcp_tool_error(err),
    };

    let Some(app_handle) = app else {
        return mcp_tool_error("Browser bridge is not attached to a Tauri window");
    };

    match dispatch_browser_command_raw(state, app_handle, action, payload).await {
        Ok(val) => mcp_tool_success(&val),
        Err(err) => mcp_tool_error(err),
    }
}

async fn dispatch_browser_command_raw(
    state: &BrowserBridgeState,
    app: &AppHandle,
    action: &str,
    payload: Value,
) -> Result<Value, String> {
    let request_id = uuid::Uuid::new_v4().to_string();
    let rx = state.register_pending(&request_id).await;

    let event = BrowserCommandEvent {
        request_id: request_id.clone(),
        action: action.to_string(),
        payload,
    };

    if let Err(err) = app.emit("browser-command", &event) {
        state.remove_pending(&request_id).await;
        return Err(format!("Failed to emit browser command `{action}`: {err}"));
    }

    match tokio::time::timeout(COMMAND_TIMEOUT, rx).await {
        Ok(Ok(Ok(val))) => Ok(val),
        Ok(Ok(Err(err_msg))) => Err(err_msg),
        Ok(Err(_)) => Err(format!(
            "Browser bridge dropped response channel for `{action}`"
        )),
        Err(_) => {
            state.remove_pending(&request_id).await;
            Err(format!(
                "Timed out after {}s waiting for Localhost Preview response to `{action}`",
                COMMAND_TIMEOUT.as_secs()
            ))
        }
    }
}

fn is_valid_viewport(vp: &str) -> bool {
    matches!(vp, "full" | "tablet" | "mobile")
}

fn jsonrpc_result(id: Value, result: Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": result,
    })
}

fn jsonrpc_error(id: Value, code: i64, message: String) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": {
            "code": code,
            "message": message,
        },
    })
}

fn mcp_tool_success(val: &Value) -> Value {
    let text = serde_json::to_string_pretty(val).unwrap_or_else(|_| val.to_string());
    json!({
        "content": [{ "type": "text", "text": text }],
        "isError": false,
    })
}

fn mcp_tool_error(message: impl Into<String>) -> Value {
    json!({
        "content": [{ "type": "text", "text": message.into() }],
        "isError": true,
    })
}

fn mcp_tool_schemas() -> Vec<Value> {
    vec![
        json!({
            "name": "browser_navigate",
            "description": "Navigate Code Deck's Localhost Preview browser to a http://localhost or http://127.0.0.1 URL (optionally changing viewport) and return a page snapshot.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "url": {
                        "type": "string",
                        "description": "Localhost HTTP URL to open (e.g. http://localhost:5173/settings)."
                    },
                    "viewport": {
                        "type": "string",
                        "enum": ["full", "tablet", "mobile"],
                        "description": "Optional responsive viewport preset to apply."
                    }
                },
                "required": ["url"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "browser_snapshot",
            "description": "Capture a structured snapshot of the currently loaded Localhost Preview page including URL, viewport dimensions, horizontal overflow check, broken images, console errors/warnings, headings, interactive elements with selectors, and text preview.",
            "inputSchema": {
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }
        }),
        json!({
            "name": "browser_click",
            "description": "Click a DOM element in the Localhost Preview browser by CSS selector and return the updated page snapshot.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "selector": {
                        "type": "string",
                        "description": "CSS selector of the element to click."
                    }
                },
                "required": ["selector"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "browser_fill",
            "description": "Fill an input, textarea, or select element in the Localhost Preview browser by CSS selector (dispatching React-compatible input and change events) and return the updated page snapshot.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "selector": {
                        "type": "string",
                        "description": "CSS selector of the form element to fill."
                    },
                    "value": {
                        "type": "string",
                        "description": "String value to set on the element."
                    }
                },
                "required": ["selector", "value"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "browser_inspect_element",
            "description": "Inspect a DOM element by CSS selector in the Localhost Preview browser and return its bounding rect, computed styles, text, and HTML snippet.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "selector": {
                        "type": "string",
                        "description": "CSS selector of the element to inspect."
                    }
                },
                "required": ["selector"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "browser_set_viewport",
            "description": "Resize the Localhost Preview browser viewport to a responsive preset ('full', 'tablet', or 'mobile') and return a page snapshot.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "viewport": {
                        "type": "string",
                        "enum": ["full", "tablet", "mobile"],
                        "description": "Viewport preset ('full' | 'tablet' | 'mobile')."
                    }
                },
                "required": ["viewport"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "browser_list_ports",
            "description": "Discover currently listening localhost development server ports (port, process, pid, url) directly without a frontend preview round-trip.",
            "inputSchema": {
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }
        }),
        json!({
            "name": "browser_reload",
            "description": "Reload the currently loaded Localhost Preview iframe and return a fresh page snapshot.",
            "inputSchema": {
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }
        }),
    ]
}

async fn read_http_request<S: AsyncRead + AsyncWriteExt + Unpin>(
    stream: &mut S,
) -> Result<ParsedMcpHttpRequest, (u16, &'static str)> {
    let mut buf = Vec::with_capacity(4096);
    let mut chunk = [0u8; 4096];

    let header_end = loop {
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos;
        }
        if buf.len() >= MAX_HEADER_BYTES {
            return Err((431, "Request Header Fields Too Large"));
        }
        let n = stream
            .read(&mut chunk)
            .await
            .map_err(|_| (400, "Bad Request"))?;
        if n == 0 {
            return Err((400, "Bad Request"));
        }
        buf.extend_from_slice(&chunk[..n]);
    };

    let header_str = std::str::from_utf8(&buf[..header_end]).map_err(|_| (400, "Bad Request"))?;
    let mut lines = header_str.split("\r\n");

    let request_line = lines.next().ok_or((400, "Bad Request"))?;
    let mut req_parts = request_line.split_whitespace();
    let method = req_parts.next().ok_or((400, "Bad Request"))?;
    let target = req_parts.next().ok_or((400, "Bad Request"))?;
    let version = req_parts.next().ok_or((400, "Bad Request"))?;
    if req_parts.next().is_some() || !version.starts_with("HTTP/1.") || !target.starts_with('/') {
        return Err((400, "Bad Request"));
    }

    let mut authorization: Option<String> = None;
    let mut content_length: usize = 0;
    let mut is_chunked = false;
    let mut expect_continue = false;

    for line in lines {
        if line.is_empty() {
            continue;
        }
        let Some((raw_name, raw_val)) = line.split_once(':') else {
            return Err((400, "Bad Request"));
        };
        let name = raw_name.trim();
        let val = raw_val.trim();

        if name.eq_ignore_ascii_case("authorization") {
            authorization = Some(val.to_string());
        } else if name.eq_ignore_ascii_case("content-length") {
            content_length = val.parse::<usize>().map_err(|_| (400, "Bad Request"))?;
            if content_length > MAX_BODY_BYTES {
                return Err((413, "Payload Too Large"));
            }
        } else if name.eq_ignore_ascii_case("transfer-encoding")
            && val.to_ascii_lowercase().contains("chunked")
        {
            is_chunked = true;
        } else if name.eq_ignore_ascii_case("expect") && val.eq_ignore_ascii_case("100-continue") {
            expect_continue = true;
        }
    }

    if expect_continue {
        let _ = stream.write_all(b"HTTP/1.1 100 Continue\r\n\r\n").await;
    }

    let body_start = header_end + 4;
    let mut body_buf = buf[body_start..].to_vec();

    let body = if is_chunked {
        read_chunked_body(stream, &mut body_buf).await?
    } else {
        if body_buf.len() > content_length {
            body_buf.truncate(content_length);
        } else if body_buf.len() < content_length {
            let remaining = content_length - body_buf.len();
            let old_len = body_buf.len();
            body_buf.resize(old_len + remaining, 0);
            stream
                .read_exact(&mut body_buf[old_len..])
                .await
                .map_err(|_| (400, "Bad Request"))?;
        }
        body_buf
    };

    Ok(ParsedMcpHttpRequest {
        method: method.to_string(),
        path: target.to_string(),
        authorization,
        body,
    })
}

async fn read_chunked_body<S: AsyncRead + Unpin>(
    stream: &mut S,
    buf: &mut Vec<u8>,
) -> Result<Vec<u8>, (u16, &'static str)> {
    let mut out = Vec::new();
    let mut tmp = [0u8; 4096];

    loop {
        let line_end = loop {
            if let Some(pos) = buf.windows(2).position(|w| w == b"\r\n") {
                break pos;
            }
            if buf.len() >= MAX_HEADER_BYTES {
                return Err((400, "Bad Request"));
            }
            let n = stream
                .read(&mut tmp)
                .await
                .map_err(|_| (400, "Bad Request"))?;
            if n == 0 {
                return Err((400, "Bad Request"));
            }
            buf.extend_from_slice(&tmp[..n]);
        };

        let size_line = std::str::from_utf8(&buf[..line_end]).map_err(|_| (400, "Bad Request"))?;
        let size_hex = size_line.split(';').next().unwrap_or("").trim();
        let chunk_size = usize::from_str_radix(size_hex, 16).map_err(|_| (400, "Bad Request"))?;
        buf.drain(..line_end + 2);

        if chunk_size == 0 {
            break;
        }
        if out.len().saturating_add(chunk_size) > MAX_BODY_BYTES {
            return Err((413, "Payload Too Large"));
        }

        let needed = chunk_size + 2;
        while buf.len() < needed {
            let n = stream
                .read(&mut tmp)
                .await
                .map_err(|_| (400, "Bad Request"))?;
            if n == 0 {
                return Err((400, "Bad Request"));
            }
            buf.extend_from_slice(&tmp[..n]);
        }

        out.extend_from_slice(&buf[..chunk_size]);
        if &buf[chunk_size..needed] != b"\r\n" {
            return Err((400, "Bad Request"));
        }
        buf.drain(..needed);
    }

    Ok(out)
}

async fn write_http_response(
    stream: &mut TcpStream,
    status: u16,
    reason: &str,
    content_type: &str,
    body: &[u8],
) -> std::io::Result<()> {
    write_http_response_with_headers(stream, status, reason, &[], content_type, body).await
}

async fn write_http_response_with_headers(
    stream: &mut TcpStream,
    status: u16,
    reason: &str,
    extra_headers: &[(&str, &str)],
    content_type: &str,
    body: &[u8],
) -> std::io::Result<()> {
    let mut head = format!("HTTP/1.1 {status} {reason}\r\n");
    if !body.is_empty() || status != 202 {
        head.push_str(&format!("content-type: {content_type}\r\n"));
    }
    for (k, v) in extra_headers {
        head.push_str(&format!("{k}: {v}\r\n"));
    }
    head.push_str(&format!(
        "content-length: {}\r\nconnection: close\r\n\r\n",
        body.len()
    ));

    stream.write_all(head.as_bytes()).await?;
    if !body.is_empty() {
        stream.write_all(body).await?;
    }
    stream.shutdown().await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn handles_initialize_and_notifications() {
        let state = BrowserBridgeState::new();

        let init_req = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2024-11-05",
                "capabilities": {},
                "clientInfo": { "name": "test", "version": "1.0" }
            }
        });
        let init_resp = handle_mcp_jsonrpc(&state, None, init_req)
            .await
            .expect("initialize must return a JSON-RPC response");
        assert_eq!(init_resp["jsonrpc"], "2.0");
        assert_eq!(init_resp["id"], 1);
        assert_eq!(init_resp["result"]["protocolVersion"], "2024-11-05");
        assert_eq!(
            init_resp["result"]["serverInfo"]["name"],
            "codedeck-browser"
        );
        assert!(init_resp["result"]["capabilities"]["tools"].is_object());

        let notif = json!({
            "jsonrpc": "2.0",
            "method": "notifications/initialized"
        });
        assert!(handle_mcp_jsonrpc(&state, None, notif).await.is_none());
    }

    #[tokio::test]
    async fn tools_list_returns_all_eight_browser_tools() {
        let state = BrowserBridgeState::new();
        let req = json!({
            "jsonrpc": "2.0",
            "id": "list-1",
            "method": "tools/list"
        });
        let resp = handle_mcp_jsonrpc(&state, None, req).await.unwrap();
        let tools = resp["result"]["tools"]
            .as_array()
            .expect("tools should be an array");
        assert_eq!(tools.len(), 8);

        let names: Vec<&str> = tools
            .iter()
            .filter_map(|t| t.get("name").and_then(|n| n.as_str()))
            .collect();
        assert_eq!(
            names,
            vec![
                "browser_navigate",
                "browser_snapshot",
                "browser_click",
                "browser_fill",
                "browser_inspect_element",
                "browser_set_viewport",
                "browser_list_ports",
                "browser_reload",
            ]
        );
        assert_eq!(BROWSER_MCP_ALLOWED_TOOLS.len(), 8);
    }

    #[tokio::test]
    async fn browser_list_ports_returns_json_array_without_app_handle() {
        let state = BrowserBridgeState::new();
        let req = json!({
            "jsonrpc": "2.0",
            "id": 99,
            "method": "tools/call",
            "params": {
                "name": "browser_list_ports",
                "arguments": {}
            }
        });
        let resp = handle_mcp_jsonrpc(&state, None, req).await.unwrap();
        assert_eq!(resp["id"], 99);
        assert_eq!(resp["result"]["isError"], false);
        let text = resp["result"]["content"][0]["text"].as_str().unwrap();
        let parsed: Value = serde_json::from_str(text).expect("must be valid JSON array");
        assert!(parsed.is_array());
    }

    #[test]
    fn builds_browser_system_prompt_for_all_modes() {
        let sample_ports: Vec<LocalPortInfo> = (0..10)
            .map(|i| LocalPortInfo {
                port: 3000 + i,
                process: if i == 0 {
                    "node".to_string()
                } else {
                    format!("svc{i}")
                },
                pid: format!("{}", 1000 + i),
                url: format!("http://localhost:{}", 3000 + i),
            })
            .collect();

        // Off mode always returns None
        assert!(build_browser_system_prompt(
            BrowserCheckMode::Off,
            Some("http://localhost:5173/"),
            &sample_ports
        )
        .is_none());

        // Auto mode injects validated preview URL, up to 8 ports, and auto verification guidance
        let auto_prompt = build_browser_system_prompt(
            BrowserCheckMode::Auto,
            Some("http://localhost:5173/dashboard"),
            &sample_ports,
        )
        .expect("Auto mode should return prompt");
        assert!(auto_prompt.contains("http://localhost:5173/dashboard"));
        assert!(auto_prompt.contains(":3000 (node)"));
        assert!(auto_prompt.contains(":3007 (svc7)"));
        assert!(!auto_prompt.contains(":3008 (svc8)"));
        assert!(auto_prompt.contains("browser_navigate"));
        assert!(auto_prompt.contains("browser_snapshot"));
        assert!(auto_prompt.contains("browser_set_viewport(\"mobile\")"));
        assert!(auto_prompt.contains("consoleErrors"));

        // Auto mode with invalid non-localhost URL and empty ports
        let empty_auto = build_browser_system_prompt(
            BrowserCheckMode::Auto,
            Some("https://evil.example.com"),
            &[],
        )
        .expect("Auto mode with empty ports should still return prompt");
        assert!(!empty_auto.contains("evil.example.com"));
        assert!(empty_auto.contains("none detected (call browser_list_ports if you start one)"));

        // Manual mode injects live context and restricts browser tools to explicit user request
        let manual_ports = vec![LocalPortInfo {
            port: 3456,
            process: "python3".to_string(),
            pid: "42".to_string(),
            url: "http://localhost:3456".to_string(),
        }];
        let manual_prompt = build_browser_system_prompt(
            BrowserCheckMode::Manual,
            Some("localhost:3456"),
            &manual_ports,
        )
        .expect("Manual mode should return prompt");
        assert!(manual_prompt.contains("http://localhost:3456/"));
        assert!(manual_prompt.contains(":3456 (python3)"));
        assert!(manual_prompt.contains("ONLY when the user explicitly asks"));
    }

    #[tokio::test]
    async fn browser_navigate_rejects_non_localhost_url() {
        let state = BrowserBridgeState::new();
        let req = json!({
            "jsonrpc": "2.0",
            "id": 42,
            "method": "tools/call",
            "params": {
                "name": "browser_navigate",
                "arguments": {
                    "url": "https://github.com"
                }
            }
        });
        let resp = handle_mcp_jsonrpc(&state, None, req).await.unwrap();
        assert_eq!(resp["id"], 42);
        assert_eq!(resp["result"]["isError"], true);
        let msg = resp["result"]["content"][0]["text"].as_str().unwrap_or("");
        assert!(msg.contains("localhost") || msg.contains("127.0.0.1"));
    }

    #[test]
    fn bearer_auth_rejects_missing_or_wrong_token() {
        let state = BrowserBridgeState::new();
        let valid_header = format!("Bearer {}", state.token);

        assert!(is_bearer_authorized(Some(&valid_header), &state.token));
        assert!(!is_bearer_authorized(None, &state.token));
        assert!(!is_bearer_authorized(Some(""), &state.token));
        assert!(!is_bearer_authorized(Some("Bearer "), &state.token));
        assert!(!is_bearer_authorized(
            Some("Bearer wrong-token"),
            &state.token
        ));
        assert!(!is_bearer_authorized(
            Some(&format!("Basic {}", state.token)),
            &state.token
        ));
    }

    #[tokio::test]
    async fn resolve_request_delivers_result_and_error() {
        let state = BrowserBridgeState::new();
        let rx_ok = state.register_pending("req-1").await;
        state
            .resolve_request("req-1", Some(json!({ "title": "Home" })), None)
            .await;
        assert_eq!(rx_ok.await.unwrap().unwrap(), json!({ "title": "Home" }));

        let rx_err = state.register_pending("req-2").await;
        state
            .resolve_request("req-2", None, Some("Selector not found".to_string()))
            .await;
        assert_eq!(
            rx_err.await.unwrap().unwrap_err(),
            "Selector not found".to_string()
        );
    }

    #[test]
    fn builds_inline_mcp_config_json() {
        let state = BrowserBridgeState::new();
        let raw = state.build_mcp_config_json(43210);
        let parsed: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(parsed["mcpServers"]["codedeck_browser"]["type"], "http");
        assert_eq!(
            parsed["mcpServers"]["codedeck_browser"]["url"],
            "http://127.0.0.1:43210/mcp"
        );
        assert_eq!(
            parsed["mcpServers"]["codedeck_browser"]["headers"]["Authorization"],
            format!("Bearer {}", state.token)
        );
    }

    #[test]
    fn converts_browser_tools_to_anthropic_schemas() {
        let schemas = browser_anthropic_tool_schemas();
        assert_eq!(schemas.len(), 8);
        for schema in &schemas {
            assert!(schema.get("name").and_then(|v| v.as_str()).is_some());
            assert!(schema.get("description").and_then(|v| v.as_str()).is_some());
            assert!(schema.get("input_schema").is_some());
            assert!(schema.get("inputSchema").is_none());
        }
    }
}
