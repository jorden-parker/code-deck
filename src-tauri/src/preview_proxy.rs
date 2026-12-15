use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use reqwest::Method;
use serde::Serialize;
use std::sync::Arc;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Mutex, RwLock};
use url::Url;

use crate::config::{is_loopback_host, validate_localhost_preview_url};
use crate::error::{AppError, AppResult};

const MAX_HEADER_BYTES: usize = 64 * 1024;
const MAX_BODY_BYTES: usize = 16 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PreviewProxyTarget {
    pub proxy_url: String,
    pub nonce: String,
}

#[derive(Clone)]
pub struct PreviewProxyState {
    target_origin: Arc<RwLock<Option<Url>>>,
    port: Arc<Mutex<Option<u16>>>,
    nonce: String,
    client: reqwest::Client,
}

impl Default for PreviewProxyState {
    fn default() -> Self {
        Self::new()
    }
}

impl PreviewProxyState {
    pub fn new() -> Self {
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .build()
            .expect("failed to build preview proxy HTTP client");

        Self {
            target_origin: Arc::new(RwLock::new(None)),
            port: Arc::new(Mutex::new(None)),
            nonce: uuid::Uuid::new_v4().to_string(),
            client,
        }
    }

    pub async fn set_target(&self, target_url: &str) -> AppResult<PreviewProxyTarget> {
        let validated = validate_localhost_preview_url(target_url)?;
        let parsed = Url::parse(&validated)
            .map_err(|_| AppError::BlockedUrl(format!("Invalid preview URL: {target_url}")))?;

        let host = parsed
            .host_str()
            .ok_or_else(|| AppError::BlockedUrl("Missing host".to_string()))?;
        if parsed.scheme() != "http" || !is_loopback_host(host) {
            return Err(AppError::BlockedUrl(
                "Preview proxy is strictly restricted to http://localhost or http://127.0.0.1"
                    .to_string(),
            ));
        }

        let origin_str = parsed.origin().ascii_serialization();
        let origin_url = Url::parse(&origin_str)
            .map_err(|_| AppError::BlockedUrl(format!("Invalid preview origin: {origin_str}")))?;

        let mut path_and_query = parsed.path().to_string();
        if path_and_query.is_empty() {
            path_and_query = "/".to_string();
        }
        if let Some(query) = parsed.query() {
            path_and_query.push('?');
            path_and_query.push_str(query);
        }

        {
            let mut guard = self.target_origin.write().await;
            *guard = Some(origin_url);
        }

        let port = self.ensure_started().await?;

        Ok(PreviewProxyTarget {
            proxy_url: format!("http://127.0.0.1:{port}{path_and_query}"),
            nonce: self.nonce.clone(),
        })
    }

    pub async fn get_proxy_url(&self, target_url: &str) -> AppResult<PreviewProxyTarget> {
        self.set_target(target_url).await
    }

    async fn ensure_started(&self) -> AppResult<u16> {
        let mut guard = self.port.lock().await;
        if let Some(port) = *guard {
            return Ok(port);
        }

        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let port = listener.local_addr()?.port();

        let target_origin = Arc::clone(&self.target_origin);
        let client = self.client.clone();
        let nonce = self.nonce.clone();

        tokio::spawn(async move {
            run_proxy_loop(listener, target_origin, client, nonce).await;
        });

        *guard = Some(port);
        Ok(port)
    }
}

async fn run_proxy_loop(
    listener: TcpListener,
    target_origin: Arc<RwLock<Option<Url>>>,
    client: reqwest::Client,
    nonce: String,
) {
    loop {
        match listener.accept().await {
            Ok((stream, _addr)) => {
                let target_origin = Arc::clone(&target_origin);
                let client = client.clone();
                let nonce = nonce.clone();
                tokio::spawn(async move {
                    let _ = handle_connection(stream, target_origin, client, &nonce).await;
                });
            }
            Err(_) => {
                tokio::time::sleep(std::time::Duration::from_millis(25)).await;
            }
        }
    }
}

struct ParsedHttpRequest {
    method: Method,
    target: String,
    headers: HeaderMap,
    body: Vec<u8>,
}

async fn read_http_request<S: AsyncRead + Unpin>(
    stream: &mut S,
) -> Result<ParsedHttpRequest, (u16, &'static str)> {
    let mut buf = Vec::with_capacity(4096);
    let mut chunk = [0u8; 4096];

    let header_end = loop {
        if let Some(pos) = find_double_crlf(&buf) {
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

    let header_bytes = &buf[..header_end];
    let header_str = std::str::from_utf8(header_bytes).map_err(|_| (400, "Bad Request"))?;
    let mut lines = header_str.split("\r\n");

    let request_line = lines.next().ok_or((400, "Bad Request"))?;
    let mut req_parts = request_line.split_whitespace();
    let method_str = req_parts.next().ok_or((400, "Bad Request"))?;
    let target = req_parts.next().ok_or((400, "Bad Request"))?;
    let version = req_parts.next().ok_or((400, "Bad Request"))?;
    if req_parts.next().is_some() || !version.starts_with("HTTP/1.") {
        return Err((400, "Bad Request"));
    }

    let method = match method_str {
        "GET" => Method::GET,
        "HEAD" => Method::HEAD,
        "POST" => Method::POST,
        "PUT" => Method::PUT,
        "PATCH" => Method::PATCH,
        "DELETE" => Method::DELETE,
        "OPTIONS" => Method::OPTIONS,
        _ => return Err((405, "Method Not Allowed")),
    };

    if !target.starts_with('/') {
        return Err((400, "Bad Request"));
    }

    let mut headers = HeaderMap::new();
    let mut content_length: usize = 0;

    for line in lines {
        if line.is_empty() {
            continue;
        }
        let Some((raw_name, raw_val)) = line.split_once(':') else {
            return Err((400, "Bad Request"));
        };
        let name_str = raw_name.trim();
        let val_str = raw_val.trim();

        if name_str.eq_ignore_ascii_case("content-length") {
            content_length = val_str.parse::<usize>().map_err(|_| (400, "Bad Request"))?;
            if content_length > MAX_BODY_BYTES {
                return Err((413, "Payload Too Large"));
            }
        }

        if is_hop_by_hop_header(name_str)
            || name_str.eq_ignore_ascii_case("host")
            || name_str.eq_ignore_ascii_case("accept-encoding")
            || name_str.eq_ignore_ascii_case("content-length")
        {
            continue;
        }

        if let (Ok(name), Ok(val)) = (
            HeaderName::from_bytes(name_str.as_bytes()),
            HeaderValue::from_str(val_str),
        ) {
            headers.append(name, val);
        }
    }

    let body_start = header_end + 4;
    let mut body = buf[body_start..].to_vec();
    if body.len() > content_length {
        body.truncate(content_length);
    } else if body.len() < content_length {
        let remaining = content_length - body.len();
        let old_len = body.len();
        body.resize(old_len + remaining, 0);
        stream
            .read_exact(&mut body[old_len..])
            .await
            .map_err(|_| (400, "Bad Request"))?;
    }

    Ok(ParsedHttpRequest {
        method,
        target: target.to_string(),
        headers,
        body,
    })
}

async fn handle_connection(
    mut stream: TcpStream,
    target_origin: Arc<RwLock<Option<Url>>>,
    client: reqwest::Client,
    nonce: &str,
) -> std::io::Result<()> {
    let req = match read_http_request(&mut stream).await {
        Ok(req) => req,
        Err((status, reason)) => {
            return write_simple_error(&mut stream, status, reason, reason).await;
        }
    };

    let origin = {
        let guard = target_origin.read().await;
        guard.clone()
    };

    let Some(origin) = origin else {
        return write_simple_error(
            &mut stream,
            503,
            "Service Unavailable",
            "No preview target configured",
        )
        .await;
    };

    let origin_str = origin.origin().ascii_serialization();
    let upstream_str = format!("{origin_str}{}", req.target);
    let Ok(upstream_url) = Url::parse(&upstream_str) else {
        return write_simple_error(&mut stream, 400, "Bad Request", "Invalid target path").await;
    };

    let host_ok = upstream_url.host_str().is_some_and(is_loopback_host);
    if upstream_url.scheme() != "http" || !host_ok {
        return write_simple_error(
            &mut stream,
            403,
            "Forbidden",
            "Blocked non-loopback preview target",
        )
        .await;
    }

    let is_head = req.method == Method::HEAD;
    let mut builder = client.request(req.method, upstream_url);
    builder = builder.headers(req.headers);
    if !req.body.is_empty() {
        builder = builder.body(req.body);
    }

    let resp = match builder.send().await {
        Ok(resp) => resp,
        Err(err) => {
            let msg = format!("Upstream preview request failed: {err}");
            return write_simple_error(&mut stream, 502, "Bad Gateway", &msg).await;
        }
    };

    let status = resp.status();
    let status_code = status.as_u16();
    let reason = status.canonical_reason().unwrap_or("OK");
    let resp_headers = resp.headers().clone();
    let body_bytes = match resp.bytes().await {
        Ok(b) => b.to_vec(),
        Err(err) => {
            let msg = format!("Failed reading upstream response: {err}");
            return write_simple_error(&mut stream, 502, "Bad Gateway", &msg).await;
        }
    };

    let out = build_http_response_bytes(
        status_code,
        reason,
        &resp_headers,
        body_bytes,
        is_head,
        &origin_str,
        nonce,
    );

    stream.write_all(&out).await?;
    stream.shutdown().await
}

fn build_http_response_bytes(
    status_code: u16,
    reason: &str,
    resp_headers: &HeaderMap,
    body_bytes: Vec<u8>,
    is_head: bool,
    origin_str: &str,
    nonce: &str,
) -> Vec<u8> {
    let has_no_body =
        is_head || status_code == 204 || status_code == 304 || (100..200).contains(&status_code);
    let is_html = resp_headers
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(is_html_content_type);

    let final_body = if has_no_body {
        Vec::new()
    } else if is_html {
        let html = String::from_utf8_lossy(&body_bytes);
        inject_inspector_script(&html, nonce).into_bytes()
    } else {
        body_bytes
    };

    let mut out = Vec::with_capacity(1024 + final_body.len());
    out.extend_from_slice(format!("HTTP/1.1 {status_code} {reason}\r\n").as_bytes());

    for (name, value) in resp_headers {
        let name_str = name.as_str();
        if is_hop_by_hop_header(name_str)
            || name_str.eq_ignore_ascii_case("content-length")
            || name_str.eq_ignore_ascii_case("content-encoding")
            || name_str.eq_ignore_ascii_case("x-frame-options")
        {
            continue;
        }

        let Ok(val_str) = value.to_str() else {
            continue;
        };

        if name_str.eq_ignore_ascii_case("content-security-policy") {
            if let Some(filtered_csp) = strip_csp_frame_ancestors(val_str) {
                out.extend_from_slice(
                    format!("content-security-policy: {filtered_csp}\r\n").as_bytes(),
                );
            }
            continue;
        }

        if name_str.eq_ignore_ascii_case("location") {
            let rewritten = rewrite_location_header(val_str, origin_str);
            out.extend_from_slice(format!("location: {rewritten}\r\n").as_bytes());
            continue;
        }

        out.extend_from_slice(format!("{name_str}: {val_str}\r\n").as_bytes());
    }

    if !has_no_body {
        out.extend_from_slice(format!("content-length: {}\r\n", final_body.len()).as_bytes());
    }
    out.extend_from_slice(b"connection: close\r\n\r\n");

    if !has_no_body {
        out.extend_from_slice(&final_body);
    }

    out
}

async fn write_simple_error(
    stream: &mut TcpStream,
    status: u16,
    reason: &str,
    body: &str,
) -> std::io::Result<()> {
    let payload = format!(
        "HTTP/1.1 {status} {reason}\r\ncontent-type: text/plain; charset=utf-8\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
        body.len()
    );
    stream.write_all(payload.as_bytes()).await?;
    stream.shutdown().await
}

fn find_double_crlf(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

fn is_hop_by_hop_header(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "connection"
            | "keep-alive"
            | "proxy-authenticate"
            | "proxy-authorization"
            | "te"
            | "trailers"
            | "transfer-encoding"
            | "upgrade"
    )
}

fn is_html_content_type(content_type: &str) -> bool {
    content_type
        .split(';')
        .next()
        .is_some_and(|mime| mime.trim().eq_ignore_ascii_case("text/html"))
}

fn rewrite_location_header(location: &str, origin_str: &str) -> String {
    if let Some(rest) = location.strip_prefix(origin_str) {
        if rest.is_empty() {
            "/".to_string()
        } else if rest.starts_with('/') || rest.starts_with('?') || rest.starts_with('#') {
            rest.to_string()
        } else {
            location.to_string()
        }
    } else {
        location.to_string()
    }
}

pub fn strip_csp_frame_ancestors(csp: &str) -> Option<String> {
    let kept: Vec<&str> = csp
        .split(';')
        .map(str::trim)
        .filter(|directive| !directive.is_empty())
        .filter(|directive| {
            let name = directive.split_whitespace().next().unwrap_or("");
            !name.eq_ignore_ascii_case("frame-ancestors")
        })
        .collect();

    if kept.is_empty() {
        None
    } else {
        Some(kept.join("; "))
    }
}

pub fn build_inspector_script(nonce: &str) -> String {
    let escaped_nonce = serde_json::to_string(nonce).unwrap_or_else(|_| "\"\"".to_string());
    let script_body = INSPECTOR_SCRIPT_TEMPLATE.replace("__CODEDECK_NONCE__", &escaped_nonce);
    format!(r#"<script data-codedeck-inspector="1">{script_body}</script>"#)
}

pub fn inject_inspector_script(html: &str, nonce: &str) -> String {
    let script = build_inspector_script(nonce);
    let lower = html.to_ascii_lowercase();
    if let Some(idx) = lower.rfind("</body>") {
        let mut out = String::with_capacity(html.len() + script.len() + 1);
        out.push_str(&html[..idx]);
        out.push_str(&script);
        out.push_str(&html[idx..]);
        out
    } else {
        format!("{html}{script}")
    }
}

const INSPECTOR_SCRIPT_TEMPLATE: &str = r##"(() => {
  if (window.__codedeckInspectorLoaded) return;
  window.__codedeckInspectorLoaded = true;

  const NONCE = __CODEDECK_NONCE__;
  const MAX_CONSOLE_ENTRIES = 50;

  let pickerActive = false;
  let hoveredEl = null;
  let prevHtmlCursor = "";
  let pins = [];
  let pinEntries = [];
  let highlightEl = null;
  let highlightTimer = null;
  let rafPending = false;
  const consoleEntries = [];

  let hoverBox = null;
  let tooltip = null;
  let highlightBox = null;
  let pinsRoot = null;

  function formatConsoleArg(arg) {
    if (typeof arg === "string") return arg;
    if (arg instanceof Error) return arg.stack || arg.message || String(arg);
    if (arg === null || typeof arg !== "object") return String(arg);
    try {
      return JSON.stringify(arg);
    } catch (_) {
      return String(arg);
    }
  }

  function recordConsoleEntry(level, message) {
    const entry = {
      level,
      message: String(message || "").slice(0, 1000),
      timestamp: new Date().toISOString(),
    };
    consoleEntries.push(entry);
    if (consoleEntries.length > MAX_CONSOLE_ENTRIES) {
      consoleEntries.shift();
    }
    try {
      window.parent.postMessage(
        {
          type: "codedeck:console",
          nonce: NONCE,
          entry,
        },
        "*"
      );
    } catch (_) {}
  }

  (function installConsoleCapture() {
    if (typeof console === "undefined") return;
    const origError = typeof console.error === "function" ? console.error.bind(console) : null;
    const origWarn = typeof console.warn === "function" ? console.warn.bind(console) : null;

    console.error = function (...args) {
      try {
        recordConsoleEntry("error", args.map(formatConsoleArg).join(" "));
      } catch (_) {}
      if (origError) return origError(...args);
    };

    console.warn = function (...args) {
      try {
        recordConsoleEntry("warn", args.map(formatConsoleArg).join(" "));
      } catch (_) {}
      if (origWarn) return origWarn(...args);
    };

    window.addEventListener("error", (ev) => {
      const base =
        (ev && ev.message) ||
        (ev && ev.error && ev.error.message) ||
        "Uncaught error";
      const loc =
        ev && ev.filename
          ? ` (${ev.filename}:${ev.lineno || 0}:${ev.colno || 0})`
          : "";
      recordConsoleEntry("error", base + loc);
    });

    window.addEventListener("unhandledrejection", (ev) => {
      const reason = ev ? ev.reason : "Unknown rejection";
      recordConsoleEntry("error", "Unhandled rejection: " + formatConsoleArg(reason));
    });
  })();

  function rootContainer() {
    return document.body || document.documentElement;
  }

  function ensureOverlayUi() {
    const parent = rootContainer();
    if (!parent) return false;

    if (!hoverBox) {
      hoverBox = document.createElement("div");
      hoverBox.setAttribute("data-codedeck-ui", "1");
      hoverBox.style.cssText =
        "position:fixed;pointer-events:none;z-index:2147483646;border:2px solid #3291ff;background:rgba(50,145,255,0.12);border-radius:3px;box-sizing:border-box;display:none;";
      parent.appendChild(hoverBox);
    }

    if (!tooltip) {
      tooltip = document.createElement("div");
      tooltip.setAttribute("data-codedeck-ui", "1");
      tooltip.style.cssText =
        "position:fixed;pointer-events:none;z-index:2147483647;background:rgba(15,23,42,0.94);color:#f8fafc;font:500 11px/1.3 ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;padding:3px 7px;border-radius:4px;border:1px solid rgba(148,163,184,0.35);box-shadow:0 4px 12px rgba(0,0,0,0.35);white-space:nowrap;max-width:360px;overflow:hidden;text-overflow:ellipsis;display:none;";
      parent.appendChild(tooltip);
    }

    if (!highlightBox) {
      highlightBox = document.createElement("div");
      highlightBox.setAttribute("data-codedeck-ui", "1");
      highlightBox.style.cssText =
        "position:fixed;pointer-events:none;z-index:2147483645;border:2px solid #3291ff;background:rgba(50,145,255,0.16);border-radius:4px;box-shadow:0 0 0 4px rgba(50,145,255,0.22);box-sizing:border-box;transition:opacity 160ms ease;display:none;";
      parent.appendChild(highlightBox);
    }

    if (!pinsRoot) {
      pinsRoot = document.createElement("div");
      pinsRoot.setAttribute("data-codedeck-ui", "1");
      pinsRoot.style.cssText =
        "position:fixed;inset:0;pointer-events:none;z-index:2147483647;";
      parent.appendChild(pinsRoot);
    }

    return true;
  }

  function isInspectorNode(node) {
    return node instanceof Element && Boolean(node.closest('[data-codedeck-ui="1"]'));
  }

  function cssEscape(value) {
    if (window.CSS && typeof window.CSS.escape === "function") {
      return window.CSS.escape(value);
    }
    return String(value).replace(/([^\w-])/g, "\\$1");
  }

  function safeQueryAll(selector) {
    try {
      return document.querySelectorAll(selector);
    } catch (_) {
      return [];
    }
  }

  function safeQueryOne(selector) {
    try {
      return document.querySelector(selector);
    } catch (_) {
      return null;
    }
  }

  function getClassList(el) {
    const raw =
      typeof el.className === "string"
        ? el.className
        : (el.getAttribute && el.getAttribute("class")) || "";
    return raw.trim().split(/\s+/).filter(Boolean);
  }

  function buildSelector(el) {
    if (!(el instanceof Element)) return "";
    if (el === document.documentElement) return "html";
    if (el === document.body) return "body";

    if (el.id) {
      const idSel = "#" + cssEscape(el.id);
      if (safeQueryAll(idSel).length === 1) return idSel;
    }

    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1 && cur !== document.documentElement) {
      if (cur === document.body) {
        parts.unshift("body");
        break;
      }

      if (cur.id) {
        const idSel = "#" + cssEscape(cur.id);
        if (safeQueryAll(idSel).length === 1) {
          parts.unshift(idSel);
          break;
        }
      }

      const tag = cur.tagName.toLowerCase();
      let part = tag;

      const testId = cur.getAttribute("data-testid");
      if (testId) {
        part += `[data-testid="${testId.replace(/"/g, '\\"')}"]`;
      } else {
        const classes = getClassList(cur).slice(0, 2);
        if (classes.length > 0) {
          part += classes.map((c) => "." + cssEscape(c)).join("");
        }
      }

      const parent = cur.parentElement;
      if (parent) {
        const siblingsSameTag = Array.from(parent.children).filter(
          (child) => child.tagName === cur.tagName
        );
        if (siblingsSameTag.length > 1) {
          const idx = siblingsSameTag.indexOf(cur) + 1;
          part += `:nth-of-type(${idx})`;
        }
      }

      parts.unshift(part);
      const candidate = parts.join(" > ");
      const matches = safeQueryAll(candidate);
      if (matches.length === 1 && matches[0] === el) {
        return candidate;
      }

      cur = parent;
    }

    return parts.join(" > ") || el.tagName.toLowerCase();
  }

  function formatTooltipLabel(el, rect) {
    let label = el.tagName.toLowerCase();
    if (el.id) label += "#" + el.id;
    const classes = getClassList(el).slice(0, 2);
    if (classes.length > 0) label += "." + classes.join(".");
    label += " \u00b7 " + Math.round(rect.width) + "\u00d7" + Math.round(rect.height);
    return label;
  }

  function positionHoverUi(el, clientX, clientY) {
    if (!ensureOverlayUi() || !el) return;
    const rect = el.getBoundingClientRect();
    hoverBox.style.display = "block";
    hoverBox.style.left = rect.left + "px";
    hoverBox.style.top = rect.top + "px";
    hoverBox.style.width = rect.width + "px";
    hoverBox.style.height = rect.height + "px";

    tooltip.textContent = formatTooltipLabel(el, rect);
    tooltip.style.display = "block";

    const tipRect = tooltip.getBoundingClientRect();
    const xBase = typeof clientX === "number" ? clientX + 12 : rect.left;
    const yBase = typeof clientY === "number" ? clientY + 14 : rect.top - tipRect.height - 6;
    const left = Math.max(6, Math.min(window.innerWidth - tipRect.width - 6, xBase));
    let top = yBase;
    if (top + tipRect.height > window.innerHeight - 6) {
      top = Math.max(6, (typeof clientY === "number" ? clientY - tipRect.height - 10 : rect.bottom + 6));
    }
    tooltip.style.left = left + "px";
    tooltip.style.top = Math.max(6, top) + "px";
  }

  function hideHoverUi() {
    if (hoverBox) hoverBox.style.display = "none";
    if (tooltip) tooltip.style.display = "none";
    hoveredEl = null;
  }

  function setPickerActive(active) {
    const next = Boolean(active);
    if (next === pickerActive) return;
    pickerActive = next;
    if (pickerActive) {
      ensureOverlayUi();
      prevHtmlCursor = document.documentElement.style.cursor || "";
      document.documentElement.style.cursor = "crosshair";
    } else {
      document.documentElement.style.cursor = prevHtmlCursor;
      hideHoverUi();
    }
  }

  function extractElementPayload(el) {
    const rect = el.getBoundingClientRect();
    const cs = window.getComputedStyle(el);
    const rawClass =
      typeof el.className === "string"
        ? el.className
        : (el.getAttribute && el.getAttribute("class")) || "";
    const text = (el.innerText || el.textContent || "")
      .trim()
      .replace(/\s+/g, " ")
      .slice(0, 160);
    const htmlSnippet = (el.outerHTML || "").slice(0, 600);

    return {
      selector: buildSelector(el),
      tagName: el.tagName.toLowerCase(),
      id: el.id || "",
      className: rawClass.trim(),
      text,
      htmlSnippet,
      rect: {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      },
      styles: {
        color: cs.color || "",
        backgroundColor: cs.backgroundColor || "",
        fontSize: cs.fontSize || "",
        padding: cs.padding || "",
        display: cs.display || "",
      },
      pathname: window.location.pathname + window.location.search,
    };
  }

  function isVisibleElement(el) {
    if (!(el instanceof Element) || isInspectorNode(el)) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const cs = window.getComputedStyle(el);
    return cs.display !== "none" && cs.visibility !== "hidden" && cs.opacity !== "0";
  }

  function cleanElementText(el, maxLen) {
    return (el.innerText || el.textContent || "")
      .trim()
      .replace(/\s+/g, " ")
      .slice(0, maxLen);
  }

  function getInteractiveLabel(el) {
    const raw =
      el.innerText ||
      el.textContent ||
      (typeof el.value === "string" ? el.value : "") ||
      el.getAttribute("aria-label") ||
      el.getAttribute("placeholder") ||
      el.getAttribute("title") ||
      "";
    return String(raw).trim().replace(/\s+/g, " ").slice(0, 120);
  }

  function buildSnapshot() {
    const docEl = document.documentElement;
    const scrollWidth = docEl ? docEl.scrollWidth : 0;
    const clientWidth = docEl ? docEl.clientWidth : 0;

    const brokenImages = Array.from(document.querySelectorAll("img"))
      .filter((img) => !isInspectorNode(img) && (!img.complete || img.naturalWidth === 0))
      .slice(0, 30)
      .map((img) => ({
        selector: buildSelector(img),
        src: img.currentSrc || img.getAttribute("src") || "",
        alt: img.getAttribute("alt") || "",
      }));

    const headings = Array.from(document.querySelectorAll("h1, h2, h3, h4, h5, h6"))
      .filter((h) => isVisibleElement(h))
      .slice(0, 30)
      .map((h) => ({
        tag: h.tagName.toLowerCase(),
        text: cleanElementText(h, 140),
        selector: buildSelector(h),
      }));

    const interactiveElements = Array.from(
      document.querySelectorAll(
        'button, a[href], input:not([type="hidden"]), select, textarea, [role="button"], [role="link"]'
      )
    )
      .filter((el) => isVisibleElement(el))
      .slice(0, 60)
      .map((el) => {
        const rect = el.getBoundingClientRect();
        return {
          selector: buildSelector(el),
          tag: el.tagName.toLowerCase(),
          role: el.getAttribute("role") || "",
          text: getInteractiveLabel(el),
          disabled: Boolean(el.disabled || el.getAttribute("aria-disabled") === "true"),
          rect: {
            x: Math.round(rect.x),
            y: Math.round(rect.y),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
          },
        };
      });

    return {
      url: location.href,
      pathname: location.pathname + location.search,
      title: document.title,
      viewport: {
        width: window.innerWidth,
        height: window.innerHeight,
      },
      scrollWidth,
      clientWidth,
      hasHorizontalOverflow: scrollWidth > window.innerWidth + 1,
      brokenImages,
      consoleErrors: consoleEntries.filter((e) => e.level === "error"),
      consoleWarnings: consoleEntries.filter((e) => e.level === "warn"),
      headings,
      interactiveElements,
      textPreview: document.body ? document.body.innerText.trim().slice(0, 3000) : "",
    };
  }

  function setNativeValue(el, value) {
    const proto =
      el instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : el instanceof HTMLSelectElement
        ? HTMLSelectElement.prototype
        : el instanceof HTMLInputElement
        ? HTMLInputElement.prototype
        : Object.getPrototypeOf(el);
    const descriptor = proto ? Object.getOwnPropertyDescriptor(proto, "value") : null;
    if (descriptor && typeof descriptor.set === "function") {
      descriptor.set.call(el, value);
    } else {
      el.value = value;
    }
  }

  function postActResult(requestId, payload) {
    window.parent.postMessage(
      Object.assign(
        {
          type: "codedeck:act-result",
          nonce: NONCE,
          requestId,
        },
        payload
      ),
      "*"
    );
  }

  function handleActMessage(data) {
    const requestId = data.requestId;
    const action = data.action;
    const selector = typeof data.selector === "string" ? data.selector : "";
    const el = selector ? safeQueryOne(selector) : null;

    if (!el) {
      postActResult(requestId, {
        ok: false,
        error: selector
          ? "Element not found for selector: " + selector
          : "Missing CSS selector",
      });
      return;
    }

    if (action === "click") {
      try {
        el.scrollIntoView({ behavior: "instant", block: "center", inline: "nearest" });
      } catch (_) {
        try {
          el.scrollIntoView({ block: "center", inline: "nearest" });
        } catch (_) {}
      }
      if (typeof el.click === "function") {
        el.click();
      } else {
        el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      }
      setTimeout(() => {
        postActResult(requestId, { ok: true, snapshot: buildSnapshot() });
      }, 120);
      return;
    }

    if (action === "fill") {
      const nextValue = typeof data.value === "string" ? data.value : String(data.value ?? "");
      if (typeof el.focus === "function") {
        el.focus();
      }
      setNativeValue(el, nextValue);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      setTimeout(() => {
        postActResult(requestId, { ok: true, snapshot: buildSnapshot() });
      }, 80);
      return;
    }

    if (action === "query") {
      postActResult(requestId, { ok: true, element: extractElementPayload(el) });
      return;
    }

    postActResult(requestId, { ok: false, error: "Unsupported action: " + String(action) });
  }

  function renderPins() {
    if (!ensureOverlayUi()) return;
    pinsRoot.innerHTML = "";
    pinEntries = [];

    for (const pin of pins) {
      if (!pin || typeof pin.selector !== "string") continue;
      const badge = document.createElement("button");
      badge.type = "button";
      badge.setAttribute("data-codedeck-ui", "1");
      badge.textContent = String(pin.index);
      if (pin.comment) {
        badge.title = String(pin.comment);
      }
      badge.style.cssText =
        "position:fixed;pointer-events:auto;width:22px;height:22px;border-radius:9999px;background:#3291ff;color:#ffffff;border:2px solid #ffffff;box-shadow:0 2px 8px rgba(0,0,0,0.35);font:600 11px/1 system-ui,-apple-system,sans-serif;display:none;align-items:center;justify-content:center;padding:0;margin:0;cursor:pointer;";

      badge.addEventListener(
        "click",
        (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          window.parent.postMessage(
            {
              type: "codedeck:pin-clicked",
              nonce: NONCE,
              index: pin.index,
            },
            "*"
          );
        },
        true
      );

      pinsRoot.appendChild(badge);
      pinEntries.push({ pin, badge });
    }

    repositionPins();
  }

  function repositionPins() {
    for (const entry of pinEntries) {
      const target = safeQueryOne(entry.pin.selector);
      if (!target) {
        entry.badge.style.display = "none";
        continue;
      }
      const rect = target.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) {
        entry.badge.style.display = "none";
        continue;
      }
      const left = Math.min(window.innerWidth - 26, Math.max(4, rect.right - 11));
      const top = Math.min(window.innerHeight - 26, Math.max(4, rect.top - 11));
      entry.badge.style.display = "flex";
      entry.badge.style.left = left + "px";
      entry.badge.style.top = top + "px";
    }
  }

  function updateHighlightPosition() {
    if (!highlightBox || !highlightEl) return;
    const rect = highlightEl.getBoundingClientRect();
    highlightBox.style.left = rect.left + "px";
    highlightBox.style.top = rect.top + "px";
    highlightBox.style.width = rect.width + "px";
    highlightBox.style.height = rect.height + "px";
  }

  function clearHighlight() {
    if (highlightTimer) {
      clearTimeout(highlightTimer);
      highlightTimer = null;
    }
    highlightEl = null;
    if (highlightBox) {
      highlightBox.style.display = "none";
    }
  }

  function highlightSelector(selector) {
    clearHighlight();
    if (!selector || !ensureOverlayUi()) return;
    const el = safeQueryOne(selector);
    if (!el) return;

    highlightEl = el;
    el.scrollIntoView({ behavior: "smooth", block: "center", inline: "nearest" });
    highlightBox.style.opacity = "1";
    highlightBox.style.display = "block";
    updateHighlightPosition();

    let frames = 0;
    function syncFrames() {
      if (!highlightEl || frames > 30) return;
      frames += 1;
      updateHighlightPosition();
      requestAnimationFrame(syncFrames);
    }
    requestAnimationFrame(syncFrames);

    highlightTimer = setTimeout(() => {
      if (highlightBox) {
        highlightBox.style.opacity = "0";
        setTimeout(() => {
          if (!highlightEl) return;
          clearHighlight();
        }, 180);
      }
    }, 1600);
  }

  function scheduleViewportReposition() {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(() => {
      rafPending = false;
      repositionPins();
      if (pickerActive && hoveredEl && hoveredEl.isConnected) {
        positionHoverUi(hoveredEl);
      }
      if (highlightEl && highlightEl.isConnected) {
        updateHighlightPosition();
      }
    });
  }

  document.addEventListener(
    "mousemove",
    (e) => {
      if (!pickerActive) return;
      const target = e.target;
      if (!(target instanceof Element) || isInspectorNode(target)) return;
      hoveredEl = target;
      positionHoverUi(target, e.clientX, e.clientY);
    },
    true
  );

  document.addEventListener(
    "click",
    (e) => {
      if (!pickerActive) return;
      if (isInspectorNode(e.target)) return;
      e.preventDefault();
      e.stopPropagation();
      if (typeof e.stopImmediatePropagation === "function") {
        e.stopImmediatePropagation();
      }
      const target = e.target instanceof Element ? e.target : hoveredEl;
      if (!target) return;
      const element = extractElementPayload(target);
      window.parent.postMessage(
        {
          type: "codedeck:element-picked",
          nonce: NONCE,
          element,
        },
        "*"
      );
    },
    true
  );

  document.addEventListener(
    "keydown",
    (e) => {
      if (!pickerActive) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setPickerActive(false);
        window.parent.postMessage(
          {
            type: "codedeck:picker-cancelled",
            nonce: NONCE,
          },
          "*"
        );
      }
    },
    true
  );

  window.addEventListener("scroll", scheduleViewportReposition, true);
  window.addEventListener("resize", scheduleViewportReposition);

  window.addEventListener("message", (e) => {
    if (!e.data || e.data.nonce !== NONCE) return;
    switch (e.data.type) {
      case "codedeck:picker":
        setPickerActive(Boolean(e.data.active));
        break;
      case "codedeck:pins":
        pins = Array.isArray(e.data.pins) ? e.data.pins : [];
        renderPins();
        break;
      case "codedeck:highlight":
        highlightSelector(e.data.selector || null);
        break;
      case "codedeck:inspect":
        window.parent.postMessage(
          {
            type: "codedeck:inspect-result",
            nonce: NONCE,
            requestId: e.data.requestId,
            snapshot: buildSnapshot(),
          },
          "*"
        );
        break;
      case "codedeck:act":
        handleActMessage(e.data);
        break;
    }
  });
})();"##;

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn rejects_non_localhost_urls() {
        let state = PreviewProxyState::new();
        assert!(state.get_proxy_url("https://github.com").await.is_err());
        assert!(state
            .get_proxy_url("http://192.168.1.5:3000")
            .await
            .is_err());
        assert!(state.get_proxy_url("https://localhost:3000").await.is_err());
    }

    #[test]
    fn injects_script_before_closing_body_and_falls_back_to_append() {
        let nonce = "test-nonce-123";
        let html_with_body = "<html><body><h1>Hello</h1></body></html>";
        let injected = inject_inspector_script(html_with_body, nonce);
        assert!(injected.contains(r#"<script data-codedeck-inspector="1">"#));
        assert!(injected.contains(r#"const NONCE = "test-nonce-123";"#));
        let script_idx = injected
            .find(r#"<script data-codedeck-inspector="1">"#)
            .unwrap();
        let body_close_idx = injected.find("</body>").unwrap();
        assert!(script_idx < body_close_idx);
        assert!(injected.ends_with("</body></html>"));

        let html_upper_body = "<html><BODY><p>Hi</p></BODY></html>";
        let injected_upper = inject_inspector_script(html_upper_body, nonce);
        let upper_script_idx = injected_upper
            .find(r#"<script data-codedeck-inspector="1">"#)
            .unwrap();
        let upper_body_close_idx = injected_upper.find("</BODY>").unwrap();
        assert!(upper_script_idx < upper_body_close_idx);

        let html_no_body = "<div>Fragment</div>";
        let appended = inject_inspector_script(html_no_body, nonce);
        assert!(appended.starts_with("<div>Fragment</div><script data-codedeck-inspector=\"1\">"));
        assert!(appended.ends_with("</script>"));
    }

    #[test]
    fn strips_frame_ancestors_from_csp() {
        assert_eq!(
            strip_csp_frame_ancestors("default-src 'self'; frame-ancestors 'none'; img-src *"),
            Some("default-src 'self'; img-src *".to_string())
        );
        assert_eq!(strip_csp_frame_ancestors("frame-ancestors 'self'"), None);
        assert_eq!(
            strip_csp_frame_ancestors("FRAME-ANCESTORS https://example.com; script-src 'self'"),
            Some("script-src 'self'".to_string())
        );
    }

    #[tokio::test]
    async fn builds_response_stripping_framing_headers_and_injecting_inspector_script() {
        let mut headers = HeaderMap::new();
        headers.insert(
            reqwest::header::CONTENT_TYPE,
            HeaderValue::from_static("text/html; charset=utf-8"),
        );
        headers.insert(
            HeaderName::from_static("x-frame-options"),
            HeaderValue::from_static("DENY"),
        );
        headers.insert(
            HeaderName::from_static("content-security-policy"),
            HeaderValue::from_static("default-src 'self'; frame-ancestors 'none'"),
        );
        headers.insert(
            reqwest::header::LOCATION,
            HeaderValue::from_static("http://127.0.0.1:5173/dashboard?tab=1"),
        );

        let body = b"<html><body><main id=\"app\">Hi</main></body></html>".to_vec();
        let raw = build_http_response_bytes(
            200,
            "OK",
            &headers,
            body,
            false,
            "http://127.0.0.1:5173",
            "nonce-abc",
        );

        let text = String::from_utf8(raw).unwrap();
        let (head, resp_body) = text.split_once("\r\n\r\n").unwrap();
        let lower_head = head.to_ascii_lowercase();
        assert!(head.starts_with("HTTP/1.1 200 OK\r\n"));
        assert!(!lower_head.contains("x-frame-options"));
        assert!(lower_head.contains("content-security-policy: default-src 'self'\r\n"));
        assert!(!lower_head.contains("frame-ancestors"));
        assert!(lower_head.contains("location: /dashboard?tab=1\r\n"));
        assert!(lower_head.contains(&format!("content-length: {}\r\n", resp_body.len())));
        assert!(resp_body.contains(r#"<script data-codedeck-inspector="1">"#));
        assert!(resp_body.contains(r#"const NONCE = "nonce-abc";"#));
        assert!(resp_body.contains("codedeck:console"));
        assert!(resp_body.contains("codedeck:inspect-result"));
        assert!(resp_body.contains("codedeck:act-result"));
        assert!(resp_body.contains("buildSnapshot"));
        assert!(resp_body.contains("<main id=\"app\">Hi</main>"));
    }

    #[tokio::test]
    async fn parses_http_request_with_body_and_filters_hop_by_hop_headers() {
        let raw_req = b"POST /api/save?x=1 HTTP/1.1\r\nHost: 127.0.0.1:9999\r\nAccept-Encoding: gzip, br\r\nConnection: keep-alive\r\nContent-Type: application/json\r\nContent-Length: 11\r\n\r\n{\"ok\":true}";
        let mut cursor = std::io::Cursor::new(&raw_req[..]);
        let parsed = read_http_request(&mut cursor).await.unwrap();
        assert_eq!(parsed.method, Method::POST);
        assert_eq!(parsed.target, "/api/save?x=1");
        assert!(parsed.headers.get("host").is_none());
        assert!(parsed.headers.get("accept-encoding").is_none());
        assert!(parsed.headers.get("connection").is_none());
        assert_eq!(
            parsed
                .headers
                .get("content-type")
                .and_then(|v| v.to_str().ok()),
            Some("application/json")
        );
        assert_eq!(parsed.body, br#"{"ok":true}"#);
    }
}
