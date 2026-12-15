import {
  forwardRef,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  AlertCircle,
  Crosshair,
  ExternalLink,
  Globe,
  Monitor,
  RefreshCw,
  RotateCw,
  ScanEye,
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
import type {
  BrowserCommandEvent,
  BrowserConsoleEntry,
  BrowserPageSnapshot,
  ElementComment,
  LocalPortInfo,
  PickedElement,
} from "../types";
import { formatElementCommentsForAgent, formatPageReviewForAgent } from "../utils/inspector";

type ViewportMode = "full" | "tablet" | "mobile";

export interface LocalBrowserPaneHandle {
  executeCommand(cmd: BrowserCommandEvent): Promise<unknown>;
}

interface LocalBrowserPaneProps {
  onSendToAgent?: (prompt: string, autoSend?: boolean) => void;
  onActiveUrlChange?: (url: string | null) => void;
  hidden?: boolean;
}

interface ActResultPayload {
  ok: boolean;
  snapshot?: BrowserPageSnapshot;
  element?: PickedElement;
  error?: string;
}

interface PendingRequest<T> {
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
  timer: number;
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

function isBrowserConsoleEntry(value: unknown): value is BrowserConsoleEntry {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<BrowserConsoleEntry>;
  return (
    (candidate.level === "error" || candidate.level === "warn") &&
    typeof candidate.message === "string" &&
    typeof candidate.timestamp === "string"
  );
}

function isBrowserPageSnapshot(value: unknown): value is BrowserPageSnapshot {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<BrowserPageSnapshot>;
  return (
    typeof candidate.url === "string" &&
    typeof candidate.hasHorizontalOverflow === "boolean" &&
    Array.isArray(candidate.interactiveElements)
  );
}

function resolveViewportFromPayload(payload: Record<string, unknown>): ViewportMode {
  const rawMode =
    typeof payload.viewport === "string"
      ? payload.viewport
      : typeof payload.mode === "string"
        ? payload.mode
        : "";
  const normalized = rawMode.trim().toLowerCase();
  if (normalized === "mobile" || normalized === "390" || normalized === "390px") {
    return "mobile";
  }
  if (normalized === "tablet" || normalized === "768" || normalized === "768px") {
    return "tablet";
  }
  if (normalized === "full" || normalized === "desktop") {
    return "full";
  }
  if (typeof payload.width === "number" && Number.isFinite(payload.width)) {
    if (payload.width <= 480) return "mobile";
    if (payload.width <= 900) return "tablet";
    return "full";
  }
  throw new Error(`Invalid viewport "${rawMode}"`);
}

function mergeConsoleIntoSnapshot(
  snapshot: BrowserPageSnapshot,
  entries: BrowserConsoleEntry[],
): BrowserPageSnapshot {
  const errorSet = new Set(snapshot.consoleErrors);
  const warnSet = new Set(snapshot.consoleWarnings);
  for (const entry of entries) {
    if (entry.level === "error") errorSet.add(entry.message);
    else warnSet.add(entry.message);
  }
  return {
    ...snapshot,
    consoleErrors: Array.from(errorSet),
    consoleWarnings: Array.from(warnSet),
  };
}

function formatAgentCommandStatus(cmd: BrowserCommandEvent): string {
  switch (cmd.action) {
    case "navigate": {
      const rawTarget =
        typeof cmd.payload.url === "string"
          ? cmd.payload.url
          : typeof cmd.payload.target === "string"
            ? cmd.payload.target
            : "";
      let path = "/";
      const trimmed = rawTarget.trim();
      if (trimmed) {
        try {
          const parsed = new URL(trimmed);
          path = `${parsed.pathname || "/"}${parsed.search || ""}`;
        } catch {
          path = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
        }
      }
      return `Agent · navigating to ${path}…`;
    }
    case "snapshot":
      return "Agent · inspecting DOM & console…";
    case "click": {
      const selector =
        typeof cmd.payload.selector === "string" && cmd.payload.selector.trim()
          ? cmd.payload.selector.trim()
          : "element";
      return `Agent · clicking ${selector}…`;
    }
    case "fill": {
      const selector =
        typeof cmd.payload.selector === "string" && cmd.payload.selector.trim()
          ? cmd.payload.selector.trim()
          : "input";
      return `Agent · filling ${selector}…`;
    }
    case "inspect_element": {
      const selector =
        typeof cmd.payload.selector === "string" && cmd.payload.selector.trim()
          ? cmd.payload.selector.trim()
          : "element";
      return `Agent · inspecting ${selector}…`;
    }
    case "set_viewport": {
      let viewportLabel = "custom";
      try {
        const mode = resolveViewportFromPayload(cmd.payload);
        viewportLabel = mode === "full" ? "desktop" : mode;
      } catch {
        const raw =
          typeof cmd.payload.viewport === "string"
            ? cmd.payload.viewport
            : typeof cmd.payload.mode === "string"
              ? cmd.payload.mode
              : "";
        if (raw.trim()) viewportLabel = raw.trim();
      }
      return `Agent · testing ${viewportLabel} viewport…`;
    }
    case "reload":
      return "Agent · reloading preview…";
    default:
      return "Agent · checking preview…";
  }
}

export const LocalBrowserPane = forwardRef<LocalBrowserPaneHandle, LocalBrowserPaneProps>(
  function LocalBrowserPane({ onSendToAgent, onActiveUrlChange, hidden = false }, ref) {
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

    const [consoleEntries, setConsoleEntries] = useState<BrowserConsoleEntry[]>([]);
    const [reviewing, setReviewing] = useState(false);
    const [activeAgentStatuses, setActiveAgentStatuses] = useState<
      Array<{ id: string; label: string }>
    >([]);

    const iframeRef = useRef<HTMLIFrameElement | null>(null);
    const commentInputRef = useRef<HTMLTextAreaElement | null>(null);
    const commentCardRefs = useRef<Map<string, HTMLLIElement>>(new Map());

    const activeUrlRef = useRef<string | null>(null);
    const rawUrlRef = useRef<string>("http://localhost:3000");
    const proxyNonceRef = useRef<string | null>(null);
    const viewportRef = useRef<ViewportMode>("full");
    const consoleEntriesRef = useRef<BrowserConsoleEntry[]>([]);

    const pendingInspectsRef = useRef<Map<string, PendingRequest<BrowserPageSnapshot>>>(new Map());
    const pendingActsRef = useRef<Map<string, PendingRequest<ActResultPayload>>>(new Map());
    const loadWaitersRef = useRef<Array<() => void>>([]);

    const urlInputId = useId();
    const urlErrorId = useId();
    const commentInputId = useId();

    useEffect(() => {
      activeUrlRef.current = activeUrl;
      onActiveUrlChange?.(activeUrl);
    }, [activeUrl, onActiveUrlChange]);

    useEffect(() => {
      rawUrlRef.current = rawUrl;
    }, [rawUrl]);

    useEffect(() => {
      proxyNonceRef.current = proxyNonce;
    }, [proxyNonce]);

    useEffect(() => {
      viewportRef.current = viewport;
    }, [viewport]);

    useEffect(() => {
      consoleEntriesRef.current = consoleEntries;
    }, [consoleEntries]);

    useEffect(() => {
      const pendingInspects = pendingInspectsRef.current;
      const pendingActs = pendingActsRef.current;
      return () => {
        for (const req of pendingInspects.values()) {
          window.clearTimeout(req.timer);
        }
        pendingInspects.clear();
        for (const req of pendingActs.values()) {
          window.clearTimeout(req.timer);
        }
        pendingActs.clear();
      };
    }, []);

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

    const postToIframe = useCallback((payload: Record<string, unknown>) => {
      const targetWindow = iframeRef.current?.contentWindow;
      const nonce = proxyNonceRef.current;
      if (!targetWindow || !nonce) return false;
      targetWindow.postMessage(payload, "*");
      return true;
    }, []);

    const syncIframeState = useCallback(() => {
      const nonce = proxyNonceRef.current;
      if (!nonce) return;
      postToIframe({ type: "codedeck:picker", nonce, active: picking });
      postToIframe({
        type: "codedeck:pins",
        nonce,
        pins: comments.map((item, idx) => ({
          index: idx + 1,
          selector: item.element.selector,
          comment: item.comment,
        })),
      });
    }, [comments, picking, postToIframe]);

    const handleIframeLoad = useCallback(() => {
      syncIframeState();
      const waiters = loadWaitersRef.current.splice(0, loadWaitersRef.current.length);
      for (const resolve of waiters) {
        resolve();
      }
    }, [syncIframeState]);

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
        } else if (data.type === "codedeck:console" && isBrowserConsoleEntry(data.entry)) {
          const entry = data.entry;
          setConsoleEntries((prev) => {
            const next = [...prev, entry].slice(-50);
            consoleEntriesRef.current = next;
            return next;
          });
        } else if (
          data.type === "codedeck:inspect-result" &&
          isBrowserPageSnapshot(data.snapshot)
        ) {
          const reqId = typeof data.requestId === "string" ? data.requestId : "";
          let pending = reqId ? pendingInspectsRef.current.get(reqId) : undefined;
          let resolvedKey = reqId;
          if (!pending && !reqId && pendingInspectsRef.current.size === 1) {
            const first = pendingInspectsRef.current.entries().next().value;
            if (first) {
              [resolvedKey, pending] = first;
            }
          }
          if (pending) {
            window.clearTimeout(pending.timer);
            pendingInspectsRef.current.delete(resolvedKey);
            pending.resolve(data.snapshot);
          }
        } else if (data.type === "codedeck:act-result") {
          const reqId = typeof data.requestId === "string" ? data.requestId : "";
          let pending = reqId ? pendingActsRef.current.get(reqId) : undefined;
          let resolvedKey = reqId;
          if (!pending && !reqId && pendingActsRef.current.size === 1) {
            const first = pendingActsRef.current.entries().next().value;
            if (first) {
              [resolvedKey, pending] = first;
            }
          }
          if (pending) {
            window.clearTimeout(pending.timer);
            pendingActsRef.current.delete(resolvedKey);
            pending.resolve({
              ok: Boolean(data.ok),
              snapshot: isBrowserPageSnapshot(data.snapshot) ? data.snapshot : undefined,
              element: isPickedElement(data.element) ? data.element : undefined,
              error: typeof data.error === "string" ? data.error : undefined,
            });
          }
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

    const buildFallbackSnapshot = useCallback((): BrowserPageSnapshot => {
      const targetUrl = activeUrlRef.current ?? rawUrlRef.current;
      let pathname = "/";
      try {
        const parsed = new URL(targetUrl);
        pathname = `${parsed.pathname || "/"}${parsed.search || ""}`;
      } catch {
        pathname = "/";
      }
      const mode = viewportRef.current;
      const fallbackWidth =
        mode === "mobile" ? 390 : mode === "tablet" ? 768 : iframeRef.current?.clientWidth || 1280;
      const fallbackHeight = mode === "mobile" ? 844 : iframeRef.current?.clientHeight || 800;
      const entries = consoleEntriesRef.current;

      return {
        url: targetUrl,
        pathname,
        title: "",
        viewport: { width: fallbackWidth, height: fallbackHeight },
        scrollWidth: fallbackWidth,
        clientWidth: fallbackWidth,
        hasHorizontalOverflow: false,
        brokenImages: [],
        consoleErrors: entries.filter((e) => e.level === "error").map((e) => e.message),
        consoleWarnings: entries.filter((e) => e.level === "warn").map((e) => e.message),
        headings: [],
        interactiveElements: [],
        textPreview: "(Iframe inspection timed out — inspector script did not reply within 3s.)",
      };
    }, []);

    const requestInspect = useCallback(
      (timeoutMs = 3000): Promise<BrowserPageSnapshot> => {
        const nonce = proxyNonceRef.current;
        const targetWindow = iframeRef.current?.contentWindow;
        if (!nonce || !targetWindow) {
          return Promise.resolve(buildFallbackSnapshot());
        }

        const requestId = createRunId();
        return new Promise<BrowserPageSnapshot>((resolve) => {
          const timer = window.setTimeout(() => {
            pendingInspectsRef.current.delete(requestId);
            resolve(buildFallbackSnapshot());
          }, timeoutMs);

          pendingInspectsRef.current.set(requestId, {
            resolve: (snapshot) =>
              resolve(mergeConsoleIntoSnapshot(snapshot, consoleEntriesRef.current)),
            reject: () => resolve(buildFallbackSnapshot()),
            timer,
          });

          targetWindow.postMessage({ type: "codedeck:inspect", nonce, requestId }, "*");
        });
      },
      [buildFallbackSnapshot],
    );

    const requestAct = useCallback(
      (
        params: { action: "click" | "fill" | "query"; selector: string; value?: string },
        timeoutMs = 5000,
      ): Promise<ActResultPayload> => {
        const nonce = proxyNonceRef.current;
        const targetWindow = iframeRef.current?.contentWindow;
        if (!nonce || !targetWindow) {
          return Promise.reject(new Error("Preview iframe is not ready"));
        }

        const requestId = createRunId();
        return new Promise<ActResultPayload>((resolve, reject) => {
          const timer = window.setTimeout(() => {
            pendingActsRef.current.delete(requestId);
            reject(new Error(`Timed out waiting for browser ${params.action} response`));
          }, timeoutMs);

          pendingActsRef.current.set(requestId, { resolve, reject, timer });

          targetWindow.postMessage(
            {
              type: "codedeck:act",
              nonce,
              requestId,
              action: params.action,
              selector: params.selector,
              ...(params.value !== undefined ? { value: params.value } : {}),
            },
            "*",
          );
        });
      },
      [],
    );

    const navigateTo = useCallback(async (candidate: string): Promise<string> => {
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

        rawUrlRef.current = validated;
        activeUrlRef.current = validated;
        proxyNonceRef.current = nextNonce;
        consoleEntriesRef.current = [];

        setRawUrl(validated);
        setActiveUrl(validated);
        setIframeSrc(nextIframeSrc);
        setProxyNonce(nextNonce);
        setPicking(false);
        setPendingElement(null);
        setDraftComment("");
        setConsoleEntries([]);
        setReloadNonce((n) => n + 1);
        return validated;
      } catch (err) {
        const msg = formatError(err);
        setUrlError(msg);
        throw err instanceof Error ? err : new Error(msg);
      }
    }, []);

    useImperativeHandle(
      ref,
      () => ({
        async executeCommand(cmd: BrowserCommandEvent): Promise<unknown> {
          const statusId = createRunId();
          const statusLabel = formatAgentCommandStatus(cmd);
          setActiveAgentStatuses((prev) => [...prev, { id: statusId, label: statusLabel }]);
          try {
            switch (cmd.action) {
              case "navigate": {
                const rawTarget =
                  typeof cmd.payload.url === "string"
                    ? cmd.payload.url
                    : typeof cmd.payload.target === "string"
                      ? cmd.payload.target
                      : "";
                if (!rawTarget.trim()) {
                  throw new Error("Missing url for browser navigate");
                }
                if (cmd.payload.viewport !== undefined && cmd.payload.viewport !== null) {
                  const nextViewport = resolveViewportFromPayload(cmd.payload);
                  viewportRef.current = nextViewport;
                  setViewport(nextViewport);
                }
                const loadDone = new Promise<void>((resolve) => {
                  const timer = window.setTimeout(resolve, 4000);
                  loadWaitersRef.current.push(() => {
                    window.clearTimeout(timer);
                    resolve();
                  });
                });
                const validated = await navigateTo(rawTarget);
                await loadDone;
                await new Promise((r) => window.setTimeout(r, 80));
                const snapshot = await requestInspect(3000);
                return { url: validated, loaded: true, snapshot };
              }
              case "snapshot": {
                if (!activeUrlRef.current) {
                  throw new Error("No preview URL is currently loaded. Call navigate first.");
                }
                return await requestInspect(4000);
              }
              case "click": {
                if (!activeUrlRef.current) {
                  throw new Error("No preview URL is currently loaded. Call navigate first.");
                }
                const selector =
                  typeof cmd.payload.selector === "string" ? cmd.payload.selector : "";
                if (!selector.trim()) {
                  throw new Error("Missing selector for browser click");
                }
                const res = await requestAct({ action: "click", selector });
                if (!res.ok) {
                  throw new Error(res.error || `Click failed for ${selector}`);
                }
                return res;
              }
              case "fill": {
                if (!activeUrlRef.current) {
                  throw new Error("No preview URL is currently loaded. Call navigate first.");
                }
                const selector =
                  typeof cmd.payload.selector === "string" ? cmd.payload.selector : "";
                const value = cmd.payload.value == null ? "" : String(cmd.payload.value);
                if (!selector.trim()) {
                  throw new Error("Missing selector for browser fill");
                }
                const res = await requestAct({ action: "fill", selector, value });
                if (!res.ok) {
                  throw new Error(res.error || `Fill failed for ${selector}`);
                }
                return res;
              }
              case "inspect_element": {
                if (!activeUrlRef.current) {
                  throw new Error("No preview URL is currently loaded. Call navigate first.");
                }
                const selector =
                  typeof cmd.payload.selector === "string" ? cmd.payload.selector : "";
                if (!selector.trim()) {
                  throw new Error("Missing selector for inspect_element");
                }
                postToIframe({
                  type: "codedeck:highlight",
                  nonce: proxyNonceRef.current,
                  selector,
                });
                const res = await requestAct({ action: "query", selector });
                if (!res.ok) {
                  throw new Error(res.error || `Element not found: ${selector}`);
                }
                return res.element ?? res;
              }
              case "set_viewport": {
                const nextViewport = resolveViewportFromPayload(cmd.payload);
                viewportRef.current = nextViewport;
                setViewport(nextViewport);
                await new Promise((r) => window.setTimeout(r, 100));
                if (activeUrlRef.current) {
                  const snapshot = await requestInspect(3000);
                  return { viewport: nextViewport, snapshot };
                }
                return { viewport: nextViewport };
              }
              case "reload": {
                const currentUrl = activeUrlRef.current;
                if (!currentUrl) {
                  throw new Error("No preview URL is currently loaded. Call navigate first.");
                }
                const loadDone = new Promise<void>((resolve) => {
                  let settled = false;
                  const finish = () => {
                    if (settled) return;
                    settled = true;
                    window.clearTimeout(timer);
                    resolve();
                  };
                  const timer = window.setTimeout(finish, 800);
                  loadWaitersRef.current.push(finish);
                });
                consoleEntriesRef.current = [];
                setConsoleEntries([]);
                setReloadNonce((n) => n + 1);
                await loadDone;
                await new Promise((r) => window.setTimeout(r, 80));
                const snapshot = await requestInspect(3000);
                return { url: currentUrl, reloaded: true, snapshot };
              }
              default:
                throw new Error(`Unsupported browser command: ${String(cmd.action)}`);
            }
          } finally {
            setActiveAgentStatuses((prev) => prev.filter((item) => item.id !== statusId));
          }
        },
      }),
      [navigateTo, postToIframe, requestAct, requestInspect],
    );

    const handleSubmit = (event: React.FormEvent) => {
      event.preventDefault();
      void navigateTo(rawUrl).catch(() => {});
    };

    const handleReload = () => {
      consoleEntriesRef.current = [];
      setConsoleEntries([]);
      setReloadNonce((n) => n + 1);
    };

    const handleReviewPage = async () => {
      if (!activeUrl || reviewing) return;
      setReviewing(true);
      try {
        const snapshot = await requestInspect(3000);
        const prompt = formatPageReviewForAgent(activeUrl, snapshot, comments);
        onSendToAgent?.(prompt, true);
      } finally {
        setReviewing(false);
      }
    };

    const consoleErrors = useMemo(
      () => consoleEntries.filter((entry) => entry.level === "error"),
      [consoleEntries],
    );

    const handleSendConsoleErrorsToAgent = () => {
      if (consoleErrors.length === 0) return;
      const targetUrl = activeUrl ?? rawUrl;
      const prompt = [
        `Please investigate and fix ${consoleErrors.length === 1 ? "this runtime console error" : `these ${consoleErrors.length} runtime console errors`} from the localhost preview (${targetUrl}):`,
        "",
        ...consoleErrors.map((entry, idx) => `${idx + 1}. [${entry.timestamp}] ${entry.message}`),
      ].join("\n");
      onSendToAgent?.(prompt, true);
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
      <section
        className="panel preview-pane"
        aria-label="Localhost browser preview"
        hidden={hidden || undefined}
      >
        <header className="panel-header">
          <div className="panel-title-row">
            <Globe size={15} aria-hidden="true" />
            <h2 className="panel-title">Localhost Preview</h2>
            {activeAgentStatuses.length > 0 && (
              <span className="preview-agent-pill" role="status" aria-live="polite">
                <span className="preview-agent-dot" aria-hidden="true" />
                <span>{activeAgentStatuses[activeAgentStatuses.length - 1].label}</span>
              </span>
            )}
          </div>

          <div className="panel-header-actions">
            {consoleErrors.length > 0 && (
              <button
                type="button"
                className="preview-console-badge"
                onClick={handleSendConsoleErrorsToAgent}
                title="Send runtime console errors to Agent Chat"
              >
                <AlertCircle size={12} aria-hidden="true" />
                <span>
                  {consoleErrors.length}{" "}
                  {consoleErrors.length === 1 ? "console error" : "console errors"}
                </span>
              </button>
            )}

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
              className="btn btn-secondary btn-xs preview-review-btn"
              onClick={() => void handleReviewPage()}
              disabled={!activeUrl || reviewing}
              title="Inspect page layout, console errors, and controls for AI self-review"
            >
              <ScanEye size={13} aria-hidden="true" />
              <span>{reviewing ? "Reviewing…" : "Review Page"}</span>
            </button>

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
              onClick={handleReload}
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
                    onClick={() => void navigateTo(item.url).catch(() => {})}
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
              // oxlint-disable-next-line react/iframe-missing-sandbox -- Previewed localhost apps need same-origin storage/fetch and are isolated by Tauri CSP frame-src
              sandbox="allow-scripts allow-forms allow-same-origin allow-popups"
              src={iframeSrc}
              onLoad={handleIframeLoad}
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
  },
);
