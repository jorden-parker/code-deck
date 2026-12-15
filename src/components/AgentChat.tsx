import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Bot, Globe, Plus, Send, Square, Trash2, Wrench } from "lucide-react";
import {
  cancelAgentRun,
  createRunId,
  deleteThread,
  formatError,
  listThreads,
  listenAgentStream,
  runAgentTurn,
  saveThread,
} from "../api";
import type {
  AppConfig,
  BrowserCheckMode,
  ChatMessage,
  ExternalPromptRequest,
  SavedThread,
} from "../types";
import { MarkdownView } from "../utils/markdown";

interface AgentChatProps {
  repoPath: string;
  config: AppConfig;
  models: string[];
  activePreviewUrl: string | null;
  externalPrompt: ExternalPromptRequest | null;
  onConsumeExternalPrompt: () => void;
  onModelChange: (model: string) => void;
  onBrowserCheckModeChange: (mode: BrowserCheckMode) => void;
  onNotify: (message: string, kind?: "info" | "success" | "error") => void;
}

const BROWSER_CHECK_OPTIONS: ReadonlyArray<{
  value: BrowserCheckMode;
  label: string;
  title: string;
}> = [
  {
    value: "auto",
    label: "Auto",
    title: "Auto: verify UI edits automatically when a dev server is running",
  },
  {
    value: "manual",
    label: "Manual",
    title: "Manual: only open preview when asked",
  },
  {
    value: "off",
    label: "Off",
    title: "Off: disable browser tools",
  },
];

function createEmptyThread(repoPath: string): SavedThread {
  const now = new Date().toISOString();
  return {
    id: createRunId(),
    repoPath,
    title: "New thread",
    sessionId: null,
    updatedAt: now,
    messages: [],
  };
}

function isBrowserToolName(label: string): boolean {
  return /browser_[a-z_]+|codedeck[-_]browser/i.test(label);
}

function formatToolBadgeLabel(label: string): string {
  return label.replace(/^mcp__.+?__/, "");
}

export function AgentChat({
  repoPath,
  config,
  models,
  activePreviewUrl,
  externalPrompt,
  onConsumeExternalPrompt,
  onModelChange,
  onBrowserCheckModeChange,
  onNotify,
}: AgentChatProps) {
  const [threads, setThreads] = useState<SavedThread[]>([]);
  const [threadsLoaded, setThreadsLoaded] = useState(false);
  const [activeThreadId, setActiveThreadId] = useState<string>("");
  const [promptInput, setPromptInput] = useState("");
  const [running, setRunning] = useState(false);
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [streamingText, setStreamingText] = useState("");
  const [toolBadges, setToolBadges] = useState<string[]>([]);

  const activeRunIdRef = useRef<string | null>(null);
  const streamingTextRef = useRef<string>("");
  const lastConsumedPromptIdRef = useRef<string | null>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);

  const threadSelectId = useId();
  const modelSelectId = useId();
  const composerId = useId();

  useEffect(() => {
    activeRunIdRef.current = activeRunId;
  }, [activeRunId]);

  const isClaudeCli = config.backend === "claude_cli";
  const browserCheckMode: BrowserCheckMode = config.browserCheckMode ?? "auto";
  const effectiveBrowserTools = isClaudeCli && browserCheckMode !== "off";

  const loadRepoThreads = useCallback(async () => {
    setThreadsLoaded(false);
    try {
      const loaded = await listThreads(repoPath);
      if (loaded.length > 0) {
        setThreads(loaded);
        setActiveThreadId((prev) => (loaded.some((t) => t.id === prev) ? prev : loaded[0].id));
      } else {
        const fresh = createEmptyThread(repoPath);
        setThreads([fresh]);
        setActiveThreadId(fresh.id);
      }
    } catch {
      const fresh = createEmptyThread(repoPath);
      setThreads([fresh]);
      setActiveThreadId(fresh.id);
    } finally {
      setThreadsLoaded(true);
    }
  }, [repoPath]);

  useEffect(() => {
    void loadRepoThreads();
  }, [loadRepoThreads]);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let disposed = false;

    void listenAgentStream((payload) => {
      if (disposed || payload.runId !== activeRunIdRef.current) {
        return;
      }
      if (payload.error) {
        onNotify(payload.error, "error");
      }
      if (payload.kind === "tool" || payload.kind === "tool_use") {
        const label = payload.text.trim();
        if (label) {
          setToolBadges((prev) => (prev.includes(label) ? prev : [...prev, label]));
        }
        return;
      }
      if (payload.text) {
        streamingTextRef.current += payload.text;
        setStreamingText(streamingTextRef.current);
      }
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [onNotify]);

  const activeThread = useMemo(
    () => threads.find((t) => t.id === activeThreadId) ?? threads[0] ?? null,
    [threads, activeThreadId],
  );

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView?.({ block: "end", behavior: "smooth" });
  }, [activeThread?.messages.length, streamingText]);

  const sendPrompt = useCallback(
    async (rawText: string) => {
      const trimmed = rawText.trim();
      if (!trimmed || running) return;

      const baseThread = activeThread ?? createEmptyThread(repoPath);
      const userMsg: ChatMessage = {
        id: createRunId(),
        role: "user",
        content: trimmed,
        createdAt: new Date().toISOString(),
      };

      const nextTitle =
        baseThread.messages.length === 0
          ? trimmed.slice(0, 48) + (trimmed.length > 48 ? "..." : "")
          : baseThread.title;

      const updatedWithUser: SavedThread = {
        ...baseThread,
        title: nextTitle,
        updatedAt: new Date().toISOString(),
        messages: [...baseThread.messages, userMsg],
      };

      setThreads((prev) => {
        const exists = prev.some((t) => t.id === updatedWithUser.id);
        return exists
          ? prev.map((t) => (t.id === updatedWithUser.id ? updatedWithUser : t))
          : [updatedWithUser, ...prev];
      });
      setActiveThreadId(updatedWithUser.id);
      setPromptInput("");
      setRunning(true);
      streamingTextRef.current = "";
      setStreamingText("");
      setToolBadges([]);

      const runId = createRunId();
      setActiveRunId(runId);
      activeRunIdRef.current = runId;

      try {
        const result = await runAgentTurn({
          runId,
          repoPath,
          prompt: trimmed,
          history: baseThread.messages,
          resumeSessionId: baseThread.sessionId,
          enableBrowserTools: effectiveBrowserTools,
          browserCheckMode,
          activePreviewUrl,
        });

        const assistantMsg: ChatMessage = {
          id: createRunId(),
          role: "assistant",
          content: result.text || streamingTextRef.current || "(empty response)",
          createdAt: new Date().toISOString(),
        };

        const finalThread: SavedThread = {
          ...updatedWithUser,
          sessionId: result.sessionId ?? updatedWithUser.sessionId,
          updatedAt: new Date().toISOString(),
          messages: [...updatedWithUser.messages, assistantMsg],
        };

        setThreads((prev) => prev.map((t) => (t.id === finalThread.id ? finalThread : t)));
        await saveThread(finalThread);
      } catch (err) {
        onNotify(formatError(err), "error");
        await saveThread(updatedWithUser).catch(() => {});
      } finally {
        setRunning(false);
        setActiveRunId(null);
        activeRunIdRef.current = null;
        streamingTextRef.current = "";
        setStreamingText("");
      }
    },
    [
      activePreviewUrl,
      activeThread,
      browserCheckMode,
      effectiveBrowserTools,
      onNotify,
      repoPath,
      running,
    ],
  );

  useEffect(() => {
    if (!externalPrompt || !threadsLoaded) return;
    if (lastConsumedPromptIdRef.current === externalPrompt.id) return;
    lastConsumedPromptIdRef.current = externalPrompt.id;

    if (externalPrompt.autoSend && !running) {
      void sendPrompt(externalPrompt.text);
    } else {
      setPromptInput(externalPrompt.text);
      composerRef.current?.focus();
    }
    onConsumeExternalPrompt();
  }, [externalPrompt, onConsumeExternalPrompt, running, sendPrompt, threadsLoaded]);

  const handleNewThread = () => {
    if (running) return;
    const fresh = createEmptyThread(repoPath);
    setThreads((prev) => [fresh, ...prev]);
    setActiveThreadId(fresh.id);
    composerRef.current?.focus();
  };

  const handleDeleteThread = async () => {
    if (!activeThread || running) return;
    try {
      await deleteThread(activeThread.id);
    } catch {
      // Ignore if thread was never persisted yet
    }
    setThreads((prev) => {
      const remaining = prev.filter((t) => t.id !== activeThread.id);
      if (remaining.length === 0) {
        const fresh = createEmptyThread(repoPath);
        setActiveThreadId(fresh.id);
        return [fresh];
      }
      setActiveThreadId(remaining[0].id);
      return remaining;
    });
  };

  const handleCancel = async () => {
    if (!activeRunId) return;
    try {
      await cancelAgentRun(activeRunId);
      onNotify("Cancelled agent run.", "info");
    } catch (err) {
      onNotify(formatError(err), "error");
    }
  };

  const availableModels = useMemo(
    () => Array.from(new Set([config.model, "sonnet", "opus", "haiku", ...models])).filter(Boolean),
    [config.model, models],
  );

  return (
    <section className="panel agent-chat-pane" aria-label="Agent chat">
      <header className="panel-header">
        <div className="panel-title-row">
          <Bot size={15} aria-hidden="true" />
          <h2 className="panel-title">Agent Chat</h2>
          <span className="panel-subtitle">
            {config.backend === "claude_cli" ? "Claude CLI" : "Direct Proxy"}
          </span>
        </div>

        <div className="panel-header-actions">
          <button
            type="button"
            className="btn btn-secondary btn-xs"
            onClick={handleNewThread}
            disabled={running}
          >
            <Plus size={13} aria-hidden="true" />
            New Thread
          </button>
          <button
            type="button"
            className="icon-btn"
            aria-label="Delete current thread"
            onClick={() => void handleDeleteThread()}
            disabled={running || !activeThread}
          >
            <Trash2 size={14} aria-hidden="true" />
          </button>
        </div>
      </header>

      <div className="chat-toolbar">
        <div className="chat-select-wrap">
          <label htmlFor={threadSelectId} className="visually-hidden">
            Conversation thread
          </label>
          <select
            id={threadSelectId}
            value={activeThread?.id ?? ""}
            onChange={(e) => setActiveThreadId(e.target.value)}
            disabled={running}
          >
            {threads.map((thread) => (
              <option key={thread.id} value={thread.id}>
                {thread.title} ({thread.messages.length})
              </option>
            ))}
          </select>
        </div>

        <div className="chat-model-wrap">
          <label htmlFor={modelSelectId} className="visually-hidden">
            Agent model
          </label>
          <select
            id={modelSelectId}
            value={config.model}
            onChange={(e) => onModelChange(e.target.value)}
            disabled={running}
          >
            {availableModels.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
        </div>

        <div
          className={`browser-mode-group ${!isClaudeCli ? "is-disabled" : ""}`}
          role="group"
          aria-label="Browser self-check mode"
          title={
            isClaudeCli
              ? "Browser self-check mode"
              : "Browser tools require Claude CLI backend (Review Page still works manually)"
          }
        >
          <Globe size={12} className="browser-mode-icon" aria-hidden="true" />
          {BROWSER_CHECK_OPTIONS.map((option) => (
            <button
              key={option.value}
              type="button"
              className="browser-mode-btn"
              aria-pressed={browserCheckMode === option.value}
              onClick={() => onBrowserCheckModeChange(option.value)}
              disabled={running || !isClaudeCli}
              title={
                isClaudeCli
                  ? option.title
                  : "Requires Claude CLI backend (Review Page still works manually)"
              }
            >
              {option.label}
            </button>
          ))}
        </div>
      </div>

      <div className="chat-messages" aria-live="polite">
        {activeThread && activeThread.messages.length === 0 && !running && (
          <div className="chat-empty">
            <Bot size={26} aria-hidden="true" />
            <p>Ask Claude about this worktree, failing CI logs, or PR review comments.</p>
            <p className="muted-text">
              Threads stay stored locally under <code>~/.code-deck/threads</code>.
            </p>
          </div>
        )}

        {activeThread?.messages.map((msg) => (
          <article
            key={msg.id}
            className={`chat-message is-${msg.role === "user" ? "user" : "assistant"}`}
          >
            <header className="chat-msg-header">
              <span>{msg.role === "user" ? "You" : "Claude"}</span>
            </header>
            <div className="chat-msg-body">
              {msg.role === "user" ? (
                <p className="chat-user-text">{msg.content}</p>
              ) : (
                <MarkdownView content={msg.content} />
              )}
            </div>
          </article>
        ))}

        {running && (
          <article className="chat-message is-assistant is-streaming">
            <header className="chat-msg-header">
              <span>Claude (streaming...)</span>
            </header>
            {toolBadges.length > 0 && (
              <div className="tool-badges-row">
                {toolBadges.map((tool) => {
                  const isBrowser = isBrowserToolName(tool);
                  return (
                    <span
                      key={tool}
                      className={`badge badge-tool ${isBrowser ? "is-browser-tool" : ""}`}
                    >
                      {isBrowser ? (
                        <Globe size={11} aria-hidden="true" />
                      ) : (
                        <Wrench size={11} aria-hidden="true" />
                      )}
                      {formatToolBadgeLabel(tool)}
                    </span>
                  );
                })}
              </div>
            )}
            <div className="chat-msg-body">
              {streamingText ? (
                <MarkdownView content={streamingText} />
              ) : (
                <p className="muted-text">Waiting for response...</p>
              )}
            </div>
          </article>
        )}
        <div ref={messagesEndRef} />
      </div>

      <form
        className="chat-composer"
        onSubmit={(e) => {
          e.preventDefault();
          void sendPrompt(promptInput);
        }}
      >
        <label htmlFor={composerId} className="visually-hidden">
          Message to Agent
        </label>
        <textarea
          ref={composerRef}
          id={composerId}
          rows={3}
          value={promptInput}
          onChange={(e) => setPromptInput(e.target.value)}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
              e.preventDefault();
              void sendPrompt(promptInput);
            }
          }}
          placeholder="Ask about this branch, request fixes, or paste logs... (Cmd/Ctrl+Enter to send)"
        />
        <div className="chat-composer-footer">
          <span className="muted-text">Worktree: {repoPath}</span>
          <div className="chat-composer-buttons">
            {running ? (
              <button
                type="button"
                className="btn btn-danger btn-sm"
                onClick={() => void handleCancel()}
              >
                <Square size={13} aria-hidden="true" />
                Stop
              </button>
            ) : (
              <button
                type="submit"
                className="btn btn-primary btn-sm"
                disabled={!promptInput.trim()}
              >
                <Send size={13} aria-hidden="true" />
                Send
              </button>
            )}
          </div>
        </div>
      </form>
    </section>
  );
}
