import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  Bot,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FileDiff,
  GitBranch,
  GitMerge,
  GitPullRequest,
  ListChecks,
  MessageSquare,
  Plus,
  RefreshCw,
  Route,
  Search,
  Sparkles,
  Square,
  Wrench,
} from "lucide-react";
import {
  cancelAgentRun,
  createRunId,
  explainPr,
  formatError,
  generatePrReviewGuide,
  getPrFailedLogs,
  listenAgentStream,
  mergePr,
  openExternalUrl,
  submitPrReview,
} from "../api";
import type {
  GhStatus,
  PrCommentItem,
  PrDetail,
  PrMergeMethod,
  PrReviewEvent,
  PrStateFilter,
  PrSummary,
  RepoInfo,
  ReviewGuideStep,
} from "../types";
import { MarkdownView } from "../utils/markdown";
import { DiffViewer } from "./DiffViewer";

type PrTabId = "overview" | "explain" | "guide" | "diff" | "comments";

const PR_TABS: { id: PrTabId; label: string }[] = [
  { id: "overview", label: "Overview & Checks" },
  { id: "explain", label: "Explain PR" },
  { id: "guide", label: "Review Guide" },
  { id: "diff", label: "Files & Diff" },
  { id: "comments", label: "Comments" },
];

interface PrWorkspaceProps {
  repo: RepoInfo;
  ghStatus: GhStatus;
  prs: PrSummary[];
  prsLoading: boolean;
  selectedPrNumber: number | null;
  prDetail: PrDetail | null;
  detailLoading: boolean;
  stateFilter: PrStateFilter;
  onStateFilterChange: (state: PrStateFilter) => void;
  onSelectPr: (number: number) => void;
  onRefreshPrs: () => void;
  onOpenNewPrModal: () => void;
  onCheckoutWorktree: (number: number) => Promise<void>;
  onSendToAgent: (prompt: string, autoSend?: boolean) => void;
  onPrMutated: () => Promise<void>;
  onNotify: (message: string, kind?: "info" | "success" | "error") => void;
}

function renderChecksStatus(checksState: string) {
  switch (checksState) {
    case "SUCCESS":
      return (
        <span className="inline-status is-ok">
          <span className="status-dot is-ok" aria-hidden="true" />
          Checks passed
        </span>
      );
    case "FAILURE":
      return (
        <span className="inline-status is-bad">
          <span className="status-dot is-bad" aria-hidden="true" />
          Checks failing
        </span>
      );
    case "PENDING":
      return (
        <span className="inline-status is-warn">
          <span className="status-dot is-warn" aria-hidden="true" />
          Checks pending
        </span>
      );
    default:
      return null;
  }
}

function renderReviewDecisionStatus(decision: string) {
  if (decision === "APPROVED") {
    return (
      <span className="inline-status is-ok">
        <span className="status-dot is-ok" aria-hidden="true" />
        Approved
      </span>
    );
  }
  if (decision === "CHANGES_REQUESTED") {
    return (
      <span className="inline-status is-bad">
        <span className="status-dot is-bad" aria-hidden="true" />
        Changes requested
      </span>
    );
  }
  if (decision === "REVIEW_REQUIRED") {
    return <span className="inline-status">Review required</span>;
  }
  return null;
}

function formatCommentsForAgent(pr: PrSummary, comments: PrCommentItem[]): string {
  const lines = comments.map((c) => {
    const loc = c.path && c.line !== null ? ` (${c.path}:${c.line})` : c.path ? ` (${c.path})` : "";
    return `- @${c.author}${loc}: ${c.body.trim()}`;
  });
  return [
    `Address the following review comments on PR #${pr.number} (${pr.title}, branch \`${pr.headRefName}\`):`,
    "Inspect each referenced file, apply a clean fix, and run tests.",
    "",
    lines.length > 0 ? lines.join("\n") : "(no comments selected)",
  ].join("\n");
}

export function PrWorkspace({
  repo,
  ghStatus,
  prs,
  prsLoading,
  selectedPrNumber,
  prDetail,
  detailLoading,
  stateFilter,
  onStateFilterChange,
  onSelectPr,
  onRefreshPrs,
  onOpenNewPrModal,
  onCheckoutWorktree,
  onSendToAgent,
  onPrMutated,
  onNotify,
}: PrWorkspaceProps) {
  const [searchQuery, setSearchQuery] = useState("");
  const [activeTab, setActiveTab] = useState<PrTabId>("overview");

  // Explain PR state (keyed by PR number)
  const [explainByPr, setExplainByPr] = useState<Record<number, string>>({});
  const [explainRunning, setExplainRunning] = useState(false);
  const [explainRunId, setExplainRunId] = useState<string | null>(null);
  const explainRunIdRef = useRef<string | null>(null);
  const explainPrNumberRef = useRef<number | null>(null);

  // Review Guide state (keyed by PR number)
  const [guideByPr, setGuideByPr] = useState<Record<number, ReviewGuideStep[]>>({});
  const [guideLoading, setGuideLoading] = useState(false);

  // Diff jump target from Review Guide
  const [diffHighlightFile, setDiffHighlightFile] = useState<string | null>(null);
  const [diffHighlightLine, setDiffHighlightLine] = useState<number | null>(null);

  // Failed CI logs state
  const [failedLogsOpen, setFailedLogsOpen] = useState(false);
  const [failedLogs, setFailedLogs] = useState<string | null>(null);
  const [loadingLogs, setLoadingLogs] = useState(false);

  // Review / Merge inline panels
  const [reviewPanelOpen, setReviewPanelOpen] = useState(false);
  const [reviewEvent, setReviewEvent] = useState<PrReviewEvent>("comment");
  const [reviewBody, setReviewBody] = useState("");
  const [submittingReview, setSubmittingReview] = useState(false);

  const [mergePanelOpen, setMergePanelOpen] = useState(false);
  const [mergeMethod, setMergeMethod] = useState<PrMergeMethod>("squash");
  const [merging, setMerging] = useState(false);

  // Selected comments for sending to agent
  const [selectedCommentIds, setSelectedCommentIds] = useState<Set<string>>(new Set());
  const [checkingOut, setCheckingOut] = useState(false);
  const [fetchingCiForAgent, setFetchingCiForAgent] = useState(false);

  const searchInputId = useId();
  const stateSelectId = useId();
  const reviewEventId = useId();
  const reviewBodyId = useId();
  const mergeMethodId = useId();
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    explainRunIdRef.current = explainRunId;
  }, [explainRunId]);

  useEffect(() => {
    // Reset transient inline panels when switching PRs
    setFailedLogsOpen(false);
    setFailedLogs(null);
    setReviewPanelOpen(false);
    setMergePanelOpen(false);
    setSelectedCommentIds(new Set());
    setDiffHighlightFile(null);
    setDiffHighlightLine(null);
  }, [selectedPrNumber]);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let disposed = false;

    void listenAgentStream((payload) => {
      if (disposed || payload.runId !== explainRunIdRef.current) return;
      if (payload.error) {
        onNotify(payload.error, "error");
      }
      if (payload.text && payload.kind !== "tool" && payload.kind !== "tool_use") {
        const targetPr = explainPrNumberRef.current;
        if (targetPr !== null) {
          setExplainByPr((prev) => ({
            ...prev,
            [targetPr]: (prev[targetPr] ?? "") + payload.text,
          }));
        }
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

  const filteredPrs = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return prs;
    return prs.filter(
      (pr) =>
        pr.title.toLowerCase().includes(q) ||
        `#${pr.number}`.includes(q) ||
        pr.author.toLowerCase().includes(q) ||
        pr.headRefName.toLowerCase().includes(q),
    );
  }, [prs, searchQuery]);

  const handleExplainPr = async () => {
    if (!prDetail || explainRunning) return;
    const prNum = prDetail.summary.number;
    const runId = createRunId();
    setActiveTab("explain");
    setExplainByPr((prev) => ({ ...prev, [prNum]: "" }));
    setExplainRunning(true);
    setExplainRunId(runId);
    explainRunIdRef.current = runId;
    explainPrNumberRef.current = prNum;

    try {
      const result = await explainPr(repo.path, prNum, runId);
      setExplainByPr((prev) => ({
        ...prev,
        [prNum]: result.text || prev[prNum] || "",
      }));
    } catch (err) {
      onNotify(formatError(err), "error");
    } finally {
      setExplainRunning(false);
      setExplainRunId(null);
      explainRunIdRef.current = null;
      explainPrNumberRef.current = null;
    }
  };

  const handleCancelExplain = async () => {
    if (!explainRunId) return;
    try {
      await cancelAgentRun(explainRunId);
      onNotify("Stopped PR explanation stream.", "info");
    } catch (err) {
      onNotify(formatError(err), "error");
    }
  };

  const handleGenerateGuide = async () => {
    if (!prDetail || guideLoading) return;
    const prNum = prDetail.summary.number;
    setActiveTab("guide");
    setGuideLoading(true);
    try {
      const steps = await generatePrReviewGuide(repo.path, prNum, createRunId());
      setGuideByPr((prev) => ({ ...prev, [prNum]: steps }));
    } catch (err) {
      onNotify(formatError(err), "error");
    } finally {
      setGuideLoading(false);
    }
  };

  const handleJumpToStep = (step: ReviewGuideStep) => {
    setDiffHighlightFile(step.file || null);
    setDiffHighlightLine(step.startLine ?? null);
    setActiveTab("diff");
  };

  const handleToggleFailedLogs = async () => {
    if (!prDetail) return;
    const nextOpen = !failedLogsOpen;
    setFailedLogsOpen(nextOpen);
    if (nextOpen && failedLogs === null) {
      setLoadingLogs(true);
      try {
        const logs = await getPrFailedLogs(repo.path, prDetail.summary.number);
        setFailedLogs(logs);
      } catch (err) {
        setFailedLogs(formatError(err));
      } finally {
        setLoadingLogs(false);
      }
    }
  };

  const handleFixFailingCi = async () => {
    if (!prDetail || fetchingCiForAgent) return;
    setFetchingCiForAgent(true);
    try {
      const logs = failedLogs ?? (await getPrFailedLogs(repo.path, prDetail.summary.number));
      setFailedLogs(logs);
      const prompt = [
        `CI checks are failing on PR #${prDetail.summary.number} (${prDetail.summary.title}, branch \`${prDetail.summary.headRefName}\`).`,
        "Diagnose the root cause from the failed GitHub Actions logs below, fix the code or tests in this worktree, and verify locally.",
        "",
        "```",
        logs,
        "```",
      ].join("\n");
      onSendToAgent(prompt, true);
    } catch (err) {
      onNotify(formatError(err), "error");
    } finally {
      setFetchingCiForAgent(false);
    }
  };

  const handleAddressComments = () => {
    if (!prDetail) return;
    const chosen =
      selectedCommentIds.size > 0
        ? prDetail.comments.filter((c) => selectedCommentIds.has(c.id))
        : prDetail.comments;
    onSendToAgent(formatCommentsForAgent(prDetail.summary, chosen), true);
  };

  const handleCheckout = async () => {
    if (!prDetail || checkingOut) return;
    setCheckingOut(true);
    try {
      await onCheckoutWorktree(prDetail.summary.number);
    } finally {
      setCheckingOut(false);
    }
  };

  const handleSubmitReview = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!prDetail) return;
    setSubmittingReview(true);
    try {
      const out = await submitPrReview(repo.path, prDetail.summary.number, reviewEvent, reviewBody);
      onNotify(out || `Submitted ${reviewEvent} review.`, "success");
      setReviewBody("");
      setReviewPanelOpen(false);
      await onPrMutated();
    } catch (err) {
      onNotify(formatError(err), "error");
    } finally {
      setSubmittingReview(false);
    }
  };

  const handleMerge = async () => {
    if (!prDetail) return;
    setMerging(true);
    try {
      const out = await mergePr(repo.path, prDetail.summary.number, mergeMethod);
      onNotify(out || `Merged PR #${prDetail.summary.number}.`, "success");
      setMergePanelOpen(false);
      await onPrMutated();
    } catch (err) {
      onNotify(formatError(err), "error");
    } finally {
      setMerging(false);
    }
  };

  const handleTabKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLButtonElement>, idx: number) => {
      let nextIdx: number | null = null;
      if (event.key === "ArrowRight") nextIdx = (idx + 1) % PR_TABS.length;
      else if (event.key === "ArrowLeft") nextIdx = (idx - 1 + PR_TABS.length) % PR_TABS.length;
      else if (event.key === "Home") nextIdx = 0;
      else if (event.key === "End") nextIdx = PR_TABS.length - 1;

      if (nextIdx !== null) {
        event.preventDefault();
        setActiveTab(PR_TABS[nextIdx].id);
        tabRefs.current[nextIdx]?.focus();
      }
    },
    [],
  );

  const toggleCommentSelect = (id: string) => {
    setSelectedCommentIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const activePrNum = prDetail?.summary.number ?? null;
  const explainText = activePrNum !== null ? (explainByPr[activePrNum] ?? "") : "";
  const guideSteps = activePrNum !== null ? (guideByPr[activePrNum] ?? []) : [];

  return (
    <div className="pr-workspace">
      <section className="pr-list-column" aria-label="Pull request list">
        <div className="pr-list-controls">
          <div className="search-field">
            <Search size={13} aria-hidden="true" className="search-icon" />
            <label htmlFor={searchInputId} className="visually-hidden">
              Filter pull requests
            </label>
            <input
              id={searchInputId}
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search pull requests..."
            />
          </div>

          <div className="pr-filter-row">
            <label htmlFor={stateSelectId} className="visually-hidden">
              PR state filter
            </label>
            <select
              id={stateSelectId}
              value={stateFilter}
              onChange={(e) => onStateFilterChange(e.target.value as PrStateFilter)}
            >
              <option value="open">Open</option>
              <option value="closed">Closed</option>
              <option value="merged">Merged</option>
              <option value="all">All</option>
            </select>

            <button
              type="button"
              className="icon-btn icon-btn-bordered"
              onClick={onRefreshPrs}
              disabled={prsLoading}
              aria-label="Refresh pull requests"
              title="Refresh pull requests"
            >
              <RefreshCw size={13} aria-hidden="true" />
            </button>

            <button
              type="button"
              className="icon-btn icon-btn-bordered"
              onClick={onOpenNewPrModal}
              aria-label="New PR"
              title="New PR"
            >
              <Plus size={14} aria-hidden="true" />
            </button>
          </div>
        </div>

        {!ghStatus.installed || !ghStatus.authenticated ? (
          <div className="gh-warning-box" role="status">
            <AlertTriangle size={15} aria-hidden="true" />
            <div>
              <strong>GitHub CLI unavailable</strong>
              <p>{ghStatus.summary}</p>
            </div>
          </div>
        ) : prsLoading && prs.length === 0 ? (
          <p className="empty-hint">Loading pull requests...</p>
        ) : filteredPrs.length === 0 ? (
          <p className="empty-hint">No pull requests match the current filter.</p>
        ) : (
          <ul className="pr-list">
            {filteredPrs.map((pr) => {
              const isSelected = pr.number === selectedPrNumber;
              return (
                <li key={pr.number}>
                  <button
                    type="button"
                    className={`pr-list-item ${isSelected ? "is-selected" : ""}`}
                    onClick={() => onSelectPr(pr.number)}
                  >
                    <div className="pr-item-top">
                      <span className="pr-number">#{pr.number}</span>
                      <span className="pr-title">{pr.title}</span>
                    </div>
                    <div className="pr-item-meta">
                      <span>@{pr.author}</span>
                      <span className="meta-dot" aria-hidden="true">
                        ·
                      </span>
                      <span className="pr-diff-stats">
                        <span className="stat-add">+{pr.additions}</span>{" "}
                        <span className="stat-del">−{pr.deletions}</span>
                      </span>
                      {pr.isDraft && (
                        <>
                          <span className="meta-dot" aria-hidden="true">
                            ·
                          </span>
                          <span>Draft</span>
                        </>
                      )}
                      {pr.checksState && pr.checksState !== "NONE" && (
                        <span
                          className={`status-dot ml-auto ${
                            pr.checksState === "SUCCESS"
                              ? "is-ok"
                              : pr.checksState === "FAILURE"
                                ? "is-bad"
                                : "is-warn"
                          }`}
                          title={`Checks: ${pr.checksState.toLowerCase()}`}
                          aria-label={`Checks ${pr.checksState.toLowerCase()}`}
                        />
                      )}
                    </div>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section className="pr-detail-column" aria-label="Pull request details">
        {detailLoading && !prDetail ? (
          <div className="empty-state-panel">
            <p className="muted-text">Loading pull request details...</p>
          </div>
        ) : !prDetail ? (
          <div className="empty-state-panel">
            <GitPullRequest size={30} aria-hidden="true" />
            <h2>Select a Pull Request</h2>
            <p className="muted-text">
              Inspect diffs, run an AI Review Guide tour, address comments, or check out an isolated
              worktree.
            </p>
          </div>
        ) : (
          <>
            <header className="pr-detail-header">
              <div className="pr-detail-header-inner">
                <div className="pr-detail-title-row">
                  <h2 className="pr-detail-title">{prDetail.summary.title}</h2>
                  <span className="pr-state-tag">{prDetail.summary.state}</span>
                  {prDetail.summary.isDraft && <span className="pr-state-tag">Draft</span>}
                </div>

                <div className="pr-detail-submeta">
                  <span className="pr-number-lg">#{prDetail.summary.number}</span>
                  <span className="meta-dot" aria-hidden="true">
                    ·
                  </span>
                  <span>
                    <code>{prDetail.summary.headRefName}</code> →{" "}
                    <code>{prDetail.summary.baseRefName}</code>
                  </span>
                  <span className="meta-dot" aria-hidden="true">
                    ·
                  </span>
                  <span>@{prDetail.summary.author}</span>
                  <span className="meta-dot" aria-hidden="true">
                    ·
                  </span>
                  <span>
                    <span className="stat-add">+{prDetail.summary.additions}</span>{" "}
                    <span className="stat-del">−{prDetail.summary.deletions}</span> across{" "}
                    {prDetail.summary.changedFiles} files
                  </span>
                  {renderReviewDecisionStatus(prDetail.summary.reviewDecision)}
                  {renderChecksStatus(prDetail.summary.checksState)}
                </div>

                <div className="pr-action-bar">
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={() => void handleExplainPr()}
                    disabled={explainRunning}
                  >
                    <Sparkles size={14} aria-hidden="true" />
                    {explainRunning ? "Explaining..." : "Explain this PR"}
                  </button>

                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => void handleGenerateGuide()}
                    disabled={guideLoading}
                  >
                    <Route size={14} aria-hidden="true" />
                    {guideLoading ? "Building Tour..." : "Review Guide"}
                  </button>

                  <span className="action-divider" aria-hidden="true" />

                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={handleAddressComments}
                    disabled={prDetail.comments.length === 0}
                  >
                    <Bot size={14} aria-hidden="true" />
                    Address Comments ({prDetail.comments.length})
                  </button>

                  {prDetail.summary.checksState === "FAILURE" && (
                    <button
                      type="button"
                      className="btn btn-danger-ghost btn-sm"
                      onClick={() => void handleFixFailingCi()}
                      disabled={fetchingCiForAgent}
                    >
                      <Wrench size={14} aria-hidden="true" />
                      {fetchingCiForAgent ? "Loading CI..." : "Fix Failing CI"}
                    </button>
                  )}

                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => void handleCheckout()}
                    disabled={checkingOut}
                  >
                    <GitBranch size={14} aria-hidden="true" />
                    {checkingOut ? "Checking out..." : "Checkout Worktree"}
                  </button>

                  <span className="action-divider" aria-hidden="true" />

                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    aria-expanded={reviewPanelOpen}
                    onClick={() => {
                      setReviewPanelOpen((v) => !v);
                      setMergePanelOpen(false);
                    }}
                  >
                    Review
                  </button>

                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    aria-expanded={mergePanelOpen}
                    onClick={() => {
                      setMergePanelOpen((v) => !v);
                      setReviewPanelOpen(false);
                    }}
                  >
                    <GitMerge size={14} aria-hidden="true" />
                    Merge
                  </button>

                  {prDetail.summary.url && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => void openExternalUrl(prDetail.summary.url)}
                    >
                      <ExternalLink size={14} aria-hidden="true" />
                      Open on GitHub
                    </button>
                  )}
                </div>

                {reviewPanelOpen && (
                  <form
                    className="inline-action-panel"
                    onSubmit={(e) => void handleSubmitReview(e)}
                  >
                    <div className="field-row two-col">
                      <div className="field-group">
                        <label htmlFor={reviewEventId}>Review Decision</label>
                        <select
                          id={reviewEventId}
                          value={reviewEvent}
                          onChange={(e) => setReviewEvent(e.target.value as PrReviewEvent)}
                        >
                          <option value="comment">Comment</option>
                          <option value="approve">Approve</option>
                          <option value="request_changes">Request Changes</option>
                        </select>
                      </div>
                    </div>
                    <div className="field-group">
                      <label htmlFor={reviewBodyId}>Review Summary</label>
                      <textarea
                        id={reviewBodyId}
                        rows={3}
                        value={reviewBody}
                        onChange={(e) => setReviewBody(e.target.value)}
                        placeholder="Optional review feedback..."
                      />
                    </div>
                    <div className="inline-panel-actions">
                      <button
                        type="button"
                        className="btn btn-ghost btn-xs"
                        onClick={() => setReviewPanelOpen(false)}
                      >
                        Cancel
                      </button>
                      <button
                        type="submit"
                        className="btn btn-primary btn-xs"
                        disabled={submittingReview}
                      >
                        {submittingReview ? "Submitting..." : "Submit Review"}
                      </button>
                    </div>
                  </form>
                )}

                {mergePanelOpen && (
                  <div className="inline-action-panel">
                    <div className="field-row align-end">
                      <div className="field-group">
                        <label htmlFor={mergeMethodId}>Merge Method</label>
                        <select
                          id={mergeMethodId}
                          value={mergeMethod}
                          onChange={(e) => setMergeMethod(e.target.value as PrMergeMethod)}
                        >
                          <option value="squash">Squash and merge</option>
                          <option value="merge">Create a merge commit</option>
                          <option value="rebase">Rebase and merge</option>
                        </select>
                      </div>
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={merging}
                        onClick={() => void handleMerge()}
                      >
                        <GitMerge size={14} aria-hidden="true" />
                        {merging ? "Merging..." : `Confirm ${mergeMethod}`}
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => setMergePanelOpen(false)}
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}

                <div className="pr-tablist" role="tablist" aria-label="Pull request sections">
                  {PR_TABS.map((tab, idx) => {
                    const selected = activeTab === tab.id;
                    const countSuffix =
                      tab.id === "diff"
                        ? ` (${prDetail.files.length})`
                        : tab.id === "comments"
                          ? ` (${prDetail.comments.length})`
                          : tab.id === "guide" && guideSteps.length > 0
                            ? ` (${guideSteps.length})`
                            : "";
                    return (
                      <button
                        key={tab.id}
                        ref={(el) => {
                          tabRefs.current[idx] = el;
                        }}
                        id={`pr-tab-${tab.id}`}
                        type="button"
                        role="tab"
                        aria-selected={selected}
                        tabIndex={selected ? 0 : -1}
                        className="pr-tab-btn"
                        onClick={() => setActiveTab(tab.id)}
                        onKeyDown={(e) => handleTabKeyDown(e, idx)}
                      >
                        {tab.label}
                        {countSuffix}
                      </button>
                    );
                  })}
                </div>
              </div>
            </header>

            <div className="pr-tabpanel-container">
              <div
                role="tabpanel"
                aria-labelledby="pr-tab-overview"
                hidden={activeTab !== "overview"}
                className="pr-tabpanel pr-prose-container"
              >
                <div className="overview-grid">
                  <section className="card-section" aria-label="PR description">
                    <h3>Description</h3>
                    {prDetail.body.trim() ? (
                      <MarkdownView content={prDetail.body} />
                    ) : (
                      <p className="muted-text">No pull request description provided.</p>
                    )}
                  </section>

                  <section className="card-section" aria-label="Checks and mergeability">
                    <div className="section-header">
                      <h3>
                        <ListChecks size={15} aria-hidden="true" />
                        CI Checks &amp; Mergeability
                      </h3>
                      <span className="badge badge-neutral">Mergeable: {prDetail.mergeable}</span>
                    </div>

                    {prDetail.checks.length === 0 ? (
                      <p className="muted-text">No status checks reported.</p>
                    ) : (
                      <ul className="checks-list">
                        {prDetail.checks.map((check, idx) => (
                          <li key={`${check.name}-${idx}`} className="check-item">
                            <span className="check-name">{check.name}</span>
                            <div className="check-right">
                              <span
                                className={`badge ${
                                  check.conclusion === "SUCCESS"
                                    ? "badge-success"
                                    : check.conclusion === "FAILURE" || check.conclusion === "ERROR"
                                      ? "badge-danger"
                                      : "badge-warning"
                                }`}
                              >
                                {check.conclusion || check.status || "PENDING"}
                              </span>
                              {check.detailsUrl && (
                                <button
                                  type="button"
                                  className="icon-btn"
                                  aria-label={`Open check ${check.name} details`}
                                  onClick={() => void openExternalUrl(check.detailsUrl!)}
                                >
                                  <ExternalLink size={13} aria-hidden="true" />
                                </button>
                              )}
                            </div>
                          </li>
                        ))}
                      </ul>
                    )}

                    {prDetail.summary.checksState === "FAILURE" && (
                      <div className="failed-logs-box">
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          aria-expanded={failedLogsOpen}
                          onClick={() => void handleToggleFailedLogs()}
                        >
                          {failedLogsOpen ? (
                            <ChevronDown size={14} aria-hidden="true" />
                          ) : (
                            <ChevronRight size={14} aria-hidden="true" />
                          )}
                          {failedLogsOpen ? "Hide Failed CI Logs" : "Expand Failed CI Logs"}
                        </button>

                        {failedLogsOpen && (
                          <div className="failed-logs-content">
                            {loadingLogs ? (
                              <p className="muted-text">Fetching failed workflow logs...</p>
                            ) : (
                              <pre className="logs-pre">{failedLogs}</pre>
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  </section>
                </div>
              </div>

              <div
                role="tabpanel"
                aria-labelledby="pr-tab-explain"
                hidden={activeTab !== "explain"}
                className="pr-tabpanel pr-prose-container"
              >
                <div className="card-section">
                  <div className="section-header">
                    <h3>
                      <Sparkles size={15} aria-hidden="true" />
                      Explain this PR
                    </h3>
                    <div className="section-actions">
                      {explainRunning ? (
                        <button
                          type="button"
                          className="btn btn-danger btn-xs"
                          onClick={() => void handleCancelExplain()}
                        >
                          <Square size={12} aria-hidden="true" />
                          Stop
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="btn btn-secondary btn-xs"
                          onClick={() => void handleExplainPr()}
                        >
                          <RefreshCw size={12} aria-hidden="true" />
                          {explainText ? "Re-run Explanation" : "Generate Explanation"}
                        </button>
                      )}
                    </div>
                  </div>

                  {explainText ? (
                    <MarkdownView content={explainText} />
                  ) : explainRunning ? (
                    <p className="muted-text">Analyzing diff and generating explanation...</p>
                  ) : (
                    <p className="muted-text">
                      Click &ldquo;Explain this PR&rdquo; to generate a concise architectural
                      summary, risks, and reviewer checklist.
                    </p>
                  )}
                </div>
              </div>

              <div
                role="tabpanel"
                aria-labelledby="pr-tab-guide"
                hidden={activeTab !== "guide"}
                className="pr-tabpanel pr-prose-container"
              >
                <div className="section-header guide-section-header">
                  <h3>
                    <Route size={15} aria-hidden="true" />
                    PR Review Guide (Tour)
                  </h3>
                  <button
                    type="button"
                    className="btn btn-secondary btn-xs"
                    onClick={() => void handleGenerateGuide()}
                    disabled={guideLoading}
                  >
                    <RefreshCw size={12} aria-hidden="true" />
                    {guideLoading ? "Generating..." : "Rebuild Tour"}
                  </button>
                </div>

                {guideLoading ? (
                  <p className="empty-hint">
                    Ordering changed files into a step-by-step review tour...
                  </p>
                ) : guideSteps.length === 0 ? (
                  <p className="empty-hint">
                    Click &ldquo;Review Guide&rdquo; above to build an ordered code review tour.
                  </p>
                ) : (
                  <ol className="guide-steps-list">
                    {guideSteps.map((step) => (
                      <li key={step.step} className="guide-step-card">
                        <div className="guide-step-top">
                          <span className="guide-step-num">Step {step.step}</span>
                          <h4 className="guide-step-title">{step.title}</h4>
                          <span className={`risk-indicator is-${step.risk}`}>
                            <span className="status-dot" aria-hidden="true" />
                            {step.risk} risk
                          </span>
                        </div>

                        {step.file && (
                          <div className="guide-step-location">
                            <code>
                              {step.file}
                              {step.startLine !== null ? `:${step.startLine}` : ""}
                            </code>
                          </div>
                        )}

                        <p className="guide-step-summary">{step.summary}</p>
                        <p className="guide-step-verify">
                          <strong>What to verify:</strong> {step.whatToVerify}
                        </p>

                        {step.file && (
                          <div className="guide-step-footer">
                            <button
                              type="button"
                              className="btn btn-secondary btn-xs"
                              onClick={() => handleJumpToStep(step)}
                            >
                              Jump to diff
                              <ArrowRight size={13} aria-hidden="true" />
                            </button>
                          </div>
                        )}
                      </li>
                    ))}
                  </ol>
                )}
              </div>

              <div
                role="tabpanel"
                aria-labelledby="pr-tab-diff"
                hidden={activeTab !== "diff"}
                className="pr-tabpanel"
              >
                <div className="diff-header-meta">
                  <FileDiff size={15} aria-hidden="true" />
                  <span>{prDetail.files.length} changed files</span>
                </div>
                <DiffViewer
                  diff={prDetail.diff}
                  highlightFile={diffHighlightFile}
                  highlightLine={diffHighlightLine}
                  onAskAgent={(prompt) => onSendToAgent(prompt, false)}
                />
              </div>

              <div
                role="tabpanel"
                aria-labelledby="pr-tab-comments"
                hidden={activeTab !== "comments"}
                className="pr-tabpanel pr-prose-container"
              >
                <div className="section-header comments-section-header">
                  <h3>
                    <MessageSquare size={15} aria-hidden="true" />
                    Conversation &amp; Inline Comments ({prDetail.comments.length})
                  </h3>
                  {prDetail.comments.length > 0 && (
                    <button
                      type="button"
                      className="btn btn-primary btn-xs"
                      onClick={handleAddressComments}
                    >
                      <Bot size={13} aria-hidden="true" />
                      {selectedCommentIds.size > 0
                        ? `Send Selected (${selectedCommentIds.size}) to Agent Chat`
                        : "Send All to Agent Chat"}
                    </button>
                  )}
                </div>

                {prDetail.comments.length === 0 ? (
                  <p className="empty-hint">No comments on this pull request.</p>
                ) : (
                  <ul className="comments-list">
                    {prDetail.comments.map((comment) => {
                      const checkboxId = `comment-select-${comment.id}`;
                      const checked = selectedCommentIds.has(comment.id);
                      return (
                        <li key={comment.id} className="comment-card">
                          <div className="comment-header">
                            <div className="comment-meta-left">
                              <input
                                id={checkboxId}
                                type="checkbox"
                                checked={checked}
                                onChange={() => toggleCommentSelect(comment.id)}
                                aria-label={`Select comment by ${comment.author}`}
                              />
                              <strong>@{comment.author}</strong>
                              {comment.path && (
                                <code className="comment-loc">
                                  {comment.path}
                                  {comment.line !== null ? `:${comment.line}` : ""}
                                </code>
                              )}
                              {comment.isReviewComment && (
                                <span className="badge badge-neutral">Inline</span>
                              )}
                            </div>
                            <button
                              type="button"
                              className="btn btn-ghost btn-xs"
                              onClick={() =>
                                onSendToAgent(
                                  formatCommentsForAgent(prDetail.summary, [comment]),
                                  false,
                                )
                              }
                            >
                              Ask Agent
                            </button>
                          </div>
                          <div className="comment-body">
                            <MarkdownView content={comment.body} />
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            </div>
          </>
        )}
      </section>
    </div>
  );
}
