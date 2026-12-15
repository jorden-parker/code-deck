export type AgentBackend = "claude_cli" | "direct_proxy";
export type BrowserCheckMode = "auto" | "manual" | "off";
export type BudgetMode = "warn" | "stop";
export type ApprovalDecision = "allow" | "allow_session" | "deny";

export interface GhStatus {
  installed: boolean;
  authenticated: boolean;
  summary: string;
}

export interface EnvironmentStatus {
  gitInstalled: boolean;
  ghStatus: GhStatus;
  claudeInstalled: boolean;
  allowedProxyHost: string | null;
  zeroTelemetry: boolean;
}

export interface AppConfig {
  backend: AgentBackend;
  baseUrl?: string | null;
  apiKeyCommand?: string | null;
  tokenRefreshCommand?: string | null;
  model: string;
  exploreModel?: string;
  effort: string;
  recentRepos: string[];
  prPollSeconds: number;
  browserCheckMode?: BrowserCheckMode;
  dailyBudgetUsd?: number | null;
  budgetMode?: BudgetMode;
  priceMultiplier?: number;
  autoApproveEdits?: boolean;
  autoApproveCommands?: boolean;
}

export interface UsageSummary {
  todayUsd: number;
  last7DaysUsd: number;
  todayRequests: number;
  todayInputTokens: number;
  todayOutputTokens: number;
  todayCacheReadTokens: number;
  dailyBudgetUsd: number | null;
  budgetMode: BudgetMode;
  budgetExceeded: boolean;
}

export interface AgentApprovalRequest {
  approvalId: string;
  runId: string;
  tool: string;
  summary: string;
  detail: string;
  path?: string | null;
  command?: string | null;
}

export interface AgentUsageEvent {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
  turnCostUsd: number;
  sessionCostUsd: number;
  todayCostUsd: number;
  dailyBudgetUsd: number | null;
  budgetExceeded: boolean;
}

export interface RepoInfo {
  path: string;
  name: string;
  branch: string;
  remoteUrl: string | null;
  githubSlug: string | null;
  dirtyCount: number;
}

export interface WorktreeInfo {
  path: string;
  head: string;
  branch: string | null;
  isMain: boolean;
  isDetached: boolean;
}

export interface LocalDiffSummary {
  statusLines: string[];
  unstagedDiff: string;
  stagedDiff: string;
}

export type PrStateFilter = "open" | "closed" | "merged" | "all";
export type PrMergeMethod = "squash" | "merge" | "rebase";
export type PrReviewEvent = "approve" | "request_changes" | "comment";

export interface PrSummary {
  number: number;
  title: string;
  state: string;
  isDraft: boolean;
  author: string;
  headRefName: string;
  baseRefName: string;
  updatedAt: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  reviewDecision: string;
  checksState: string;
  url: string;
  labels: string[];
}

export interface PrCheckItem {
  name: string;
  status: string;
  conclusion: string;
  detailsUrl: string | null;
  runId: string | null;
}

export interface PrCommentItem {
  id: string;
  author: string;
  body: string;
  createdAt: string;
  path: string | null;
  line: number | null;
  isReviewComment: boolean;
}

export interface PrFileItem {
  path: string;
  additions: number;
  deletions: number;
}

export interface PrDetail {
  summary: PrSummary;
  body: string;
  mergeable: string;
  checks: PrCheckItem[];
  comments: PrCommentItem[];
  files: PrFileItem[];
  diff: string;
}

export interface LocalPortInfo {
  port: number;
  process: string;
  pid: string;
  url: string;
}

export interface AgentRunResult {
  runId: string;
  text: string;
  sessionId: string | null;
  backend: string;
}

export interface ReviewGuideStep {
  step: number;
  title: string;
  file: string;
  startLine: number | null;
  summary: string;
  whatToVerify: string;
  risk: string;
}

export interface DraftPrContent {
  title: string;
  body: string;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant" | string;
  content: string;
  createdAt: string;
}

export interface SavedThread {
  id: string;
  repoPath: string;
  title: string;
  sessionId: string | null;
  updatedAt: string;
  messages: ChatMessage[];
}

export interface AgentStreamEvent {
  runId: string;
  kind: string;
  text: string;
  sessionId?: string | null;
  done: boolean;
  error?: string | null;
}

export type DiffLineType = "context" | "add" | "del";

export interface ParsedDiffLine {
  type: DiffLineType;
  oldLine: number | null;
  newLine: number | null;
  content: string;
}

export interface ParsedDiffHunk {
  header: string;
  lines: ParsedDiffLine[];
}

export interface ParsedDiffFile {
  oldPath: string;
  newPath: string;
  hunks: ParsedDiffHunk[];
}

export interface ExternalPromptRequest {
  id: string;
  text: string;
  autoSend?: boolean;
}

export interface BrowserConsoleEntry {
  level: "error" | "warn";
  message: string;
  timestamp: string;
}

export interface BrowserInteractiveElement {
  tagName: string;
  role: string;
  text: string;
  selector: string;
  type?: string;
  href?: string;
  placeholder?: string;
  value?: string;
  disabled?: boolean;
  rect: PickedElementRect;
}

export interface BrowserPageSnapshot {
  url: string;
  pathname: string;
  title: string;
  viewport: {
    width: number;
    height: number;
  };
  scrollWidth: number;
  clientWidth: number;
  hasHorizontalOverflow: boolean;
  brokenImages: string[];
  consoleErrors: string[];
  consoleWarnings: string[];
  headings: string[];
  interactiveElements: BrowserInteractiveElement[];
  textPreview: string;
}

export type BrowserCommandAction =
  | "navigate"
  | "snapshot"
  | "click"
  | "fill"
  | "inspect_element"
  | "set_viewport"
  | "reload";

export interface BrowserCommandEvent {
  requestId: string;
  action: BrowserCommandAction;
  payload: Record<string, unknown>;
}

export interface PickedElementRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PickedElementStyles {
  color: string;
  backgroundColor: string;
  fontSize: string;
  padding: string;
  display: string;
}

export interface PickedElement {
  selector: string;
  tagName: string;
  id: string;
  className: string;
  text: string;
  htmlSnippet: string;
  rect: PickedElementRect;
  styles: PickedElementStyles;
  pathname: string;
}

export interface ElementComment {
  id: string;
  element: PickedElement;
  comment: string;
  createdAt: string;
}

export interface PreviewProxyTarget {
  proxyUrl: string;
  nonce: string;
}
