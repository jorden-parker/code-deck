import { useCallback, useEffect, useRef, useState } from "react";
import { Bot, FolderOpen, GitBranch, Globe, Plus, Settings, X } from "lucide-react";
import {
  checkoutPrWorktree,
  createRunId,
  formatError,
  getConfig,
  getEnvironmentStatus,
  getPrDetail,
  inspectRepo,
  listModels,
  listPrs,
  listWorktrees,
  listenBrowserCommand,
  pickRepoDirectory,
  submitBrowserBridgeResult,
  updateConfig,
} from "./api";
import { AgentChat } from "./components/AgentChat";
import { BreadcrumbMenu } from "./components/BreadcrumbMenu";
import { LocalBrowserPane, type LocalBrowserPaneHandle } from "./components/LocalBrowserPane";
import { LocalChangesView } from "./components/LocalChangesView";
import { CreatePrDialog, NewWorktreeDialog, SettingsDialog } from "./components/Modals";
import { PrWorkspace } from "./components/PrWorkspace";
import type {
  AppConfig,
  BrowserCheckMode,
  EnvironmentStatus,
  ExternalPromptRequest,
  PrDetail,
  PrStateFilter,
  PrSummary,
  RepoInfo,
  WorktreeInfo,
} from "./types";

type WorkspaceMode = "prs" | "local";

interface ToastMessage {
  id: string;
  text: string;
  kind: "info" | "success" | "error";
}

const DEFAULT_CONFIG: AppConfig = {
  backend: "claude_cli",
  baseUrl: null,
  apiKeyCommand: null,
  tokenRefreshCommand: null,
  model: "sonnet",
  exploreModel: "haiku",
  effort: "medium",
  recentRepos: [],
  prPollSeconds: 0,
  browserCheckMode: "auto",
  dailyBudgetUsd: null,
  budgetMode: "warn",
  priceMultiplier: 1,
  autoApproveEdits: false,
  autoApproveCommands: false,
};

function shortenPath(fullPath: string): string {
  const parts = fullPath.split("/").filter(Boolean);
  if (parts.length >= 2 && (parts[0] === "Users" || parts[0] === "home")) {
    const rest = parts.slice(2);
    return rest.length > 0 ? `~/${rest.join("/")}` : "~";
  }
  return fullPath;
}

function formatWorktreeLabel(wt: WorktreeInfo): string {
  return `${wt.branch ?? wt.head}${wt.isMain && wt.branch !== "main" ? " (main)" : ""}`;
}

export function App() {
  const [config, setConfig] = useState<AppConfig>(DEFAULT_CONFIG);
  const [envStatus, setEnvStatus] = useState<EnvironmentStatus | null>(null);
  const [models, setModels] = useState<string[]>([]);

  const [repo, setRepo] = useState<RepoInfo | null>(null);
  const [worktrees, setWorktrees] = useState<WorktreeInfo[]>([]);
  const [activeWorktreePath, setActiveWorktreePath] = useState<string>("");

  const [mode, setMode] = useState<WorkspaceMode>("prs");
  const [showChat, setShowChat] = useState(false);
  const [showPreview, setShowPreview] = useState(false);
  const [previewMounted, setPreviewMounted] = useState(false);
  const [activePreviewUrl, setActivePreviewUrl] = useState<string | null>(null);

  const browserPaneRef = useRef<LocalBrowserPaneHandle | null>(null);

  // PR state
  const [prStateFilter, setPrStateFilter] = useState<PrStateFilter>("open");
  const [prs, setPrs] = useState<PrSummary[]>([]);
  const [prsLoading, setPrsLoading] = useState(false);
  const [selectedPrNumber, setSelectedPrNumber] = useState<number | null>(null);
  const [prDetail, setPrDetail] = useState<PrDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);

  // Agent external prompt bridge
  const [externalPrompt, setExternalPrompt] = useState<ExternalPromptRequest | null>(null);

  // Modals
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [newWorktreeOpen, setNewWorktreeOpen] = useState(false);
  const [createPrOpen, setCreatePrOpen] = useState(false);

  // Status banner / toast
  const [toast, setToast] = useState<ToastMessage | null>(null);

  const notify = useCallback((text: string, kind: "info" | "success" | "error" = "info") => {
    setToast({ id: createRunId(), text, kind });
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 6000);
    return () => window.clearTimeout(timer);
  }, [toast]);

  // Initial environment + config bootstrap
  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const [cfg, env] = await Promise.all([getConfig(), getEnvironmentStatus()]);
        if (!active) return;
        setConfig(cfg);
        setEnvStatus(env);
        if (cfg.recentRepos.length > 0) {
          // Do not force-open if invalid, try the most recent repo silently
          try {
            const info = await inspectRepo(cfg.recentRepos[0]);
            if (!active) return;
            setRepo(info);
            setActiveWorktreePath(info.path);
          } catch {
            // Ignore missing/moved recent repo on startup
          }
        }
      } catch (err) {
        if (active) {
          notify(formatError(err), "error");
        }
      }
    })();

    return () => {
      active = false;
    };
  }, [notify]);

  const refreshWorktrees = useCallback(async (repoPath: string) => {
    try {
      const trees = await listWorktrees(repoPath);
      setWorktrees(trees);
    } catch {
      setWorktrees([]);
    }
  }, []);

  const refreshPrs = useCallback(
    async (repoPath: string, state: PrStateFilter) => {
      setPrsLoading(true);
      try {
        const list = await listPrs(repoPath, state);
        setPrs(list);
        setSelectedPrNumber((prev) => {
          if (prev !== null && list.some((p) => p.number === prev)) {
            return prev;
          }
          return list.length > 0 ? list[0].number : null;
        });
      } catch (err) {
        setPrs([]);
        notify(formatError(err), "error");
      } finally {
        setPrsLoading(false);
      }
    },
    [notify],
  );

  const loadSelectedPrDetail = useCallback(
    async (repoPath: string, prNumber: number) => {
      setDetailLoading(true);
      try {
        const detail = await getPrDetail(repoPath, prNumber);
        setPrDetail(detail);
      } catch (err) {
        notify(formatError(err), "error");
      } finally {
        setDetailLoading(false);
      }
    },
    [notify],
  );

  const openRepositoryPath = useCallback(
    async (path: string) => {
      try {
        const info = await inspectRepo(path);
        setRepo(info);
        setActiveWorktreePath(info.path);
        setSelectedPrNumber(null);
        setPrDetail(null);
        const updatedCfg = await getConfig().catch(() => config);
        setConfig(updatedCfg);
        await Promise.all([refreshWorktrees(info.path), refreshPrs(info.path, prStateFilter)]);
      } catch (err) {
        notify(formatError(err), "error");
      }
    },
    [config, notify, prStateFilter, refreshPrs, refreshWorktrees],
  );

  useEffect(() => {
    if (!repo) return;
    void refreshWorktrees(repo.path);
  }, [repo, refreshWorktrees]);

  useEffect(() => {
    if (!repo) return;
    void refreshPrs(repo.path, prStateFilter);
  }, [repo, prStateFilter, refreshPrs]);

  useEffect(() => {
    if (!repo || selectedPrNumber === null) {
      setPrDetail(null);
      return;
    }
    void loadSelectedPrDetail(repo.path, selectedPrNumber);
  }, [repo, selectedPrNumber, loadSelectedPrDetail]);

  // Polite optional GitHub PR polling
  useEffect(() => {
    if (!repo || config.prPollSeconds <= 0) return;
    const intervalMs = Math.max(30, config.prPollSeconds) * 1000;
    const timer = window.setInterval(() => {
      void refreshPrs(repo.path, prStateFilter);
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [repo, config.prPollSeconds, prStateFilter, refreshPrs]);

  const handleChooseRepo = async () => {
    try {
      const selected = await pickRepoDirectory();
      if (selected) {
        await openRepositoryPath(selected);
      }
    } catch (err) {
      notify(formatError(err), "error");
    }
  };

  const handleSaveConfig = async (next: AppConfig) => {
    const saved = await updateConfig(next);
    setConfig(saved);
    const [env, fetchedModels] = await Promise.all([
      getEnvironmentStatus().catch(() => envStatus),
      listModels().catch(() => models),
    ]);
    if (env) setEnvStatus(env);
    if (fetchedModels) setModels(fetchedModels);
    notify("Settings saved.", "success");
  };

  const handleModelChange = async (model: string) => {
    const next = { ...config, model };
    setConfig(next);
    try {
      const saved = await updateConfig(next);
      setConfig(saved);
    } catch (err) {
      notify(formatError(err), "error");
    }
  };

  const handleBrowserCheckModeChange = async (browserCheckMode: BrowserCheckMode) => {
    const previous = config;
    const next = { ...config, browserCheckMode };
    setConfig(next);
    try {
      const saved = await updateConfig(next);
      setConfig(saved);
    } catch (err) {
      setConfig(previous);
      notify(formatError(err), "error");
    }
  };

  const handleCheckoutPrWorktree = async (prNumber: number) => {
    if (!repo) return;
    try {
      const wt = await checkoutPrWorktree(repo.path, prNumber);
      await refreshWorktrees(repo.path);
      setActiveWorktreePath(wt.path);
      notify(`Switched agent worktree to ${wt.branch ?? wt.path}`, "success");
    } catch (err) {
      notify(formatError(err), "error");
    }
  };

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let disposed = false;

    void listenBrowserCommand((cmd) => {
      if (disposed) return;
      void (async () => {
        try {
          setPreviewMounted(true);
          setShowPreview(true);

          let pane = browserPaneRef.current;
          if (!pane) {
            for (let i = 0; i < 30 && !pane; i += 1) {
              if (disposed) break;
              await new Promise<void>((resolve) => {
                window.requestAnimationFrame(() => resolve());
              });
              pane = browserPaneRef.current;
            }
          }
          if (disposed) return;
          if (!pane) {
            throw new Error("Localhost Preview pane is unavailable (open a repository first).");
          }
          const result = await pane.executeCommand(cmd);
          await submitBrowserBridgeResult(cmd.requestId, result, null);
        } catch (err) {
          await submitBrowserBridgeResult(cmd.requestId, null, formatError(err)).catch(() => {});
        }
      })();
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  const handleSendToAgent = useCallback((text: string, autoSend = false) => {
    setShowChat(true);
    setExternalPrompt({
      id: createRunId(),
      text,
      autoSend,
    });
  }, []);

  const toggleChat = () => {
    setShowChat((prev) => !prev);
  };

  const togglePreview = () => {
    setShowPreview((prev) => {
      const next = !prev;
      if (next) setPreviewMounted(true);
      return next;
    });
  };

  useEffect(() => {
    if (!showChat && !showPreview) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (event.key === "Escape" && !settingsOpen && !newWorktreeOpen && !createPrOpen) {
        setShowChat(false);
        setShowPreview(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [showChat, showPreview, settingsOpen, newWorktreeOpen, createPrOpen]);

  const handlePrMutated = async () => {
    if (!repo) return;
    await refreshPrs(repo.path, prStateFilter);
    if (selectedPrNumber !== null) {
      await loadSelectedPrDetail(repo.path, selectedPrNumber);
    }
  };

  const rightDockVisible = Boolean(repo && (showChat || showPreview));
  const isDualDock = Boolean(repo && showChat && showPreview);
  const renderRightDock = Boolean(repo && (rightDockVisible || previewMounted));
  const localStatusTitle =
    envStatus?.zeroTelemetry !== false
      ? "Local-first mode · Zero telemetry · Click for settings"
      : "Local mode · Click for settings";

  const repoPaths =
    repo && !config.recentRepos.includes(repo.path)
      ? [repo.path, ...config.recentRepos]
      : config.recentRepos;

  const repoMenuItems = repoPaths.map((path) => ({
    value: path,
    label: path.split("/").pop() || path,
    description: shortenPath(path),
  }));

  const activeWorktree = worktrees.find((wt) => wt.path === activeWorktreePath) ?? worktrees[0];
  const activeWorktreeLabel = activeWorktree
    ? formatWorktreeLabel(activeWorktree)
    : (repo?.branch ?? "main");

  const worktreeMenuItems = worktrees.map((wt) => ({
    value: wt.path,
    label: formatWorktreeLabel(wt),
    description: wt.isDetached
      ? `detached · ${wt.head.slice(0, 7)} · ${shortenPath(wt.path)}`
      : `${wt.head.slice(0, 7)} · ${shortenPath(wt.path)}`,
  }));

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="topbar-left">
          <div className="brand" title="Code Deck">
            <svg
              className="brand-mark"
              width="16"
              height="16"
              viewBox="0 0 16 16"
              fill="none"
              aria-hidden="true"
            >
              <path d="M8 2L14.5 13.5H1.5L8 2Z" fill="currentColor" />
            </svg>
            <span className="brand-name">Code Deck</span>
          </div>

          <span className="breadcrumb-sep" aria-hidden="true">
            /
          </span>

          {repoPaths.length > 0 ? (
            <BreadcrumbMenu
              label={repo ? repo.name || repo.path.split("/").pop() || repo.path : "Select repo…"}
              ariaLabel="Switch repository"
              leadingIcon={<span className="breadcrumb-repo-dot" />}
              sectionLabel="Repositories"
              items={repoMenuItems}
              selectedValue={repo?.path ?? ""}
              onSelect={(path) => void openRepositoryPath(path)}
              footerAction={{
                label: "Open repository…",
                icon: <FolderOpen size={13} aria-hidden="true" />,
                onClick: () => void handleChooseRepo(),
              }}
            />
          ) : (
            <button
              type="button"
              className="breadcrumb-btn"
              onClick={() => void handleChooseRepo()}
            >
              <FolderOpen size={14} aria-hidden="true" />
              <span>Open Repo</span>
            </button>
          )}

          {repo && worktrees.length > 0 && (
            <>
              <span className="breadcrumb-sep" aria-hidden="true">
                /
              </span>
              <BreadcrumbMenu
                label={activeWorktreeLabel}
                ariaLabel="Switch git worktree"
                leadingIcon={<GitBranch size={13} aria-hidden="true" />}
                sectionLabel="Worktrees"
                items={worktreeMenuItems}
                selectedValue={activeWorktreePath}
                onSelect={setActiveWorktreePath}
                footerAction={{
                  label: "New worktree…",
                  icon: <Plus size={13} aria-hidden="true" />,
                  onClick: () => setNewWorktreeOpen(true),
                }}
              />
            </>
          )}

          {repo && (
            <nav className="header-mode-nav" aria-label="Workspace navigation">
              <button
                type="button"
                className={`header-mode-tab ${mode === "prs" ? "is-active" : ""}`}
                aria-current={mode === "prs" ? "page" : undefined}
                onClick={() => setMode("prs")}
              >
                Pull Requests
              </button>
              <button
                type="button"
                className={`header-mode-tab ${mode === "local" ? "is-active" : ""}`}
                aria-current={mode === "local" ? "page" : undefined}
                onClick={() => setMode("local")}
              >
                Changes
              </button>
            </nav>
          )}
        </div>

        <div className="topbar-right">
          {repo && (
            <>
              <button
                type="button"
                className={`topbar-toggle-btn ${showChat ? "is-active" : ""}`}
                aria-pressed={showChat}
                onClick={toggleChat}
              >
                <Bot size={14} aria-hidden="true" />
                <span>Agent</span>
              </button>

              <button
                type="button"
                className={`topbar-toggle-btn ${showPreview ? "is-active" : ""}`}
                aria-pressed={showPreview}
                onClick={togglePreview}
              >
                <Globe size={14} aria-hidden="true" />
                <span>Preview</span>
              </button>
            </>
          )}

          <button
            type="button"
            className="local-status-btn"
            title={localStatusTitle}
            onClick={() => setSettingsOpen(true)}
          >
            <span className="status-dot is-ok" aria-hidden="true" />
            <span>Local</span>
          </button>

          <button
            type="button"
            className="icon-btn"
            aria-label="Settings"
            title="Settings"
            onClick={() => setSettingsOpen(true)}
          >
            <Settings size={15} aria-hidden="true" />
          </button>
        </div>
      </header>

      <div
        className={`workspace-grid ${rightDockVisible ? "has-right-dock" : ""} ${isDualDock ? "has-dual-dock" : ""}`}
      >
        <main className="main-workspace" id="main-content">
          {!repo ? (
            <section className="welcome-empty-state" aria-label="Repository onboarding">
              <svg
                className="welcome-logo"
                width="36"
                height="36"
                viewBox="0 0 16 16"
                fill="none"
                aria-hidden="true"
              >
                <path d="M8 2L14.5 13.5H1.5L8 2Z" fill="currentColor" />
              </svg>
              <h1>Open a Git Repository</h1>
              <p className="muted-text">
                Code Deck runs locally with zero telemetry—inspect GitHub PRs, run AI review tours,
                manage worktrees, and preview localhost dev servers side-by-side.
              </p>
              <div className="welcome-actions">
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => void handleChooseRepo()}
                >
                  <FolderOpen size={16} aria-hidden="true" />
                  Open Git Repository
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => setSettingsOpen(true)}
                >
                  <Settings size={16} aria-hidden="true" />
                  Configure Proxy / Claude CLI
                </button>
              </div>

              {config.recentRepos.length > 0 && (
                <div className="recent-repos-box">
                  <h2>Recent Repositories</h2>
                  <ul className="recent-repos-list">
                    {config.recentRepos.map((path) => (
                      <li key={path}>
                        <button
                          type="button"
                          className="recent-repo-btn"
                          onClick={() => void openRepositoryPath(path)}
                        >
                          <FolderOpen size={14} aria-hidden="true" />
                          <span>{path}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </section>
          ) : mode === "prs" ? (
            <PrWorkspace
              repo={repo}
              ghStatus={
                envStatus?.ghStatus ?? {
                  installed: true,
                  authenticated: true,
                  summary: "",
                }
              }
              prs={prs}
              prsLoading={prsLoading}
              selectedPrNumber={selectedPrNumber}
              prDetail={prDetail}
              detailLoading={detailLoading}
              stateFilter={prStateFilter}
              onStateFilterChange={setPrStateFilter}
              onSelectPr={setSelectedPrNumber}
              onRefreshPrs={() => void refreshPrs(repo.path, prStateFilter)}
              onOpenNewPrModal={() => setCreatePrOpen(true)}
              onCheckoutWorktree={handleCheckoutPrWorktree}
              onSendToAgent={handleSendToAgent}
              onPrMutated={handlePrMutated}
              onNotify={notify}
            />
          ) : (
            <LocalChangesView
              repo={repo}
              worktrees={worktrees}
              activeWorktreePath={activeWorktreePath || repo.path}
              onSelectWorktree={setActiveWorktreePath}
              onOpenNewWorktreeModal={() => setNewWorktreeOpen(true)}
              onRefreshWorktrees={async () => {
                await refreshWorktrees(repo.path);
              }}
              onSendToAgent={handleSendToAgent}
              onNotify={notify}
            />
          )}
        </main>

        {renderRightDock && repo && (
          <aside
            className={`right-dock ${isDualDock ? "is-dual" : ""}`}
            aria-label="Agent and preview workspace"
            hidden={!rightDockVisible || undefined}
          >
            {showChat && (
              <AgentChat
                repoPath={activeWorktreePath || repo.path}
                config={config}
                models={models}
                activePreviewUrl={activePreviewUrl}
                externalPrompt={externalPrompt}
                onConsumeExternalPrompt={() => setExternalPrompt(null)}
                onModelChange={(model) => void handleModelChange(model)}
                onBrowserCheckModeChange={(nextMode) => void handleBrowserCheckModeChange(nextMode)}
                onNotify={notify}
              />
            )}
            {(showPreview || previewMounted) && (
              <LocalBrowserPane
                ref={browserPaneRef}
                onSendToAgent={handleSendToAgent}
                onActiveUrlChange={setActivePreviewUrl}
                hidden={!showPreview}
              />
            )}
          </aside>
        )}
      </div>

      <div className="toast-region" aria-live="polite" aria-atomic="true">
        {toast && (
          <div className={`toast-banner is-${toast.kind}`} role="status">
            <span>{toast.text}</span>
            <button
              type="button"
              className="icon-btn"
              aria-label="Dismiss notification"
              onClick={() => setToast(null)}
            >
              <X size={14} aria-hidden="true" />
            </button>
          </div>
        )}
      </div>

      <SettingsDialog
        open={settingsOpen}
        config={config}
        envStatus={envStatus}
        onSave={handleSaveConfig}
        onClose={() => setSettingsOpen(false)}
      />

      {repo && (
        <>
          <NewWorktreeDialog
            open={newWorktreeOpen}
            repoPath={repo.path}
            onCreated={(wt) => {
              notify(`Created worktree ${wt.branch ?? wt.path}`, "success");
              setActiveWorktreePath(wt.path);
              void refreshWorktrees(repo.path);
            }}
            onClose={() => setNewWorktreeOpen(false)}
          />

          <CreatePrDialog
            open={createPrOpen}
            repoPath={activeWorktreePath || repo.path}
            currentBranch={
              worktrees.find((w) => w.path === activeWorktreePath)?.branch ?? repo.branch
            }
            onCreated={(msg) => {
              notify(msg || "Pull request created.", "success");
              void refreshPrs(repo.path, prStateFilter);
            }}
            onClose={() => setCreatePrOpen(false)}
          />
        </>
      )}
    </div>
  );
}

export default App;
