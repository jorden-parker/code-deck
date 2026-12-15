import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import { demoApi, isDemoMode } from "./demo/demoApi";
import type {
  AgentApprovalRequest,
  AgentRunResult,
  AgentStreamEvent,
  AppConfig,
  ApprovalDecision,
  BrowserCheckMode,
  BrowserCommandEvent,
  ChatMessage,
  DraftPrContent,
  EnvironmentStatus,
  LocalDiffSummary,
  LocalPortInfo,
  PrDetail,
  PrMergeMethod,
  PrReviewEvent,
  PrStateFilter,
  PrSummary,
  PreviewProxyTarget,
  RepoInfo,
  ReviewGuideStep,
  SavedThread,
  UsageSummary,
  WorktreeInfo,
} from "./types";

export { isDemoMode };

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export function createRunId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `run-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

export function formatError(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  if (typeof err === "string") {
    return err;
  }
  if (err && typeof err === "object" && "message" in err) {
    return String((err as { message: unknown }).message);
  }
  return "An unexpected error occurred";
}

export async function getEnvironmentStatus(): Promise<EnvironmentStatus> {
  if (isDemoMode()) return demoApi.getEnvironmentStatus();
  return invoke<EnvironmentStatus>("get_environment_status");
}

export async function getConfig(): Promise<AppConfig> {
  if (isDemoMode()) return demoApi.getConfig();
  return invoke<AppConfig>("get_config");
}

export async function updateConfig(config: AppConfig): Promise<AppConfig> {
  if (isDemoMode()) return demoApi.updateConfig(config);
  return invoke<AppConfig>("update_config", { config });
}

export async function inspectRepo(path: string): Promise<RepoInfo> {
  if (isDemoMode()) return demoApi.inspectRepo(path);
  return invoke<RepoInfo>("inspect_repo", { path });
}

export async function listWorktrees(repoPath: string): Promise<WorktreeInfo[]> {
  if (isDemoMode()) return demoApi.listWorktrees();
  return invoke<WorktreeInfo[]>("list_worktrees", { repoPath });
}

export async function createWorktree(
  repoPath: string,
  branch: string,
  baseRef?: string | null,
): Promise<WorktreeInfo> {
  const trimmedBase = baseRef?.trim();
  if (isDemoMode()) {
    return demoApi.createWorktree(repoPath, branch, trimmedBase ? trimmedBase : null);
  }
  return invoke<WorktreeInfo>("create_worktree", {
    repoPath,
    branch,
    baseRef: trimmedBase ? trimmedBase : null,
  });
}

export async function removeWorktree(
  repoPath: string,
  worktreePath: string,
  force = false,
): Promise<void> {
  if (isDemoMode()) return demoApi.removeWorktree(repoPath, worktreePath);
  return invoke<void>("remove_worktree", { repoPath, worktreePath, force });
}

export async function getLocalDiff(repoPath: string): Promise<LocalDiffSummary> {
  if (isDemoMode()) return demoApi.getLocalDiff();
  return invoke<LocalDiffSummary>("get_local_diff", { repoPath });
}

export async function commitAndPush(
  repoPath: string,
  message: string,
  stageAll: boolean,
  push: boolean,
): Promise<string> {
  if (isDemoMode()) return demoApi.commitAndPush(repoPath, message, stageAll, push);
  return invoke<string>("commit_and_push", {
    repoPath,
    message,
    stageAll,
    push,
  });
}

export async function listPrs(repoPath: string, state: PrStateFilter): Promise<PrSummary[]> {
  if (isDemoMode()) return demoApi.listPrs(repoPath, state);
  return invoke<PrSummary[]>("list_prs", { repoPath, state });
}

export async function getPrDetail(repoPath: string, number: number): Promise<PrDetail> {
  if (isDemoMode()) return demoApi.getPrDetail(repoPath, number);
  return invoke<PrDetail>("get_pr_detail", { repoPath, number });
}

export async function getPrFailedLogs(repoPath: string, number: number): Promise<string> {
  if (isDemoMode()) return demoApi.getPrFailedLogs(repoPath, number);
  return invoke<string>("get_pr_failed_logs", { repoPath, number });
}

export async function checkoutPrWorktree(repoPath: string, number: number): Promise<WorktreeInfo> {
  if (isDemoMode()) return demoApi.checkoutPrWorktree(repoPath, number);
  return invoke<WorktreeInfo>("checkout_pr_worktree", { repoPath, number });
}

export async function createPr(
  repoPath: string,
  title: string,
  body: string,
  base: string | null,
  draft: boolean,
): Promise<string> {
  const trimmedBase = base?.trim();
  if (isDemoMode()) {
    return demoApi.createPr(repoPath, title, body, trimmedBase ? trimmedBase : null, draft);
  }
  return invoke<string>("create_pr", {
    repoPath,
    title,
    body,
    base: trimmedBase ? trimmedBase : null,
    draft,
  });
}

export async function mergePr(
  repoPath: string,
  number: number,
  method: PrMergeMethod,
): Promise<string> {
  if (isDemoMode()) return demoApi.mergePr(repoPath, number, method);
  return invoke<string>("merge_pr", { repoPath, number, method });
}

export async function submitPrReview(
  repoPath: string,
  number: number,
  event: PrReviewEvent,
  body: string,
): Promise<string> {
  if (isDemoMode()) return demoApi.submitPrReview(repoPath, number, event, body);
  return invoke<string>("submit_pr_review", { repoPath, number, event, body });
}

export async function listModels(): Promise<string[]> {
  if (isDemoMode()) return demoApi.listModels();
  return invoke<string[]>("list_models");
}

export async function discoverLocalPorts(): Promise<LocalPortInfo[]> {
  if (isDemoMode()) return demoApi.discoverLocalPorts();
  return invoke<LocalPortInfo[]>("discover_local_ports");
}

export async function validatePreviewUrl(rawUrl: string): Promise<string> {
  if (isDemoMode()) return demoApi.validatePreviewUrl(rawUrl);
  return invoke<string>("validate_preview_url", { rawUrl });
}

export async function getPreviewProxyUrl(targetUrl: string): Promise<PreviewProxyTarget> {
  if (isDemoMode()) return demoApi.getPreviewProxyUrl(targetUrl);
  return invoke<PreviewProxyTarget>("get_preview_proxy_url", { targetUrl });
}

export async function explainPr(
  repoPath: string,
  number: number,
  runId: string,
): Promise<AgentRunResult> {
  if (isDemoMode()) return demoApi.explainPr(repoPath, number, runId);
  return invoke<AgentRunResult>("explain_pr", { repoPath, number, runId });
}

export async function generatePrReviewGuide(
  repoPath: string,
  number: number,
  runId: string,
): Promise<ReviewGuideStep[]> {
  if (isDemoMode()) return demoApi.generatePrReviewGuide(repoPath, number);
  return invoke<ReviewGuideStep[]>("generate_pr_review_guide", {
    repoPath,
    number,
    runId,
  });
}

export async function draftPrContent(
  repoPath: string,
  baseRef: string | null,
  runId: string,
): Promise<DraftPrContent> {
  const trimmedBase = baseRef?.trim();
  if (isDemoMode()) return demoApi.draftPrContent();
  return invoke<DraftPrContent>("draft_pr_content", {
    repoPath,
    baseRef: trimmedBase ? trimmedBase : null,
    runId,
  });
}

export async function runAgentTurn(params: {
  runId: string;
  repoPath: string;
  prompt: string;
  history: ChatMessage[];
  resumeSessionId: string | null;
  enableBrowserTools?: boolean;
  browserCheckMode?: BrowserCheckMode;
  activePreviewUrl?: string | null;
}): Promise<AgentRunResult> {
  const browserCheckMode =
    params.browserCheckMode ?? (params.enableBrowserTools === false ? "off" : "auto");
  const enableBrowserTools = params.enableBrowserTools ?? browserCheckMode !== "off";
  const activePreviewUrl = params.activePreviewUrl ?? null;

  if (isDemoMode()) {
    return demoApi.runAgentTurn({
      ...params,
      enableBrowserTools,
      browserCheckMode,
      activePreviewUrl,
    });
  }
  return invoke<AgentRunResult>("run_agent_turn", {
    ...params,
    enableBrowserTools,
    browserCheckMode,
    activePreviewUrl,
  });
}

export async function cancelAgentRun(runId: string): Promise<boolean> {
  if (isDemoMode()) return demoApi.cancelAgentRun(runId);
  return invoke<boolean>("cancel_agent_run", { runId });
}

export async function getUsageSummary(): Promise<UsageSummary> {
  if (isDemoMode()) return demoApi.getUsageSummary();
  return invoke<UsageSummary>("get_usage_summary");
}

export async function resolveAgentApproval(
  approvalId: string,
  decision: ApprovalDecision,
): Promise<boolean> {
  if (isDemoMode()) return demoApi.resolveAgentApproval(approvalId, decision);
  return invoke<boolean>("resolve_agent_approval", { approvalId, decision });
}

export async function listThreads(repoPath: string): Promise<SavedThread[]> {
  if (isDemoMode()) return demoApi.listThreads(repoPath);
  return invoke<SavedThread[]>("list_threads", { repoPath });
}

export async function saveThread(thread: SavedThread): Promise<void> {
  if (isDemoMode()) return demoApi.saveThread(thread);
  return invoke<void>("save_thread", { thread });
}

export async function deleteThread(threadId: string): Promise<void> {
  if (isDemoMode()) return demoApi.deleteThread(threadId);
  return invoke<void>("delete_thread", { threadId });
}

export async function listenAgentStream(
  handler: (event: AgentStreamEvent) => void,
): Promise<UnlistenFn> {
  if (isDemoMode()) return demoApi.listenAgentStream(handler);
  try {
    return await listen<AgentStreamEvent>("agent-stream", (event) => {
      handler(event.payload);
    });
  } catch {
    return () => {};
  }
}

export async function listenAgentApproval(
  handler: (event: AgentApprovalRequest) => void,
): Promise<UnlistenFn> {
  if (isDemoMode()) return demoApi.listenAgentApproval(handler);
  try {
    return await listen<AgentApprovalRequest>("agent-approval", (event) => {
      handler(event.payload);
    });
  } catch {
    return () => {};
  }
}

export async function listenBrowserCommand(
  handler: (event: BrowserCommandEvent) => void,
): Promise<UnlistenFn> {
  if (isDemoMode()) return demoApi.listenBrowserCommand(handler);
  if (!isTauriRuntime()) {
    return () => {};
  }
  try {
    return await listen<BrowserCommandEvent>("browser-command", (event) => {
      handler(event.payload);
    });
  } catch {
    return () => {};
  }
}

export async function submitBrowserBridgeResult(
  requestId: string,
  result: unknown = null,
  error: string | null = null,
): Promise<void> {
  if (isDemoMode()) return demoApi.submitBrowserBridgeResult(requestId, result, error);
  if (!isTauriRuntime()) {
    return;
  }
  return invoke<void>("submit_browser_bridge_result", { requestId, result, error });
}

export async function pickRepoDirectory(): Promise<string | null> {
  if (isDemoMode()) return demoApi.pickRepoDirectory();
  try {
    const selected = await open({
      directory: true,
      multiple: false,
      title: "Select Git Repository",
    });
    if (typeof selected === "string" && selected.trim().length > 0) {
      return selected;
    }
    return null;
  } catch (err) {
    if (!isTauriRuntime() && typeof window !== "undefined" && typeof window.prompt === "function") {
      const manual = window.prompt("Enter absolute path to local Git repository:");
      return manual?.trim() ? manual.trim() : null;
    }
    throw err;
  }
}

export async function openExternalUrl(url: string): Promise<void> {
  const trimmed = url.trim();
  if (!trimmed) return;
  if (isDemoMode()) return demoApi.openExternalUrl(trimmed);
  try {
    await openUrl(trimmed);
  } catch {
    if (typeof window !== "undefined") {
      window.open(trimmed, "_blank", "noopener,noreferrer");
    }
  }
}
