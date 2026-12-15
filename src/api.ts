import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import type {
  AgentRunResult,
  AgentStreamEvent,
  AppConfig,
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
  RepoInfo,
  ReviewGuideStep,
  SavedThread,
  WorktreeInfo,
} from "./types";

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
  return invoke<EnvironmentStatus>("get_environment_status");
}

export async function getConfig(): Promise<AppConfig> {
  return invoke<AppConfig>("get_config");
}

export async function updateConfig(config: AppConfig): Promise<AppConfig> {
  return invoke<AppConfig>("update_config", { config });
}

export async function inspectRepo(path: string): Promise<RepoInfo> {
  return invoke<RepoInfo>("inspect_repo", { path });
}

export async function listWorktrees(repoPath: string): Promise<WorktreeInfo[]> {
  return invoke<WorktreeInfo[]>("list_worktrees", { repoPath });
}

export async function createWorktree(
  repoPath: string,
  branch: string,
  baseRef?: string | null,
): Promise<WorktreeInfo> {
  const trimmedBase = baseRef?.trim();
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
  return invoke<void>("remove_worktree", { repoPath, worktreePath, force });
}

export async function getLocalDiff(repoPath: string): Promise<LocalDiffSummary> {
  return invoke<LocalDiffSummary>("get_local_diff", { repoPath });
}

export async function commitAndPush(
  repoPath: string,
  message: string,
  stageAll: boolean,
  push: boolean,
): Promise<string> {
  return invoke<string>("commit_and_push", {
    repoPath,
    message,
    stageAll,
    push,
  });
}

export async function listPrs(repoPath: string, state: PrStateFilter): Promise<PrSummary[]> {
  return invoke<PrSummary[]>("list_prs", { repoPath, state });
}

export async function getPrDetail(repoPath: string, number: number): Promise<PrDetail> {
  return invoke<PrDetail>("get_pr_detail", { repoPath, number });
}

export async function getPrFailedLogs(repoPath: string, number: number): Promise<string> {
  return invoke<string>("get_pr_failed_logs", { repoPath, number });
}

export async function checkoutPrWorktree(repoPath: string, number: number): Promise<WorktreeInfo> {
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
  return invoke<string>("merge_pr", { repoPath, number, method });
}

export async function submitPrReview(
  repoPath: string,
  number: number,
  event: PrReviewEvent,
  body: string,
): Promise<string> {
  return invoke<string>("submit_pr_review", { repoPath, number, event, body });
}

export async function listModels(): Promise<string[]> {
  return invoke<string[]>("list_models");
}

export async function discoverLocalPorts(): Promise<LocalPortInfo[]> {
  return invoke<LocalPortInfo[]>("discover_local_ports");
}

export async function validatePreviewUrl(rawUrl: string): Promise<string> {
  return invoke<string>("validate_preview_url", { rawUrl });
}

export async function explainPr(
  repoPath: string,
  number: number,
  runId: string,
): Promise<AgentRunResult> {
  return invoke<AgentRunResult>("explain_pr", { repoPath, number, runId });
}

export async function generatePrReviewGuide(
  repoPath: string,
  number: number,
  runId: string,
): Promise<ReviewGuideStep[]> {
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
}): Promise<AgentRunResult> {
  return invoke<AgentRunResult>("run_agent_turn", params);
}

export async function cancelAgentRun(runId: string): Promise<boolean> {
  return invoke<boolean>("cancel_agent_run", { runId });
}

export async function listThreads(repoPath: string): Promise<SavedThread[]> {
  return invoke<SavedThread[]>("list_threads", { repoPath });
}

export async function saveThread(thread: SavedThread): Promise<void> {
  return invoke<void>("save_thread", { thread });
}

export async function deleteThread(threadId: string): Promise<void> {
  return invoke<void>("delete_thread", { threadId });
}

export async function listenAgentStream(
  handler: (event: AgentStreamEvent) => void,
): Promise<UnlistenFn> {
  try {
    return await listen<AgentStreamEvent>("agent-stream", (event) => {
      handler(event.payload);
    });
  } catch {
    return () => {};
  }
}

export async function pickRepoDirectory(): Promise<string | null> {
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
  try {
    await openUrl(trimmed);
  } catch {
    if (typeof window !== "undefined") {
      window.open(trimmed, "_blank", "noopener,noreferrer");
    }
  }
}
