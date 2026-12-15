import { useCallback, useEffect, useId, useState } from "react";
import {
  Check,
  FolderGit2,
  GitBranch,
  GitCommitHorizontal,
  Plus,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { commitAndPush, formatError, getLocalDiff, removeWorktree } from "../api";
import type { LocalDiffSummary, RepoInfo, WorktreeInfo } from "../types";
import { DiffViewer } from "./DiffViewer";

interface LocalChangesViewProps {
  repo: RepoInfo;
  worktrees: WorktreeInfo[];
  activeWorktreePath: string;
  onSelectWorktree: (path: string) => void;
  onOpenNewWorktreeModal: () => void;
  onRefreshWorktrees: () => Promise<void>;
  onSendToAgent: (prompt: string, autoSend?: boolean) => void;
  onNotify: (message: string, kind?: "info" | "success" | "error") => void;
}

export function LocalChangesView({
  repo,
  worktrees,
  activeWorktreePath,
  onSelectWorktree,
  onOpenNewWorktreeModal,
  onRefreshWorktrees,
  onSendToAgent,
  onNotify,
}: LocalChangesViewProps) {
  const [diffSummary, setDiffSummary] = useState<LocalDiffSummary | null>(null);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [diffTab, setDiffTab] = useState<"unstaged" | "staged">("unstaged");
  const [commitMessage, setCommitMessage] = useState("");
  const [stageAll, setStageAll] = useState(true);
  const [pushAfter, setPushAfter] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [removingPath, setRemovingPath] = useState<string | null>(null);

  const commitMsgId = useId();
  const stageAllId = useId();
  const pushAfterId = useId();

  const loadLocalDiff = useCallback(async () => {
    setLoadingDiff(true);
    try {
      const data = await getLocalDiff(activeWorktreePath);
      setDiffSummary(data);
    } catch (err) {
      onNotify(formatError(err), "error");
    } finally {
      setLoadingDiff(false);
    }
  }, [activeWorktreePath, onNotify]);

  useEffect(() => {
    void loadLocalDiff();
  }, [loadLocalDiff]);

  const handleRemoveWorktree = async (wt: WorktreeInfo, force = false) => {
    setRemovingPath(wt.path);
    try {
      await removeWorktree(repo.path, wt.path, force);
      onNotify(`Removed worktree ${wt.branch ?? wt.path}`, "success");
      if (activeWorktreePath === wt.path) {
        onSelectWorktree(repo.path);
      }
      await onRefreshWorktrees();
    } catch (err) {
      const msg = formatError(err);
      if (
        !force &&
        (msg.toLowerCase().includes("untracked") || msg.toLowerCase().includes("modified"))
      ) {
        onNotify(`${msg} — try Force Remove if safe to discard.`, "error");
      } else {
        onNotify(msg, "error");
      }
    } finally {
      setRemovingPath(null);
    }
  };

  const handleCommit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!commitMessage.trim()) {
      onNotify("Commit message cannot be empty.", "error");
      return;
    }
    setCommitting(true);
    try {
      const output = await commitAndPush(
        activeWorktreePath,
        commitMessage.trim(),
        stageAll,
        pushAfter,
      );
      setCommitMessage("");
      onNotify(output || "Committed changes.", "success");
      await Promise.all([loadLocalDiff(), onRefreshWorktrees()]);
    } catch (err) {
      onNotify(formatError(err), "error");
    } finally {
      setCommitting(false);
    }
  };

  const activeDiffText =
    diffTab === "unstaged" ? (diffSummary?.unstagedDiff ?? "") : (diffSummary?.stagedDiff ?? "");

  return (
    <div className="local-changes-view">
      <section className="card-section" aria-label="Git worktrees">
        <header className="section-header">
          <div className="section-title-row">
            <FolderGit2 size={16} aria-hidden="true" />
            <h2>Git Worktrees ({worktrees.length})</h2>
          </div>
          <div className="section-actions">
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => void onRefreshWorktrees()}
            >
              <RefreshCw size={14} aria-hidden="true" />
              Refresh
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={onOpenNewWorktreeModal}
            >
              <Plus size={14} aria-hidden="true" />
              New Worktree
            </button>
          </div>
        </header>

        <ul className="worktree-list">
          {worktrees.map((wt) => {
            const isActive = wt.path === activeWorktreePath;
            return (
              <li key={wt.path} className={`worktree-item ${isActive ? "is-active" : ""}`}>
                <div className="worktree-info">
                  <div className="worktree-top">
                    <GitBranch size={14} aria-hidden="true" />
                    <strong>{wt.branch ?? (wt.isDetached ? "Detached HEAD" : "HEAD")}</strong>
                    <code className="commit-chip">{wt.head}</code>
                    {wt.isMain && <span className="badge badge-neutral">Main</span>}
                    {isActive && <span className="badge badge-accent">Active</span>}
                  </div>
                  <div className="worktree-path">{wt.path}</div>
                </div>

                <div className="worktree-actions">
                  {!isActive && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-xs"
                      onClick={() => onSelectWorktree(wt.path)}
                    >
                      <Check size={13} aria-hidden="true" />
                      Switch
                    </button>
                  )}
                  {!wt.isMain && (
                    <>
                      <button
                        type="button"
                        className="btn btn-ghost btn-xs"
                        disabled={removingPath === wt.path}
                        onClick={() => void handleRemoveWorktree(wt, false)}
                      >
                        <Trash2 size={13} aria-hidden="true" />
                        Remove
                      </button>
                      <button
                        type="button"
                        className="btn btn-danger-ghost btn-xs"
                        disabled={removingPath === wt.path}
                        onClick={() => void handleRemoveWorktree(wt, true)}
                      >
                        Force
                      </button>
                    </>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      </section>

      <div className="local-split-grid">
        <section className="card-section" aria-label="Working tree status and commit">
          <header className="section-header">
            <div className="section-title-row">
              <GitCommitHorizontal size={16} aria-hidden="true" />
              <h2>Commit &amp; Push</h2>
            </div>
            <button
              type="button"
              className="btn btn-ghost btn-xs"
              onClick={() => void loadLocalDiff()}
              disabled={loadingDiff}
            >
              <RefreshCw size={13} aria-hidden="true" />
              Reload Status
            </button>
          </header>

          {diffSummary && diffSummary.statusLines.length > 0 ? (
            <ul className="status-lines-list">
              {diffSummary.statusLines.map((line, idx) => (
                <li key={`${idx}-${line}`}>
                  <code>{line}</code>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted-text">Working tree is clean in {activeWorktreePath}.</p>
          )}

          <form className="commit-form" onSubmit={(e) => void handleCommit(e)}>
            <div className="field-group">
              <label htmlFor={commitMsgId}>Commit Message</label>
              <textarea
                id={commitMsgId}
                rows={3}
                value={commitMessage}
                onChange={(e) => setCommitMessage(e.target.value)}
                placeholder="feat: describe your local changes"
              />
            </div>

            <div className="commit-options-row">
              <div className="checkbox-row">
                <input
                  id={stageAllId}
                  type="checkbox"
                  checked={stageAll}
                  onChange={(e) => setStageAll(e.target.checked)}
                />
                <label htmlFor={stageAllId}>Stage all changes (-A)</label>
              </div>
              <div className="checkbox-row">
                <input
                  id={pushAfterId}
                  type="checkbox"
                  checked={pushAfter}
                  onChange={(e) => setPushAfter(e.target.checked)}
                />
                <label htmlFor={pushAfterId}>Push to origin (-u)</label>
              </div>
            </div>

            <div className="commit-actions">
              <button
                type="submit"
                className="btn btn-primary"
                disabled={committing || !commitMessage.trim()}
              >
                {committing ? "Working..." : pushAfter ? "Commit & Push" : "Commit"}
              </button>
            </div>
          </form>
        </section>
      </div>

      <section className="card-section diff-section" aria-label="Local diff">
        <header className="section-header">
          <div className="segmented-control" role="group" aria-label="Local diff scope">
            <button
              type="button"
              className="seg-btn"
              aria-pressed={diffTab === "unstaged"}
              onClick={() => setDiffTab("unstaged")}
            >
              Unstaged Diff
            </button>
            <button
              type="button"
              className="seg-btn"
              aria-pressed={diffTab === "staged"}
              onClick={() => setDiffTab("staged")}
            >
              Staged Diff
            </button>
          </div>
        </header>

        <DiffViewer
          diff={activeDiffText}
          emptyMessage={`No ${diffTab} changes in this worktree.`}
          onAskAgent={(prompt) => onSendToAgent(prompt, false)}
        />
      </section>
    </div>
  );
}
