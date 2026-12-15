import { useEffect, useId, useRef, useState } from "react";
import { RefreshCw, ShieldCheck, Sparkles, X } from "lucide-react";
import {
  createPr,
  createRunId,
  createWorktree,
  draftPrContent,
  formatError,
  listModels,
} from "../api";
import type {
  AgentBackend,
  AppConfig,
  BrowserCheckMode,
  BudgetMode,
  EnvironmentStatus,
  WorktreeInfo,
} from "../types";

interface ModalShellProps {
  open: boolean;
  title: string;
  onClose: () => void;
  children: React.ReactNode;
}

function ModalShell({ open, title, onClose, children }: ModalShellProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (open && !dialog.open) {
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  if (!open) {
    return null;
  }

  return (
    <dialog
      ref={dialogRef}
      className="modal-dialog"
      aria-labelledby={titleId}
      onClose={(event) => {
        event.currentTarget.returnValue = "";
        onClose();
      }}
    >
      <div className="modal-header">
        <h1 id={titleId} className="modal-title">
          {title}
        </h1>
        <button
          type="button"
          className="icon-btn"
          aria-label={`Close ${title}`}
          onClick={() => dialogRef.current?.close()}
        >
          <X size={16} aria-hidden="true" />
        </button>
      </div>
      <div className="modal-body">{children}</div>
    </dialog>
  );
}

interface SettingsDialogProps {
  open: boolean;
  config: AppConfig;
  envStatus: EnvironmentStatus | null;
  onSave: (config: AppConfig) => Promise<void>;
  onClose: () => void;
}

export function SettingsDialog({ open, config, envStatus, onSave, onClose }: SettingsDialogProps) {
  const [backend, setBackend] = useState<AgentBackend>(config.backend);
  const [baseUrl, setBaseUrl] = useState(config.baseUrl ?? "");
  const [apiKeyCommand, setApiKeyCommand] = useState(config.apiKeyCommand ?? "");
  const [tokenRefreshCommand, setTokenRefreshCommand] = useState(config.tokenRefreshCommand ?? "");
  const [model, setModel] = useState(config.model);
  const [exploreModel, setExploreModel] = useState(config.exploreModel ?? "haiku");
  const [effort, setEffort] = useState(config.effort);
  const [prPollSeconds, setPrPollSeconds] = useState(config.prPollSeconds);
  const [browserCheckMode, setBrowserCheckMode] = useState<BrowserCheckMode>(
    config.browserCheckMode ?? "auto",
  );
  const [dailyBudgetInput, setDailyBudgetInput] = useState(
    config.dailyBudgetUsd != null ? String(config.dailyBudgetUsd) : "",
  );
  const [budgetMode, setBudgetMode] = useState<BudgetMode>(config.budgetMode ?? "warn");
  const [autoApproveEdits, setAutoApproveEdits] = useState(config.autoApproveEdits ?? false);
  const [autoApproveCommands, setAutoApproveCommands] = useState(
    config.autoApproveCommands ?? false,
  );
  const [proxyModels, setProxyModels] = useState<string[]>([]);
  const [fetchingModels, setFetchingModels] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setBackend(config.backend);
      setBaseUrl(config.baseUrl ?? "");
      setApiKeyCommand(config.apiKeyCommand ?? "");
      setTokenRefreshCommand(config.tokenRefreshCommand ?? "");
      setModel(config.model);
      setExploreModel(config.exploreModel ?? "haiku");
      setEffort(config.effort);
      setPrPollSeconds(config.prPollSeconds);
      setBrowserCheckMode(config.browserCheckMode ?? "auto");
      setDailyBudgetInput(config.dailyBudgetUsd != null ? String(config.dailyBudgetUsd) : "");
      setBudgetMode(config.budgetMode ?? "warn");
      setAutoApproveEdits(config.autoApproveEdits ?? false);
      setAutoApproveCommands(config.autoApproveCommands ?? false);
      setError(null);
    }
  }, [open, config]);

  const handleFetchModels = async () => {
    setFetchingModels(true);
    setError(null);
    try {
      const models = await listModels();
      setProxyModels(models);
      if (models.length > 0 && !models.includes(model)) {
        setModel(models[0]);
      }
    } catch (err) {
      setError(formatError(err));
    } finally {
      setFetchingModels(false);
    }
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmedBudget = dailyBudgetInput.trim();
    let parsedBudget: number | null = null;
    if (trimmedBudget !== "") {
      const numericBudget = Number(trimmedBudget);
      if (!Number.isFinite(numericBudget) || numericBudget <= 0) {
        setError("Daily budget must be greater than $0.00 (or leave blank for unlimited).");
        return;
      }
      parsedBudget = numericBudget;
    }

    setSaving(true);
    setError(null);
    try {
      await onSave({
        ...config,
        backend,
        baseUrl: baseUrl.trim() || null,
        apiKeyCommand: apiKeyCommand.trim() || null,
        tokenRefreshCommand: tokenRefreshCommand.trim() || null,
        model: model.trim() || "sonnet",
        exploreModel: exploreModel.trim() || "haiku",
        effort,
        prPollSeconds,
        browserCheckMode,
        dailyBudgetUsd: parsedBudget,
        budgetMode,
        priceMultiplier: config.priceMultiplier ?? 1,
        autoApproveEdits,
        autoApproveCommands,
      });
      onClose();
    } catch (err) {
      setError(formatError(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <ModalShell open={open} title="Workspace & Agent Settings" onClose={onClose}>
      <form className="modal-form" onSubmit={(e) => void handleSubmit(e)}>
        <div className="field-group">
          <label htmlFor="settings-backend">Agent Backend</label>
          <select
            id="settings-backend"
            autoFocus
            value={backend}
            onChange={(e) => setBackend(e.target.value as AgentBackend)}
          >
            <option value="claude_cli">Claude CLI (Local Binary)</option>
            <option value="direct_proxy">Direct Anthropic / Bedrock Proxy</option>
          </select>
        </div>

        <div className="field-group">
          <label htmlFor="settings-base-url">Proxy Base URL (HTTPS or localhost only)</label>
          <input
            id="settings-base-url"
            type="url"
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.target.value)}
            placeholder="https://proxy.internal/v1 or http://localhost:4000"
          />
        </div>

        <div className="field-group">
          <label htmlFor="settings-api-key-cmd">API Key Command</label>
          <input
            id="settings-api-key-cmd"
            type="text"
            value={apiKeyCommand}
            onChange={(e) => setApiKeyCommand(e.target.value)}
            placeholder="e.g. security find-generic-password -w -s bedrock-key"
          />
        </div>

        <div className="field-group">
          <label htmlFor="settings-token-cmd">Token Refresh Command</label>
          <input
            id="settings-token-cmd"
            type="text"
            value={tokenRefreshCommand}
            onChange={(e) => setTokenRefreshCommand(e.target.value)}
            placeholder="Optional command run on 401/expired credentials"
          />
        </div>

        <div className="field-row">
          <div className="field-group">
            <label htmlFor="settings-model">Model</label>
            <div className="inline-input-action">
              <input
                id="settings-model"
                type="text"
                value={model}
                onChange={(e) => setModel(e.target.value)}
                list="settings-model-options"
              />
              <datalist id="settings-model-options">
                {Array.from(new Set(["sonnet", "opus", "haiku", ...proxyModels])).map((item) => (
                  <option key={item} value={item} />
                ))}
              </datalist>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => void handleFetchModels()}
                disabled={fetchingModels}
              >
                <RefreshCw size={14} aria-hidden="true" />
                {fetchingModels ? "Fetching..." : "Fetch Proxy Models"}
              </button>
            </div>
          </div>
        </div>

        <div className="field-group">
          <label htmlFor="settings-explore-model">Explore / Fast Model</label>
          <input
            id="settings-explore-model"
            type="text"
            value={exploreModel}
            onChange={(e) => setExploreModel(e.target.value)}
            list="settings-model-options"
            placeholder="haiku"
          />
          <span className="field-hint">
            Used for read-heavy exploration and context compaction to keep costs low
          </span>
        </div>

        <div className="field-row two-col">
          <div className="field-group">
            <label htmlFor="settings-effort">Reasoning Effort</label>
            <select id="settings-effort" value={effort} onChange={(e) => setEffort(e.target.value)}>
              <option value="low">Low</option>
              <option value="medium">Medium</option>
              <option value="high">High</option>
            </select>
          </div>

          <div className="field-group">
            <label htmlFor="settings-poll">GitHub PR Polling</label>
            <select
              id="settings-poll"
              value={prPollSeconds}
              onChange={(e) => setPrPollSeconds(Number(e.target.value))}
            >
              <option value={0}>Manual only (Polite default)</option>
              <option value={120}>Every 2 minutes</option>
              <option value={300}>Every 5 minutes</option>
            </select>
          </div>
        </div>

        <div className="field-group">
          <label htmlFor="settings-browser-check">Browser Self-Check Mode</label>
          <select
            id="settings-browser-check"
            value={browserCheckMode}
            onChange={(e) => setBrowserCheckMode(e.target.value as BrowserCheckMode)}
          >
            <option value="auto">Auto after UI edits</option>
            <option value="manual">Manual only</option>
            <option value="off">Off</option>
          </select>
        </div>

        <div className="field-row two-col">
          <div className="field-group">
            <label htmlFor="settings-daily-budget">Daily Budget (USD)</label>
            <input
              id="settings-daily-budget"
              type="number"
              min="0"
              step="0.01"
              value={dailyBudgetInput}
              onChange={(e) => setDailyBudgetInput(e.target.value)}
              placeholder="Unlimited"
            />
          </div>

          <div className="field-group">
            <label htmlFor="settings-budget-mode">When Budget Reached</label>
            <select
              id="settings-budget-mode"
              value={budgetMode}
              onChange={(e) => setBudgetMode(e.target.value as BudgetMode)}
            >
              <option value="warn">Warn</option>
              <option value="stop">Stop</option>
            </select>
          </div>
        </div>

        <div className="field-group">
          <span className="field-group-label">Direct Proxy Agent Approvals</span>
          <div className="checkbox-row">
            <input
              id="settings-auto-approve-edits"
              type="checkbox"
              checked={autoApproveEdits}
              onChange={(e) => setAutoApproveEdits(e.target.checked)}
            />
            <label htmlFor="settings-auto-approve-edits">Auto-approve file edits</label>
          </div>
          <div className="checkbox-row">
            <input
              id="settings-auto-approve-commands"
              type="checkbox"
              checked={autoApproveCommands}
              onChange={(e) => setAutoApproveCommands(e.target.checked)}
            />
            <label htmlFor="settings-auto-approve-commands">Auto-approve shell commands</label>
          </div>
        </div>

        {envStatus && (
          <section className="security-summary-box" aria-label="Security and network boundary">
            <h2 className="security-summary-heading">
              <ShieldCheck size={15} aria-hidden="true" />
              Security & Network Boundary
            </h2>
            <ul className="security-summary-list">
              <li>
                <strong>Zero Telemetry:</strong>{" "}
                {envStatus.zeroTelemetry ? "Enforced (local-only threads & config)" : "Disabled"}
              </li>
              <li>
                <strong>Allowed Proxy Host:</strong>{" "}
                {envStatus.allowedProxyHost ?? "None configured (HTTPS or loopback only)"}
              </li>
              <li>
                <strong>Git CLI:</strong> {envStatus.gitInstalled ? "Installed" : "Missing"}
              </li>
              <li>
                <strong>GitHub CLI:</strong>{" "}
                {envStatus.ghStatus.installed
                  ? `${envStatus.ghStatus.authenticated ? "Authenticated" : "Unauthenticated"} — ${envStatus.ghStatus.summary}`
                  : "Not installed"}
              </li>
              <li>
                <strong>Claude CLI:</strong> {envStatus.claudeInstalled ? "Installed" : "Not found"}
              </li>
            </ul>
          </section>
        )}

        {error && (
          <p className="inline-error" role="alert">
            {error}
          </p>
        )}

        <div className="modal-actions">
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={saving}>
            {saving ? "Saving..." : "Save Settings"}
          </button>
        </div>
      </form>
    </ModalShell>
  );
}

interface NewWorktreeDialogProps {
  open: boolean;
  repoPath: string;
  onCreated: (worktree: WorktreeInfo) => void;
  onClose: () => void;
}

export function NewWorktreeDialog({ open, repoPath, onCreated, onClose }: NewWorktreeDialogProps) {
  const [branch, setBranch] = useState("");
  const [baseRef, setBaseRef] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setBranch("");
      setBaseRef("");
      setError(null);
    }
  }, [open]);

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!branch.trim()) {
      setError("Branch name is required.");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const created = await createWorktree(repoPath, branch.trim(), baseRef.trim() || null);
      onCreated(created);
      onClose();
    } catch (err) {
      setError(formatError(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <ModalShell open={open} title="Create Git Worktree" onClose={onClose}>
      <form className="modal-form" onSubmit={(e) => void handleSubmit(e)}>
        <div className="field-group">
          <label htmlFor="wt-branch">Branch Name</label>
          <input
            id="wt-branch"
            type="text"
            required
            autoFocus
            value={branch}
            onChange={(e) => setBranch(e.target.value)}
            placeholder="feat/review-tour"
          />
        </div>

        <div className="field-group">
          <label htmlFor="wt-base">Base Ref (optional)</label>
          <input
            id="wt-base"
            type="text"
            value={baseRef}
            onChange={(e) => setBaseRef(e.target.value)}
            placeholder="main"
          />
        </div>

        {error && (
          <p className="inline-error" role="alert">
            {error}
          </p>
        )}

        <div className="modal-actions">
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={submitting}>
            {submitting ? "Creating..." : "Create Worktree"}
          </button>
        </div>
      </form>
    </ModalShell>
  );
}

interface CreatePrDialogProps {
  open: boolean;
  repoPath: string;
  currentBranch: string;
  onCreated: (urlOrMessage: string) => void;
  onClose: () => void;
}

export function CreatePrDialog({
  open,
  repoPath,
  currentBranch,
  onCreated,
  onClose,
}: CreatePrDialogProps) {
  const [base, setBase] = useState("main");
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [draft, setDraft] = useState(false);
  const [drafting, setDrafting] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setBase("main");
      setTitle("");
      setBody("");
      setDraft(false);
      setError(null);
    }
  }, [open]);

  const handleAutoDraft = async () => {
    setDrafting(true);
    setError(null);
    try {
      const drafted = await draftPrContent(repoPath, base.trim() || null, createRunId());
      setTitle(drafted.title);
      setBody(drafted.body);
    } catch (err) {
      setError(formatError(err));
    } finally {
      setDrafting(false);
    }
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!title.trim()) {
      setError("PR title is required.");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const result = await createPr(repoPath, title.trim(), body, base.trim() || null, draft);
      onCreated(result);
      onClose();
    } catch (err) {
      setError(formatError(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <ModalShell open={open} title={`New Pull Request (${currentBranch})`} onClose={onClose}>
      <form className="modal-form" onSubmit={(e) => void handleSubmit(e)}>
        <div className="field-row align-end">
          <div className="field-group">
            <label htmlFor="pr-base">Base Branch</label>
            <input
              id="pr-base"
              type="text"
              value={base}
              onChange={(e) => setBase(e.target.value)}
              placeholder="main"
            />
          </div>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => void handleAutoDraft()}
            disabled={drafting}
          >
            <Sparkles size={14} aria-hidden="true" />
            {drafting ? "Drafting..." : "Auto-draft from branch diff"}
          </button>
        </div>

        <div className="field-group">
          <label htmlFor="pr-title">Title</label>
          <input
            id="pr-title"
            type="text"
            required
            autoFocus
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="feat: concise pull request title"
          />
        </div>

        <div className="field-group">
          <label htmlFor="pr-body">Description (Markdown)</label>
          <textarea
            id="pr-body"
            rows={8}
            value={body}
            onChange={(e) => setBody(e.target.value)}
            placeholder="Summary, key changes, and verification steps..."
          />
        </div>

        <div className="checkbox-row">
          <input
            id="pr-draft"
            type="checkbox"
            checked={draft}
            onChange={(e) => setDraft(e.target.checked)}
          />
          <label htmlFor="pr-draft">Create as draft pull request</label>
        </div>

        {error && (
          <p className="inline-error" role="alert">
            {error}
          </p>
        )}

        <div className="modal-actions">
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={submitting}>
            {submitting ? "Creating PR..." : "Create Pull Request"}
          </button>
        </div>
      </form>
    </ModalShell>
  );
}
