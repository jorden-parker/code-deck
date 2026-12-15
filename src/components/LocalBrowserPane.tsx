import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  Crosshair,
  ExternalLink,
  Globe,
  Monitor,
  RefreshCw,
  RotateCw,
  Send,
  Smartphone,
  Tablet,
  Trash2,
  X,
} from "lucide-react";
import {
  createRunId,
  discoverLocalPorts,
  formatError,
  getPreviewProxyUrl,
  openExternalUrl,
  validatePreviewUrl,
} from "../api";
import type { ElementComment, LocalPortInfo, PickedElement } from "../types";
import { formatElementCommentsForAgent } from "../utils/inspector";

type ViewportMode = "full" | "tablet" | "mobile";

interface LocalBrowserPaneProps {
  onSendToAgent?: (prompt: string, autoSend?: boolean) => void;
}

function isPickedElement(value: unknown): value is PickedElement {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<PickedElement>;
  return (
    typeof candidate.selector === "string" &&
    typeof candidate.tagName === "string" &&
    typeof candidate.rect === "object" &&
    candidate.rect !== null
  );
}

export function LocalBrowserPane({ onSendToAgent }: LocalBrowserPaneProps) {
  const [ports, setPorts] = useState<LocalPortInfo[]>([]);
  const [discovering, setDiscovering] = useState(false);
  const [rawUrl, setRawUrl] = useState("http://localhost:3000");
  const [activeUrl, setActiveUrl] = useState<string | null>(null);
  const [iframeSrc, setIframeSrc] = useState<string | null>(null);
  const [proxyNonce, setProxyNonce] = useState<string | null>(null);
  const [urlError, setUrlError] = useState<string | null>(null);
  const [viewport, setViewport] = useState<ViewportMode>("full");
  const [reloadNonce, setReloadNonce] = useState(0);

  const [picking, setPicking] = useState(false);
  const [pendingElement, setPendingElement] = useState<PickedElement | null>(null);
  const [draftComment, setDraftComment] = useState("");
  const [comments, setComments] = useState<ElementComment[]>([]);
  const [activePinCommentId, setActivePinCommentId] = useState<string | null>(null);

  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const commentInputRef = useRef<HTMLTextAreaElement | null>(null);
  const commentCardRefs = useRef<Map<string, HTMLLIElement>>(new Map());

  const urlInputId = useId();
  const urlErrorId = useId();
  const commentInputId = useId();

  const refreshPorts = useCallback(async () => {
    setDiscovering(true);
    try {
      const discovered = await discoverLocalPorts();
      setPorts(discovered);
    } catch {
      setPorts([]);
    } finally {
      setDiscovering(false);
    }
  }, []);

  useEffect(() => {
    void refreshPorts();
  }, [refreshPorts]);

  const postToIframe = useCallback(
    (payload: Record<string, unknown>) => {
      const targetWindow = iframeRef.current?.contentWindow;
      if (!targetWindow || !proxyNonce) return;
      targetWindow.postMessage(payload, "*");
    },
    [proxyNonce],
  );

  const syncIframeState = useCallback(() => {
    if (!proxyNonce) return;
    postToIframe({ type: "codedeck:picker", nonce: proxyNonce, active: picking });
    postToIframe({
      type: "codedeck:pins",
      nonce: proxyNonce,
      pins: comments.map((item, idx) => ({
        index: idx + 1,
        selector: item.element.selector,
        comment: item.comment,
      })),
    });
  }, [comments, picking, postToIframe, proxyNonce]);

  useEffect(() => {
    if (!proxyNonce) return;
    postToIframe({ type: "codedeck:picker", nonce: proxyNonce, active: picking });
  }, [picking, postToIframe, proxyNonce]);

  useEffect(() => {
    if (!proxyNonce) return;
    postToIframe({
      type: "codedeck:pins",
      nonce: proxyNonce,
      pins: comments.map((item, idx) => ({
        index: idx + 1,
        selector: item.element.selector,
        comment: item.comment,
      })),
    });
  }, [comments, postToIframe, proxyNonce]);

  useEffect(() => {
    if (!pendingElement) return;
    const id = window.requestAnimationFrame(() => {
      commentInputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(id);
  }, [pendingElement]);

  useEffect(() => {
    const handleWindowMessage = (event: MessageEvent) => {
      if (!proxyNonce) return;
      const data = event.data as Record<string, unknown> | null;
      if (!data || typeof data !== "object") return;
      if (data.nonce !== proxyNonce) return;
      if (
        event.source &&
        iframeRef.current?.contentWindow &&
        event.source !== iframeRef.current.contentWindow
      ) {
        return;
      }

      if (data.type === "codedeck:element-picked" && isPickedElement(data.element)) {
        setPicking(false);
        setPendingElement(data.element);
        setDraftComment("");
        setActivePinCommentId(null);
      } else if (data.type === "codedeck:picker-cancelled") {
        setPicking(false);
      } else if (data.type === "codedeck:pin-clicked") {
        const index = Number(data.index);
        if (!Number.isInteger(index) || index < 1 || index > comments.length) return;
        const target = comments[index - 1];
        if (!target) return;
        setActivePinCommentId(target.id);
        const cardEl = commentCardRefs.current.get(target.id);
        cardEl?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
      }
    };

    window.addEventListener("message", handleWindowMessage);
    return () => window.removeEventListener("message", handleWindowMessage);
  }, [comments, proxyNonce]);

  useEffect(() => {
    if (!picking && !pendingElement) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      if (pendingElement) {
        setPendingElement(null);
        setDraftComment("");
      } else if (picking) {
        setPicking(false);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [pendingElement, picking]);

  const navigateTo = async (candidate: string) => {
    setUrlError(null);
    try {
      const validated = await validatePreviewUrl(candidate);
      let nextIframeSrc = validated;
      let nextNonce: string | null = null;
      try {
        const proxy = await getPreviewProxyUrl(validated);
        if (proxy?.proxyUrl) {
          nextIframeSrc = proxy.proxyUrl;
          nextNonce = proxy.nonce;
        }
      } catch {
        nextIframeSrc = validated;
        nextNonce = null;
      }

      setRawUrl(validated);
      setActiveUrl(validated);
      setIframeSrc(nextIframeSrc);
      setProxyNonce(nextNonce);
      setPicking(false);
      setPendingElement(null);
      setDraftComment("");
      setReloadNonce((n) => n + 1);
    } catch (err) {
      setUrlError(formatError(err));
    }
  };

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    void navigateTo(rawUrl);
  };

  const handlePinComment = () => {
    if (!pendingElement) return;
    const trimmed = draftComment.trim();
    if (!trimmed) return;

    const entry: ElementComment = {
      id: createRunId(),
      element: pendingElement,
      comment: trimmed,
      createdAt: new Date().toISOString(),
    };
    setComments((prev) => [...prev, entry]);
    setPendingElement(null);
    setDraftComment("");
    setActivePinCommentId(entry.id);
  };

  const handleSendNow = () => {
    if (!pendingElement) return;
    const trimmed = draftComment.trim();
    if (!trimmed) return;

    const single: ElementComment = {
      id: createRunId(),
      element: pendingElement,
      comment: trimmed,
      createdAt: new Date().toISOString(),
    };
    const prompt = formatElementCommentsForAgent(activeUrl ?? rawUrl, [single]);
    onSendToAgent?.(prompt, true);
    setPendingElement(null);
    setDraftComment("");
  };

  const handleSendAllToAgent = () => {
    if (comments.length === 0) return;
    const prompt = formatElementCommentsForAgent(activeUrl ?? rawUrl, comments);
    onSendToAgent?.(prompt, true);
  };

  const handleHighlightSelector = (selector: string | null) => {
    if (!proxyNonce) return;
    postToIframe({ type: "codedeck:highlight", nonce: proxyNonce, selector });
  };

  const removeComment = (id: string) => {
    setComments((prev) => prev.filter((item) => item.id !== id));
    if (activePinCommentId === id) {
      setActivePinCommentId(null);
    }
    handleHighlightSelector(null);
  };

  const clearComments = () => {
    setComments([]);
    setActivePinCommentId(null);
    handleHighlightSelector(null);
  };

  return (
    <section className="panel preview-pane" aria-label="Localhost browser preview">
      <header className="panel-header">
        <div className="panel-title-row">
          <Globe size={15} aria-hidden="true" />
          <h2 className="panel-title">Localhost Preview</h2>
        </div>

        <div className="panel-header-actions">
          <div className="segmented-control" role="group" aria-label="Preview viewport width">
            <button
              type="button"
              className="seg-btn"
              aria-pressed={viewport === "full"}
              onClick={() => setViewport("full")}
            >
              <Monitor size={13} aria-hidden="true" />
              Full
            </button>
            <button
              type="button"
              className="seg-btn"
              aria-pressed={viewport === "tablet"}
              onClick={() => setViewport("tablet")}
            >
              <Tablet size={13} aria-hidden="true" />
              768px
            </button>
            <button
              type="button"
              className="seg-btn"
              aria-pressed={viewport === "mobile"}
              onClick={() => setViewport("mobile")}
            >
              <Smartphone size={13} aria-hidden="true" />
              390px
            </button>
          </div>

          <button
            type="button"
            className={`btn btn-xs preview-pick-btn ${picking ? "is-picking btn-primary" : "btn-ghost"}`}
            aria-pressed={picking}
            onClick={() => setPicking((prev) => !prev)}
            disabled={!activeUrl}
            title="Pick an element in the preview to comment on"
          >
            <Crosshair size={13} aria-hidden="true" />
            Pick Element
          </button>

          <button
            type="button"
            className="btn btn-ghost btn-xs"
            aria-label="Reload preview"
            title="Reload preview"
            onClick={() => setReloadNonce((n) => n + 1)}
            disabled={!activeUrl}
          >
            <RotateCw size={13} aria-hidden="true" />
            Reload
          </button>

          <button
            type="button"
            className="btn btn-ghost btn-xs"
            aria-label="Open in System Browser"
            title="Open in System Browser"
            onClick={() => {
              if (activeUrl) void openExternalUrl(activeUrl);
            }}
            disabled={!activeUrl}
          >
            <ExternalLink size={13} aria-hidden="true" />
            Open
          </button>
        </div>
      </header>

      <div className="preview-controls">
        <div className="ports-bar">
          <span className="ports-label">Local ports:</span>
          {ports.length === 0 ? (
            <span className="muted-text">No dev servers detected</span>
          ) : (
            <div className="ports-pills">
              {ports.map((item) => (
                <button
                  key={`${item.port}-${item.pid}`}
                  type="button"
                  className={`pill-btn ${activeUrl?.startsWith(item.url) ? "is-highlighted" : ""}`}
                  onClick={() => void navigateTo(item.url)}
                >
                  :{item.port} ({item.process})
                </button>
              ))}
            </div>
          )}
          <button
            type="button"
            className="icon-btn"
            aria-label="Refresh local ports"
            onClick={() => void refreshPorts()}
            disabled={discovering}
          >
            <RefreshCw size={13} aria-hidden="true" />
          </button>
        </div>

        <form className="preview-url-form" onSubmit={handleSubmit}>
          <label htmlFor={urlInputId} className="visually-hidden">
            Localhost Preview URL
          </label>
          <input
            id={urlInputId}
            type="text"
            value={rawUrl}
            onChange={(e) => setRawUrl(e.target.value)}
            aria-invalid={Boolean(urlError)}
            aria-describedby={urlError ? urlErrorId : undefined}
            placeholder="http://localhost:5173"
          />
          <button type="submit" className="btn btn-primary btn-sm">
            Go
          </button>
        </form>

        {urlError && (
          <p id={urlErrorId} className="inline-error" role="alert">
            {urlError}
          </p>
        )}

        {picking && (
          <div className="preview-picker-hint" role="status">
            <Crosshair size={12} aria-hidden="true" />
            <span>Click any element to comment · Esc to cancel</span>
            <button
              type="button"
              className="btn btn-ghost btn-xs ml-auto"
              onClick={() => setPicking(false)}
            >
              Cancel
            </button>
          </div>
        )}
      </div>

      {pendingElement && (
        <div className="element-comment-composer" aria-label="Element comment composer">
          <div className="element-composer-meta">
            <span className="badge badge-accent element-tag-badge">
              {`<${pendingElement.tagName}${pendingElement.id ? `#${pendingElement.id}` : ""}>`}
            </span>
            <code className="element-composer-selector" title={pendingElement.selector}>
              {pendingElement.selector}
            </code>
            <span className="element-composer-size">
              {pendingElement.rect.width}×{pendingElement.rect.height}
            </span>
          </div>

          {pendingElement.text && (
            <p className="element-composer-preview" title={pendingElement.text}>
              “{pendingElement.text}”
            </p>
          )}

          <label htmlFor={commentInputId} className="visually-hidden">
            Element feedback comment
          </label>
          <textarea
            id={commentInputId}
            ref={commentInputRef}
            rows={2}
            value={draftComment}
            onChange={(e) => setDraftComment(e.target.value)}
            placeholder="Leave feedback or requested change on this element..."
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && draftComment.trim()) {
                e.preventDefault();
                handlePinComment();
              }
            }}
          />

          <div className="element-composer-footer">
            <span className="muted-text">Cmd/Ctrl+Enter to pin</span>
            <div className="element-composer-actions">
              <button
                type="button"
                className="btn btn-ghost btn-xs"
                onClick={() => {
                  setPendingElement(null);
                  setDraftComment("");
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-xs"
                onClick={handlePinComment}
                disabled={!draftComment.trim()}
              >
                Pin Comment
              </button>
              <button
                type="button"
                className="btn btn-primary btn-xs"
                onClick={handleSendNow}
                disabled={!draftComment.trim()}
              >
                <Send size={12} aria-hidden="true" />
                Send Now
              </button>
            </div>
          </div>
        </div>
      )}

      <div className="preview-frame-stage">
        {iframeSrc ? (
          <iframe
            ref={iframeRef}
            key={`${iframeSrc}-${reloadNonce}`}
            title="Localhost application preview"
            className={`preview-iframe is-${viewport}`}
            sandbox="allow-scripts allow-forms allow-same-origin allow-popups"
            src={iframeSrc}
            onLoad={syncIframeState}
          />
        ) : (
          <div className="preview-empty">
            <Globe size={28} aria-hidden="true" />
            <p>Select a detected local port above or enter a localhost URL to preview.</p>
            <p className="muted-text">
              Strictly restricted to http://localhost and http://127.0.0.1 with zero Tauri IPC
              access.
            </p>
          </div>
        )}
      </div>

      {comments.length > 0 && (
        <section className="pinned-comments-tray" aria-label="Pinned element comments">
          <div className="pinned-tray-header">
            <span className="pinned-tray-title">
              {comments.length} pinned {comments.length === 1 ? "comment" : "comments"}
            </span>
            <div className="pinned-tray-actions">
              <button type="button" className="btn btn-ghost btn-xs" onClick={clearComments}>
                <Trash2 size={12} aria-hidden="true" />
                Clear
              </button>
              <button
                type="button"
                className="btn btn-primary btn-xs"
                onClick={handleSendAllToAgent}
              >
                <Send size={12} aria-hidden="true" />
                {`Send to Agent (${comments.length})`}
              </button>
            </div>
          </div>

          <ul className="pinned-comments-list">
            {comments.map((item, idx) => (
              <li
                key={item.id}
                ref={(el) => {
                  if (el) {
                    commentCardRefs.current.set(item.id, el);
                  } else {
                    commentCardRefs.current.delete(item.id);
                  }
                }}
                className={`pinned-comment-card ${activePinCommentId === item.id ? "is-active" : ""}`}
                onMouseEnter={() => {
                  setActivePinCommentId(item.id);
                  handleHighlightSelector(item.element.selector);
                }}
                onMouseLeave={() => {
                  setActivePinCommentId((prev) => (prev === item.id ? null : prev));
                  handleHighlightSelector(null);
                }}
                onFocus={() => handleHighlightSelector(item.element.selector)}
                onBlur={() => handleHighlightSelector(null)}
              >
                <span className="pinned-comment-index" aria-hidden="true">
                  {idx + 1}
                </span>
                <div className="pinned-comment-content">
                  <div className="pinned-comment-selector-row">
                    <code className="pinned-comment-selector" title={item.element.selector}>
                      {item.element.selector}
                    </code>
                    <span className="pinned-comment-size">
                      {item.element.rect.width}×{item.element.rect.height}
                    </span>
                  </div>
                  <p className="pinned-comment-text">{item.comment}</p>
                </div>
                <button
                  type="button"
                  className="icon-btn pinned-comment-remove"
                  aria-label={`Remove pinned comment ${idx + 1}`}
                  onClick={() => removeComment(item.id)}
                >
                  <X size={13} aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </section>
  );
}
