import type {
  AgentApprovalRequest,
  AgentRunResult,
  AgentStreamEvent,
  AgentUsageEvent,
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
} from "../types";

export const DEMO_REPO_PATH = "/Users/demo/src/payments-api";

export function isDemoMode(): boolean {
  if (typeof window === "undefined") {
    return false;
  }
  const isTauri = "__TAURI_INTERNALS__" in window;
  if (isTauri) {
    return false;
  }
  return new URLSearchParams(window.location.search).get("demo") === "1";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    globalThis.setTimeout(resolve, ms);
  });
}

const PR_418_DIFF = [
  "diff --git a/src/webhooks/verify.ts b/src/webhooks/verify.ts",
  "index 4c12a90..9e84b11 100644",
  "--- a/src/webhooks/verify.ts",
  "+++ b/src/webhooks/verify.ts",
  "@@ -14,18 +14,29 @@ export interface WebhookVerificationResult {",
  "   eventId: string;",
  "   payloadHash: string;",
  " }",
  "+",
  "+const MAX_REPLAY_WINDOW_MS = 5 * 60 * 1000;",
  " ",
  " export async function verifyWebhookSignature(",
  "   rawBody: string,",
  "   signatureHeader: string | undefined,",
  "+  timestampHeader: string | undefined,",
  "+  idempotencyKey: string | undefined,",
  "   secret: string,",
  " ): Promise<WebhookVerificationResult> {",
  "   if (!signatureHeader) {",
  '     throw new Error("Missing X-Webhook-Signature header");',
  "   }",
  "+  if (!timestampHeader || !idempotencyKey) {",
  '+    throw new Error("Missing replay protection headers");',
  "+  }",
  "+  const issuedAtMs = Number(timestampHeader) * 1000;",
  "+  if (!Number.isFinite(issuedAtMs) || Math.abs(Date.now() - issuedAtMs) > MAX_REPLAY_WINDOW_MS) {",
  '+    throw new Error("Webhook timestamp outside 5-minute replay window");',
  "+  }",
  "   const digest = await computeHmacSha256(rawBody, secret);",
  "   if (!timingSafeEqualHex(digest, signatureHeader)) {",
  '     throw new Error("Invalid webhook signature");',
  "   }",
  "   return { eventId: parseEventId(rawBody), payloadHash: digest };",
  " }",
  "diff --git a/src/webhooks/idempotencyStore.ts b/src/webhooks/idempotencyStore.ts",
  "index 2a77c01..d14b388 100644",
  "--- a/src/webhooks/idempotencyStore.ts",
  "+++ b/src/webhooks/idempotencyStore.ts",
  "@@ -8,15 +8,22 @@ export interface IdempotencyRecord {",
  "   expiresAt: number;",
  " }",
  " ",
  " export class RedisIdempotencyStore {",
  "   constructor(private readonly client: RedisClient, private readonly ttlSeconds = 86_400) {}",
  " ",
  '   async claimKey(key: string, payloadHash: string): Promise<"acquired" | "duplicate" | "conflict"> {',
  "-    const existing = await this.client.get(`idem:${key}`);",
  "-    if (existing) {",
  '-      return existing === payloadHash ? "duplicate" : "conflict";',
  "+    const redisKey = `idem:${key}`;",
  "+    const created = await this.client.set(redisKey, payloadHash, {",
  "+      NX: true,",
  "+      EX: this.ttlSeconds,",
  "+    });",
  '+    if (created === "OK") {',
  '+      return "acquired";',
  "     }",
  "-    await this.client.set(`idem:${key}`, payloadHash, { EX: this.ttlSeconds });",
  '-    return "acquired";',
  "+    const existing = await this.client.get(redisKey);",
  "+    if (existing === null) {",
  '+      return "acquired";',
  "+    }",
  '+    return existing === payloadHash ? "duplicate" : "conflict";',
  "   }",
  " }",
  "diff --git a/test/webhooks.test.ts b/test/webhooks.test.ts",
  "index 8831f0a..c409e22 100644",
  "--- a/test/webhooks.test.ts",
  "+++ b/test/webhooks.test.ts",
  '@@ -24,7 +24,14 @@ describe("webhook replay & idempotency", () => {',
  '   it("rejects stale timestamps beyond 5 minutes", async () => {',
  "     const staleTs = String(Math.floor(Date.now() / 1000) - 600);",
  "     await expect(",
  "-      verifyWebhookSignature(payload, sig, secret),",
  '+      verifyWebhookSignature(payload, sig, staleTs, "evt_01", secret),',
  "     ).rejects.toThrow(/replay window/i);",
  "   });",
  "+",
  '+  it("treats identical payload retries as duplicate without re-processing", async () => {',
  "+    const store = new RedisIdempotencyStore(mockRedis);",
  '+    expect(await store.claimKey("evt_02", "sha256:abc")).toBe("acquired");',
  '+    expect(await store.claimKey("evt_02", "sha256:abc")).toBe("duplicate");',
  '+    expect(await store.claimKey("evt_02", "sha256:xyz")).toBe("conflict");',
  "+  });",
  " });",
].join("\n");

const PR_415_DIFF = [
  "diff --git a/src/proxy/authClient.ts b/src/proxy/authClient.ts",
  "index 71bc902..a01f44e 100644",
  "--- a/src/proxy/authClient.ts",
  "+++ b/src/proxy/authClient.ts",
  "@@ -31,10 +31,16 @@ export async function forwardWithTokenRefresh(",
  "   req: ProxyRequest,",
  "   tokenProvider: TokenProvider,",
  " ): Promise<Response> {",
  "-  const headers = { ...req.headers, Authorization: `Bearer ${await tokenProvider.getToken()}` };",
  "-  const res = await fetch(req.url, { method: req.method, headers, body: req.body });",
  "+  const baseHeaders = sanitizeForwardHeaders(req.headers);",
  "+  const res = await fetch(req.url, {",
  "+    method: req.method,",
  "+    headers: { ...baseHeaders, Authorization: `Bearer ${await tokenProvider.getToken()}` },",
  "+    body: req.body,",
  "+  });",
  "   if (res.status !== 401) {",
  "     return res;",
  "   }",
  "   const refreshed = await tokenProvider.refresh();",
  "-  return fetch(req.url, { method: req.method, headers: { ...headers, Authorization: `Bearer ${refreshed}` }, body: req.body });",
  "+  return fetch(req.url, {",
  "+    method: req.method,",
  "+    headers: { ...baseHeaders, Authorization: `Bearer ${refreshed}` },",
  "+    body: req.body,",
  "+  });",
  " }",
].join("\n");

const PR_412_DIFF = [
  "diff --git a/src/components/SettingsModal.tsx b/src/components/SettingsModal.tsx",
  "index 9912bc1..f5082e4 100644",
  "--- a/src/components/SettingsModal.tsx",
  "+++ b/src/components/SettingsModal.tsx",
  "@@ -12,8 +12,9 @@ export function SettingsModal({ open, onClose }: Props) {",
  "   const dialogRef = useRef<HTMLDialogElement>(null);",
  "   useEffect(() => {",
  "-    if (open) dialogRef.current?.show();",
  "+    if (open && !dialogRef.current?.open) dialogRef.current?.showModal();",
  "+    else if (!open && dialogRef.current?.open) dialogRef.current?.close();",
  "   }, [open]);",
  '-  return <div className="overlay">{/* ... */}</div>;',
  '+  return <dialog ref={dialogRef} className="modal-dialog" onClose={onClose}>{/* ... */}</dialog>;',
  " }",
].join("\n");

const LOCAL_UNSTAGED_DIFF = [
  "diff --git a/src/webhooks/verify.ts b/src/webhooks/verify.ts",
  "index 9e84b11..b42d991 100644",
  "--- a/src/webhooks/verify.ts",
  "+++ b/src/webhooks/verify.ts",
  "@@ -27,7 +27,7 @@ export async function verifyWebhookSignature(",
  "   if (!signatureHeader) {",
  '     throw new Error("Missing X-Webhook-Signature header");',
  "   }",
  "-  if (!timestampHeader || !idempotencyKey) {",
  "+  if (!timestampHeader?.trim() || !idempotencyKey?.trim()) {",
  '     throw new Error("Missing replay protection headers");',
  "   }",
  "   const issuedAtMs = Number(timestampHeader) * 1000;",
  "diff --git a/src/webhooks/idempotencyStore.ts b/src/webhooks/idempotencyStore.ts",
  "index d14b388..e7c220a 100644",
  "--- a/src/webhooks/idempotencyStore.ts",
  "+++ b/src/webhooks/idempotencyStore.ts",
  "@@ -21,8 +21,11 @@ export class RedisIdempotencyStore {",
  '     if (created === "OK") {',
  '       return "acquired";',
  "     }",
  "     const existing = await this.client.get(redisKey);",
  "     if (existing === null) {",
  '-      return "acquired";',
  "+      // Key expired between SET NX and GET; re-acquire atomically instead of skipping write.",
  "+      const retried = await this.client.set(redisKey, payloadHash, { NX: true, EX: this.ttlSeconds });",
  '+      return retried === "OK" ? "acquired" : "duplicate";',
  "     }",
  '     return existing === payloadHash ? "duplicate" : "conflict";',
  "   }",
].join("\n");

const PR_418_FAILED_LOGS = [
  "Run pnpm test:integration",
  "  pnpm test:integration",
  "  shell: /bin/bash -e {0}",
  "",
  "FAIL test/integration/webhooks.integration.test.ts > webhook delivery",
  "AssertionError: expected 202 to be 409",
  "  at test/integration/webhooks.integration.test.ts:68:24",
  "",
  "  Cause: Concurrent webhook replay when Redis key expires between SET NX and GET",
  "  returned 'acquired' without writing the new payload hash to `idem:evt_race_99`.",
  "",
  "Test Files  1 failed | 11 passed (12)",
  "     Tests  1 failed | 47 passed (48)",
  "Error: Process completed with exit code 1.",
].join("\n");

interface DemoState {
  config: AppConfig;
  repo: RepoInfo;
  worktrees: WorktreeInfo[];
  localDiff: LocalDiffSummary;
  prs: PrDetail[];
  threads: SavedThread[];
  usage: UsageSummary;
  sessionCostUsd: number;
  sessionAllowEdits: boolean;
  cancelledRunIds: Set<string>;
  streamSubscribers: Set<(event: AgentStreamEvent) => void>;
  approvalSubscribers: Set<(event: AgentApprovalRequest) => void>;
  pendingApprovals: Map<string, (decision: ApprovalDecision) => void>;
}

function createInitialState(): DemoState {
  const pr418Summary: PrSummary = {
    number: 418,
    title: "feat(webhooks): enforce idempotency keys and replay protection",
    state: "OPEN",
    isDraft: false,
    author: "maya-chen",
    headRefName: "feat/idempotency-keys",
    baseRefName: "main",
    updatedAt: "2026-12-15T10:18:00Z",
    additions: 31,
    deletions: 6,
    changedFiles: 3,
    reviewDecision: "CHANGES_REQUESTED",
    checksState: "FAILURE",
    url: "https://github.com/acme-corp/payments-api/pull/418",
    labels: ["security", "webhooks"],
  };

  const pr415Summary: PrSummary = {
    number: 415,
    title: "fix(proxy): retry on 401 after token refresh without leaking headers",
    state: "OPEN",
    isDraft: false,
    author: "devon-patel",
    headRefName: "fix/proxy-401-headers",
    baseRefName: "main",
    updatedAt: "2026-12-15T08:42:00Z",
    additions: 12,
    deletions: 3,
    changedFiles: 1,
    reviewDecision: "APPROVED",
    checksState: "SUCCESS",
    url: "https://github.com/acme-corp/payments-api/pull/415",
    labels: ["auth", "bug"],
  };

  const pr412Summary: PrSummary = {
    number: 412,
    title: "refactor(ui): migrate settings overlay to native dialog",
    state: "MERGED",
    isDraft: false,
    author: "jordan-lee",
    headRefName: "refactor/native-settings-dialog",
    baseRefName: "main",
    updatedAt: "2026-12-14T19:10:00Z",
    additions: 4,
    deletions: 2,
    changedFiles: 1,
    reviewDecision: "APPROVED",
    checksState: "SUCCESS",
    url: "https://github.com/acme-corp/payments-api/pull/412",
    labels: ["ui", "a11y"],
  };

  const prs: PrDetail[] = [
    {
      summary: pr418Summary,
      body: [
        "### Summary",
        "- Require `X-Webhook-Timestamp` and `X-Idempotency-Key` headers on inbound webhook deliveries.",
        "- Enforce a strict 5-minute replay window before HMAC verification.",
        "- Switch `RedisIdempotencyStore.claimKey` to atomic `SET NX EX` to prevent duplicate settlement races.",
        "",
        "### Verification",
        "- Added unit tests in `test/webhooks.test.ts`.",
      ].join("\n"),
      mergeable: "MERGEABLE",
      checks: [
        {
          name: "lint & typecheck",
          status: "COMPLETED",
          conclusion: "SUCCESS",
          detailsUrl: "https://github.com/acme-corp/payments-api/actions/runs/910421",
          runId: "910421",
        },
        {
          name: "unit-tests",
          status: "COMPLETED",
          conclusion: "SUCCESS",
          detailsUrl: "https://github.com/acme-corp/payments-api/actions/runs/910422",
          runId: "910422",
        },
        {
          name: "integration-tests",
          status: "COMPLETED",
          conclusion: "FAILURE",
          detailsUrl: "https://github.com/acme-corp/payments-api/actions/runs/910423",
          runId: "910423",
        },
      ],
      comments: [
        {
          id: "c-418-1",
          author: "alex-rivera",
          body: 'Watch out for `Number("")` evaluating to `0` here—still caught by the 5-minute check, though `timestampHeader.trim()` guard makes the error clearer.',
          createdAt: "2026-12-15T09:50:00Z",
          path: "src/webhooks/verify.ts",
          line: 34,
          isReviewComment: true,
        },
        {
          id: "c-418-2",
          author: "priya-nair",
          body: 'If the key expires in Redis between `SET NX` and `GET`, returning `"acquired"` without re-issuing `SET NX` leaves the key unclaimed. That looks like why `integration-tests` failed.',
          createdAt: "2026-12-15T10:04:00Z",
          path: "src/webhooks/idempotencyStore.ts",
          line: 24,
          isReviewComment: true,
        },
        {
          id: "c-418-3",
          author: "alex-rivera",
          body: "Great improvement moving to `SET NX EX`. Once the expiry race in `claimKey` is addressed and `integration-tests` goes green, this is ready to squash-merge.",
          createdAt: "2026-12-15T10:12:00Z",
          path: null,
          line: null,
          isReviewComment: false,
        },
      ],
      files: [
        { path: "src/webhooks/verify.ts", additions: 11, deletions: 0 },
        { path: "src/webhooks/idempotencyStore.ts", additions: 12, deletions: 5 },
        { path: "test/webhooks.test.ts", additions: 8, deletions: 1 },
      ],
      diff: PR_418_DIFF,
    },
    {
      summary: pr415Summary,
      body: [
        "### Summary",
        "- Strips hop-by-hop and client auth headers before forwarding upstream.",
        "- Avoids reusing the mutated `headers` object during the 401 token-refresh retry.",
      ].join("\n"),
      mergeable: "MERGEABLE",
      checks: [
        {
          name: "lint & typecheck",
          status: "COMPLETED",
          conclusion: "SUCCESS",
          detailsUrl: "https://github.com/acme-corp/payments-api/actions/runs/909881",
          runId: "909881",
        },
        {
          name: "unit-tests",
          status: "COMPLETED",
          conclusion: "SUCCESS",
          detailsUrl: "https://github.com/acme-corp/payments-api/actions/runs/909882",
          runId: "909882",
        },
      ],
      comments: [
        {
          id: "c-415-1",
          author: "maya-chen",
          body: "Clean fix! Confirmed `Authorization` from the initial attempt cannot bleed into `baseHeaders`.",
          createdAt: "2026-12-15T08:30:00Z",
          path: "src/proxy/authClient.ts",
          line: 34,
          isReviewComment: true,
        },
      ],
      files: [{ path: "src/proxy/authClient.ts", additions: 12, deletions: 3 }],
      diff: PR_415_DIFF,
    },
    {
      summary: pr412Summary,
      body: "Migrates the settings overlay to native `<dialog>` with `showModal()` for proper Escape key handling and focus trapping.",
      mergeable: "UNKNOWN",
      checks: [
        {
          name: "lint & typecheck",
          status: "COMPLETED",
          conclusion: "SUCCESS",
          detailsUrl: "https://github.com/acme-corp/payments-api/actions/runs/908110",
          runId: "908110",
        },
        {
          name: "ui-tests",
          status: "COMPLETED",
          conclusion: "SUCCESS",
          detailsUrl: "https://github.com/acme-corp/payments-api/actions/runs/908111",
          runId: "908111",
        },
      ],
      comments: [],
      files: [{ path: "src/components/SettingsModal.tsx", additions: 4, deletions: 2 }],
      diff: PR_412_DIFF,
    },
  ];

  const initialThread: SavedThread = {
    id: "demo-thread-418",
    repoPath: DEMO_REPO_PATH,
    title: "PR #418 CI failure triage",
    sessionId: "demo-session-418",
    updatedAt: "2026-12-15T10:15:00Z",
    messages: [
      {
        id: "demo-msg-1",
        role: "user",
        content: "Why is `integration-tests` failing on PR #418?",
        createdAt: "2026-12-15T10:14:00Z",
      },
      {
        id: "demo-msg-2",
        role: "assistant",
        content:
          'In `src/webhooks/idempotencyStore.ts` line 24, when `SET NX` fails and `GET` sees `null` (because the TTL expired between the two Redis commands), `claimKey` returns `"acquired"` without writing the key. Re-issuing `SET NX EX` on that fallback branch fixes the race.',
        createdAt: "2026-12-15T10:15:00Z",
      },
    ],
  };

  return {
    config: {
      backend: "direct_proxy",
      baseUrl: "https://proxy.corp.internal",
      apiKeyCommand: "jq -r '.token' ~/.corp-proxy-token.json",
      tokenRefreshCommand: "corp-auth refresh",
      model: "sonnet",
      exploreModel: "haiku",
      effort: "medium",
      recentRepos: [DEMO_REPO_PATH],
      prPollSeconds: 0,
      browserCheckMode: "auto",
      dailyBudgetUsd: 5,
      budgetMode: "warn",
      priceMultiplier: 1,
      autoApproveEdits: false,
      autoApproveCommands: false,
    },
    repo: {
      path: DEMO_REPO_PATH,
      name: "payments-api",
      branch: "feat/idempotency-keys",
      remoteUrl: "git@github.com:acme-corp/payments-api.git",
      githubSlug: "acme-corp/payments-api",
      dirtyCount: 2,
    },
    worktrees: [
      {
        path: DEMO_REPO_PATH,
        head: "8f3c21a",
        branch: "main",
        isMain: true,
        isDetached: false,
      },
      {
        path: `${DEMO_REPO_PATH}-wt/pr-418`,
        head: "a4d9e02",
        branch: "feat/idempotency-keys",
        isMain: false,
        isDetached: false,
      },
    ],
    localDiff: {
      statusLines: [" M src/webhooks/verify.ts", " M src/webhooks/idempotencyStore.ts"],
      unstagedDiff: LOCAL_UNSTAGED_DIFF,
      stagedDiff: "",
    },
    prs,
    threads: [initialThread],
    usage: {
      todayUsd: 0.12,
      last7DaysUsd: 0.84,
      todayRequests: 6,
      todayInputTokens: 28400,
      todayOutputTokens: 3200,
      todayCacheReadTokens: 215000,
      dailyBudgetUsd: 5,
      budgetMode: "warn",
      budgetExceeded: false,
    },
    sessionCostUsd: 0,
    sessionAllowEdits: false,
    cancelledRunIds: new Set<string>(),
    streamSubscribers: new Set<(event: AgentStreamEvent) => void>(),
    approvalSubscribers: new Set<(event: AgentApprovalRequest) => void>(),
    pendingApprovals: new Map<string, (decision: ApprovalDecision) => void>(),
  };
}

const state: DemoState = createInitialState();

function emitStream(event: AgentStreamEvent): void {
  for (const subscriber of state.streamSubscribers) {
    subscriber(event);
  }
}

async function streamTextChunks(runId: string, chunks: string[], delayMs = 35): Promise<string> {
  let accumulated = "";
  for (const chunk of chunks) {
    if (state.cancelledRunIds.has(runId)) {
      state.cancelledRunIds.delete(runId);
      emitStream({ runId, kind: "done", text: "", done: true });
      return accumulated;
    }
    await sleep(delayMs);
    if (state.cancelledRunIds.has(runId)) {
      state.cancelledRunIds.delete(runId);
      emitStream({ runId, kind: "done", text: "", done: true });
      return accumulated;
    }
    accumulated += chunk;
    emitStream({ runId, kind: "text", text: chunk, done: false });
  }
  emitStream({
    runId,
    kind: "done",
    text: "",
    sessionId: "demo-session-418",
    done: true,
  });
  return accumulated;
}

function buildExplainChunks(pr: PrDetail): string[] {
  if (pr.summary.number === 418) {
    return [
      "### Overview\n",
      "PR **#418** adds webhook replay protection and atomic idempotency claiming across `payments-api`.\n\n",
      "### Key Changes\n",
      "- **`src/webhooks/verify.ts`**: Requires `timestampHeader` and `idempotencyKey`, rejecting payloads outside a 5-minute (`MAX_REPLAY_WINDOW_MS`) window before running HMAC comparison.\n",
      "- **`src/webhooks/idempotencyStore.ts`**: Replaces non-atomic `GET` + `SET` with `SET ... NX EX` so concurrent retries cannot double-process the same event.\n",
      "- **`test/webhooks.test.ts`**: Updates existing signature call sites and verifies `acquired` / `duplicate` / `conflict` transitions.\n\n",
      "### Risks & Failing CI\n",
      '- **`integration-tests` failure**: On line 24 of `idempotencyStore.ts`, returning `"acquired"` when `GET` sees `null` leaves the key unwritten if it expired between `SET NX` and `GET`.',
    ];
  }
  if (pr.summary.number === 415) {
    return [
      "### Overview\n",
      "PR **#415** fixes header leakage and stale bearer reuse during `401` retries in `src/proxy/authClient.ts`.\n\n",
      "### Key Changes\n",
      "- Sanitizes incoming request headers once into `baseHeaders` before attaching the token.\n",
      "- Rebuilds the retry headers from `baseHeaders` after `tokenProvider.refresh()` resolves.",
    ];
  }
  return [
    `### Overview\n`,
    `PR **#${pr.summary.number}** (${pr.summary.title}) modifies ${pr.summary.changedFiles} file(s) (+${pr.summary.additions}/-${pr.summary.deletions}).\n\n`,
    pr.body || "No additional description provided.",
  ];
}

function buildAgentReply(prompt: string): { tools: string[]; chunks: string[] } {
  const lower = prompt.toLowerCase();

  if (lower.includes("integration-tests") || lower.includes("failing") || lower.includes("ci")) {
    return {
      tools: [
        "Read src/webhooks/idempotencyStore.ts",
        "Read test/integration/webhooks.integration.test.ts",
        "Bash pnpm test",
      ],
      chunks: [
        "I inspected the failing `integration-tests` log and `src/webhooks/idempotencyStore.ts`.\n\n",
        '**Root cause:** When a key expires in the tiny gap between `SET NX` and `GET`, `existing === null` returns `"acquired"` without re-claiming the key in Redis.\n\n',
        "**Suggested fix:**\n",
        "```ts\n",
        "if (existing === null) {\n",
        "  const retried = await this.client.set(redisKey, payloadHash, { NX: true, EX: this.ttlSeconds });\n",
        '  return retried === "OK" ? "acquired" : "duplicate";\n',
        "}\n",
        "```\n",
        "Notice this change is already staged in your local unstaged diff—commit and push to re-run CI.",
      ],
    };
  }

  if (lower.includes("review comment") || lower.includes("address the following")) {
    return {
      tools: ["Read src/webhooks/verify.ts", "Read src/webhooks/idempotencyStore.ts"],
      chunks: [
        "I reviewed the inline comments on **PR #418**:\n\n",
        "1. **`src/webhooks/verify.ts:34`**: Guard with `!timestampHeader?.trim() || !idempotencyKey?.trim()` so whitespace-only headers fail fast with a clear error before `Number(...)` runs.\n",
        '2. **`src/webhooks/idempotencyStore.ts:24`**: Retry `SET NX EX` when `existing === null` instead of returning `"acquired"` without persisting the lock.\n\n',
        "Both edits match the current working-tree patch in **Changes & Worktrees**.",
      ],
    };
  }

  return {
    tools: ["Read src/webhooks/verify.ts", "Grep claimKey"],
    chunks: [
      `Analyzed \`${state.repo.name}\` on branch \`${state.repo.branch}\`.\n\n`,
      "Here is what stands out for your prompt:\n",
      "- `verifyWebhookSignature` enforces the 5-minute replay window before HMAC verification.\n",
      "- `RedisIdempotencyStore.claimKey` uses `SET NX EX`, with a small expiry-window edge case at line 24 (`existing === null`).\n\n",
      "Let me know if you want me to draft a test case or prepare a commit message.",
    ],
  };
}

export const demoApi = {
  async getEnvironmentStatus(): Promise<EnvironmentStatus> {
    let allowedProxyHost: string | null = null;
    if (state.config.baseUrl) {
      try {
        allowedProxyHost = new URL(state.config.baseUrl).host;
      } catch {
        allowedProxyHost = null;
      }
    }
    return {
      gitInstalled: true,
      ghStatus: {
        installed: true,
        authenticated: true,
        summary: "Logged in to github.com as demo-engineer (demo mode)",
      },
      claudeInstalled: true,
      allowedProxyHost,
      zeroTelemetry: true,
    };
  },

  async getConfig(): Promise<AppConfig> {
    return { ...state.config, recentRepos: [...state.config.recentRepos] };
  },

  async updateConfig(config: AppConfig): Promise<AppConfig> {
    state.config = {
      ...config,
      recentRepos: [...config.recentRepos],
    };
    const dailyBudgetUsd = state.config.dailyBudgetUsd ?? null;
    const budgetMode = state.config.budgetMode ?? "warn";
    state.usage = {
      ...state.usage,
      dailyBudgetUsd,
      budgetMode,
      budgetExceeded: dailyBudgetUsd !== null && state.usage.todayUsd >= dailyBudgetUsd,
    };
    return { ...state.config, recentRepos: [...state.config.recentRepos] };
  },

  async inspectRepo(path: string): Promise<RepoInfo> {
    const trimmed = path.trim() || DEMO_REPO_PATH;
    if (trimmed === DEMO_REPO_PATH || trimmed === "~/src/payments-api") {
      return { ...state.repo };
    }
    const name = trimmed.split("/").filter(Boolean).pop() || "demo-repo";
    if (!state.config.recentRepos.includes(trimmed)) {
      state.config.recentRepos = [trimmed, ...state.config.recentRepos];
    }
    return {
      ...state.repo,
      path: trimmed,
      name,
    };
  },

  async listWorktrees(): Promise<WorktreeInfo[]> {
    return state.worktrees.map((w) => ({ ...w }));
  },

  async createWorktree(
    _repoPath: string,
    branch: string,
    baseRef?: string | null,
  ): Promise<WorktreeInfo> {
    const cleanBranch = branch.trim();
    if (!cleanBranch) {
      throw new Error("Branch name cannot be empty");
    }
    if (state.worktrees.some((w) => w.branch === cleanBranch)) {
      throw new Error(`Worktree for branch '${cleanBranch}' already exists`);
    }
    const slug = cleanBranch.replace(/[^a-zA-Z0-9_-]+/g, "-");
    const created: WorktreeInfo = {
      path: `${DEMO_REPO_PATH}-wt/${slug}`,
      head: baseRef?.trim() ? "8f3c21a" : "c9e104b",
      branch: cleanBranch,
      isMain: false,
      isDetached: false,
    };
    state.worktrees = [...state.worktrees, created];
    return { ...created };
  },

  async removeWorktree(_repoPath: string, worktreePath: string): Promise<void> {
    const target = state.worktrees.find((w) => w.path === worktreePath);
    if (!target) {
      throw new Error(`Worktree not found: ${worktreePath}`);
    }
    if (target.isMain) {
      throw new Error("Cannot remove the main repository worktree");
    }
    state.worktrees = state.worktrees.filter((w) => w.path !== worktreePath);
  },

  async getLocalDiff(): Promise<LocalDiffSummary> {
    return {
      statusLines: [...state.localDiff.statusLines],
      unstagedDiff: state.localDiff.unstagedDiff,
      stagedDiff: state.localDiff.stagedDiff,
    };
  },

  async commitAndPush(
    _repoPath: string,
    message: string,
    stageAll: boolean,
    push: boolean,
  ): Promise<string> {
    const cleanMsg = message.trim();
    if (!cleanMsg) {
      throw new Error("Commit message cannot be empty");
    }
    if (state.localDiff.statusLines.length === 0) {
      throw new Error("Nothing to commit, working tree clean");
    }
    if (stageAll || state.localDiff.stagedDiff.trim().length > 0) {
      state.localDiff = {
        statusLines: [],
        unstagedDiff: "",
        stagedDiff: "",
      };
      state.repo = {
        ...state.repo,
        dirtyCount: 0,
      };
    }
    const pushNote = push
      ? `\nTo git@github.com:acme-corp/payments-api.git\n   a4d9e02..d3b7e91  ${state.repo.branch} -> ${state.repo.branch}`
      : "";
    return `[${state.repo.branch} d3b7e91] ${cleanMsg}\n 2 files changed, 4 insertions(+), 2 deletions(-)${pushNote}`;
  },

  async listPrs(_repoPath: string, filter: PrStateFilter): Promise<PrSummary[]> {
    return state.prs
      .filter((pr) => {
        if (filter === "all") return true;
        return pr.summary.state.toLowerCase() === filter;
      })
      .map((pr) => ({ ...pr.summary, labels: [...pr.summary.labels] }));
  },

  async getPrDetail(_repoPath: string, number: number): Promise<PrDetail> {
    const found = state.prs.find((pr) => pr.summary.number === number);
    if (!found) {
      throw new Error(`Pull request #${number} not found`);
    }
    return {
      ...found,
      summary: { ...found.summary, labels: [...found.summary.labels] },
      checks: found.checks.map((c) => ({ ...c })),
      comments: found.comments.map((c) => ({ ...c })),
      files: found.files.map((f) => ({ ...f })),
    };
  },

  async getPrFailedLogs(_repoPath: string, number: number): Promise<string> {
    if (number === 418) {
      return PR_418_FAILED_LOGS;
    }
    return `No failed workflow logs recorded for PR #${number}.`;
  },

  async checkoutPrWorktree(_repoPath: string, number: number): Promise<WorktreeInfo> {
    const pr = state.prs.find((item) => item.summary.number === number);
    if (!pr) {
      throw new Error(`Pull request #${number} not found`);
    }
    const existing = state.worktrees.find((wt) => wt.branch === pr.summary.headRefName);
    if (existing) {
      return { ...existing };
    }
    const created: WorktreeInfo = {
      path: `${DEMO_REPO_PATH}-wt/pr-${number}`,
      head: "b72e419",
      branch: pr.summary.headRefName,
      isMain: false,
      isDetached: false,
    };
    state.worktrees = [...state.worktrees, created];
    return { ...created };
  },

  async createPr(
    _repoPath: string,
    title: string,
    body: string,
    base: string | null,
    draft: boolean,
  ): Promise<string> {
    const nextNumber = state.prs.reduce((max, pr) => Math.max(max, pr.summary.number), 418) + 1;
    const url = `https://github.com/acme-corp/payments-api/pull/${nextNumber}`;
    const newPr: PrDetail = {
      summary: {
        number: nextNumber,
        title: title.trim(),
        state: "OPEN",
        isDraft: draft,
        author: "demo-engineer",
        headRefName: state.repo.branch,
        baseRefName: base?.trim() || "main",
        updatedAt: new Date().toISOString(),
        additions: 4,
        deletions: 2,
        changedFiles: 2,
        reviewDecision: "REVIEW_REQUIRED",
        checksState: "PENDING",
        url,
        labels: draft ? ["draft"] : [],
      },
      body: body.trim(),
      mergeable: "MERGEABLE",
      checks: [
        {
          name: "lint & typecheck",
          status: "IN_PROGRESS",
          conclusion: "",
          detailsUrl: null,
          runId: null,
        },
      ],
      comments: [],
      files: [
        { path: "src/webhooks/verify.ts", additions: 1, deletions: 1 },
        { path: "src/webhooks/idempotencyStore.ts", additions: 3, deletions: 1 },
      ],
      diff: state.localDiff.unstagedDiff || PR_418_DIFF,
    };
    state.prs = [newPr, ...state.prs];
    return url;
  },

  async mergePr(_repoPath: string, number: number, method: PrMergeMethod): Promise<string> {
    const target = state.prs.find((pr) => pr.summary.number === number);
    if (!target) {
      throw new Error(`Pull request #${number} not found`);
    }
    target.summary = {
      ...target.summary,
      state: "MERGED",
      updatedAt: new Date().toISOString(),
    };
    target.mergeable = "UNKNOWN";
    return `Merged PR #${number} using ${method}`;
  },

  async submitPrReview(
    _repoPath: string,
    number: number,
    event: PrReviewEvent,
    body: string,
  ): Promise<string> {
    const target = state.prs.find((pr) => pr.summary.number === number);
    if (!target) {
      throw new Error(`Pull request #${number} not found`);
    }
    if (event === "approve") {
      target.summary = { ...target.summary, reviewDecision: "APPROVED" };
    } else if (event === "request_changes") {
      target.summary = { ...target.summary, reviewDecision: "CHANGES_REQUESTED" };
    }
    if (body.trim()) {
      target.comments = [
        ...target.comments,
        {
          id: `c-${number}-${Date.now()}`,
          author: "demo-engineer",
          body: body.trim(),
          createdAt: new Date().toISOString(),
          path: null,
          line: null,
          isReviewComment: false,
        },
      ];
    }
    return `Submitted ${event} review on PR #${number}`;
  },

  async listModels(): Promise<string[]> {
    return ["sonnet", "opus", "haiku", "claude-sonnet-4-20250514", "claude-3-7-sonnet"];
  },

  async discoverLocalPorts(): Promise<LocalPortInfo[]> {
    return [
      { port: 1420, process: "vite", pid: "48210", url: "http://localhost:1420" },
      { port: 5173, process: "node", pid: "48295", url: "http://localhost:5173" },
      { port: 3000, process: "payments-api", pid: "48312", url: "http://localhost:3000" },
    ];
  },

  async validatePreviewUrl(rawUrl: string): Promise<string> {
    const trimmed = rawUrl.trim();
    if (!trimmed) {
      throw new Error(`Invalid preview URL: ${rawUrl}`);
    }
    const withScheme =
      trimmed.startsWith("http://") || trimmed.startsWith("https://")
        ? trimmed
        : trimmed.includes("://")
          ? trimmed
          : `http://${trimmed}`;

    let parsed: URL;
    try {
      parsed = new URL(withScheme);
    } catch {
      throw new Error(`Invalid preview URL: ${rawUrl}`);
    }

    const host = parsed.hostname.toLowerCase();
    if (parsed.protocol !== "http:" || (host !== "localhost" && host !== "127.0.0.1")) {
      throw new Error(
        "Embedded browser preview is restricted to http://localhost or http://127.0.0.1",
      );
    }

    return parsed.toString();
  },

  async getPreviewProxyUrl(targetUrl: string): Promise<PreviewProxyTarget> {
    const validated = await this.validatePreviewUrl(targetUrl);
    const nonce =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `nonce-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    return {
      proxyUrl: `/__codedeck_preview?target=${encodeURIComponent(validated)}&nonce=${encodeURIComponent(nonce)}`,
      nonce,
    };
  },

  async explainPr(_repoPath: string, number: number, runId: string): Promise<AgentRunResult> {
    const pr = state.prs.find((item) => item.summary.number === number);
    if (!pr) {
      throw new Error(`Pull request #${number} not found`);
    }
    const text = await streamTextChunks(runId, buildExplainChunks(pr), 30);
    return {
      runId,
      text,
      sessionId: null,
      backend: state.config.backend,
    };
  },

  async generatePrReviewGuide(_repoPath: string, number: number): Promise<ReviewGuideStep[]> {
    await sleep(140);
    if (number === 418) {
      return [
        {
          step: 1,
          title: "Verify replay window and header checks",
          file: "src/webhooks/verify.ts",
          startLine: 34,
          summary:
            "Enforces presence of timestamp/idempotency headers and rejects requests older or newer than 5 minutes before HMAC verification.",
          whatToVerify:
            "Confirm seconds-to-ms conversion and whitespace/empty-string header edge cases.",
          risk: "high",
        },
        {
          step: 2,
          title: "Inspect atomic Redis SET NX EX idempotency claim",
          file: "src/webhooks/idempotencyStore.ts",
          startLine: 24,
          summary:
            "Replaces check-then-set with SET NX EX, then inspects existing payload hash on contention.",
          whatToVerify:
            "Verify what happens when existing === null after TTL expiry between SET NX and GET.",
          risk: "high",
        },
        {
          step: 3,
          title: "Confirm replay & duplicate test coverage",
          file: "test/webhooks.test.ts",
          startLine: 31,
          summary:
            "Updates existing verifyWebhookSignature call sites and asserts acquired, duplicate, and conflict states.",
          whatToVerify: "Check whether an integration test covers concurrent key-expiry races.",
          risk: "medium",
        },
      ];
    }

    if (number === 415) {
      return [
        {
          step: 1,
          title: "Check header sanitization before 401 retry",
          file: "src/proxy/authClient.ts",
          startLine: 34,
          summary:
            "Builds clean baseHeaders once and avoids spreading stale Authorization headers during retry.",
          whatToVerify:
            "Confirm hop-by-hop headers are stripped on both initial and retried requests.",
          risk: "medium",
        },
      ];
    }

    return [
      {
        step: 1,
        title: "Review native dialog migration",
        file: "src/components/SettingsModal.tsx",
        startLine: 15,
        summary: "Switches custom overlay div to native <dialog> with showModal() lifecycle sync.",
        whatToVerify: "Ensure onClose resets state cleanly when Escape is pressed.",
        risk: "low",
      },
    ];
  },

  async draftPrContent(): Promise<DraftPrContent> {
    await sleep(120);
    return {
      title: "fix(webhooks): close Redis TTL expiry race and trim replay headers",
      body: [
        "### Summary",
        "- Reject whitespace-only `X-Webhook-Timestamp` and `X-Idempotency-Key` headers in `verifyWebhookSignature`.",
        "- Re-issue `SET NX EX` in `RedisIdempotencyStore.claimKey` if a key expires between `SET NX` and `GET`.",
        "",
        "### Test Plan",
        "- `pnpm test` (`test/webhooks.test.ts` and `integration-tests` pass)",
      ].join("\n"),
    };
  },

  async runAgentTurn(params: {
    runId: string;
    repoPath: string;
    prompt: string;
    history: ChatMessage[];
    resumeSessionId: string | null;
    enableBrowserTools?: boolean;
    browserCheckMode?: BrowserCheckMode;
    activePreviewUrl?: string | null;
  }): Promise<AgentRunResult> {
    const { tools, chunks } = buildAgentReply(params.prompt);
    for (const toolLabel of tools) {
      if (state.cancelledRunIds.has(params.runId)) {
        break;
      }
      emitStream({
        runId: params.runId,
        kind: "tool",
        text: toolLabel,
        done: false,
      });
      await sleep(30);
    }

    let deniedEdit = false;
    if (
      !state.cancelledRunIds.has(params.runId) &&
      state.config.backend === "direct_proxy" &&
      !state.config.autoApproveEdits &&
      !state.sessionAllowEdits &&
      state.approvalSubscribers.size > 0
    ) {
      const approvalId = `demo-approval-${Date.now()}`;
      const decision = await new Promise<ApprovalDecision>((resolve) => {
        state.pendingApprovals.set(approvalId, resolve);
        const req: AgentApprovalRequest = {
          approvalId,
          runId: params.runId,
          tool: "edit_file",
          summary: "Edit src/webhooks/idempotencyStore.ts (re-issue SET NX EX on TTL race)",
          detail: [
            "- if (existing === null) {",
            '-   return "acquired";',
            "- }",
            "+ if (existing === null) {",
            "+   const retried = await this.client.set(redisKey, payloadHash, { NX: true, EX: this.ttlSeconds });",
            '+   if (retried === "OK") return "acquired";',
            "+ }",
          ].join("\n"),
          path: "src/webhooks/idempotencyStore.ts",
          command: null,
        };
        for (const sub of state.approvalSubscribers) {
          sub(req);
        }
      });

      if (decision === "allow_session") {
        state.sessionAllowEdits = true;
      }
      if (decision === "deny") {
        deniedEdit = true;
      } else {
        emitStream({
          runId: params.runId,
          kind: "tool",
          text: "edit_file",
          done: false,
        });
      }
    }

    const finalChunks = deniedEdit
      ? [
          "Skipped editing `src/webhooks/idempotencyStore.ts` per your approval decision. ",
          "Let me know if you want a different approach or just a patch snippet.",
        ]
      : chunks;
    const text = await streamTextChunks(params.runId, finalChunks, 35);

    const turnInputTokens = 1850;
    const turnOutputTokens = 420;
    const turnCacheWriteTokens = 0;
    const turnCacheReadTokens = 16400;
    const multiplier = state.config.priceMultiplier ?? 1;
    const turnCostUsd = Number((0.004 * multiplier).toFixed(4));
    state.sessionCostUsd = Number((state.sessionCostUsd + turnCostUsd).toFixed(4));
    const dailyBudgetUsd = state.config.dailyBudgetUsd ?? null;
    const budgetMode = state.config.budgetMode ?? "warn";
    const nextTodayUsd = Number((state.usage.todayUsd + turnCostUsd).toFixed(4));
    const budgetExceeded = dailyBudgetUsd !== null && nextTodayUsd >= dailyBudgetUsd;

    state.usage = {
      todayUsd: nextTodayUsd,
      last7DaysUsd: Number((state.usage.last7DaysUsd + turnCostUsd).toFixed(4)),
      todayRequests: state.usage.todayRequests + 1,
      todayInputTokens: state.usage.todayInputTokens + turnInputTokens,
      todayOutputTokens: state.usage.todayOutputTokens + turnOutputTokens,
      todayCacheReadTokens: state.usage.todayCacheReadTokens + turnCacheReadTokens,
      dailyBudgetUsd,
      budgetMode,
      budgetExceeded,
    };

    const usageEvent: AgentUsageEvent = {
      model: state.config.model,
      inputTokens: turnInputTokens,
      outputTokens: turnOutputTokens,
      cacheWriteTokens: turnCacheWriteTokens,
      cacheReadTokens: turnCacheReadTokens,
      turnCostUsd,
      sessionCostUsd: state.sessionCostUsd,
      todayCostUsd: nextTodayUsd,
      dailyBudgetUsd,
      budgetExceeded,
    };

    emitStream({
      runId: params.runId,
      kind: "usage",
      text: JSON.stringify(usageEvent),
      done: false,
    });

    return {
      runId: params.runId,
      text,
      sessionId: params.resumeSessionId ?? "demo-session-418",
      backend: state.config.backend,
    };
  },

  async cancelAgentRun(runId: string): Promise<boolean> {
    state.cancelledRunIds.add(runId);
    for (const [id, resolve] of state.pendingApprovals.entries()) {
      state.pendingApprovals.delete(id);
      resolve("deny");
    }
    return true;
  },

  async getUsageSummary(): Promise<UsageSummary> {
    const dailyBudgetUsd = state.config.dailyBudgetUsd ?? null;
    const budgetMode = state.config.budgetMode ?? "warn";
    return {
      ...state.usage,
      dailyBudgetUsd,
      budgetMode,
      budgetExceeded: dailyBudgetUsd !== null && state.usage.todayUsd >= dailyBudgetUsd,
    };
  },

  async resolveAgentApproval(approvalId: string, decision: ApprovalDecision): Promise<boolean> {
    const resolver = state.pendingApprovals.get(approvalId);
    if (!resolver) return false;
    state.pendingApprovals.delete(approvalId);
    resolver(decision);
    return true;
  },

  async listThreads(repoPath: string): Promise<SavedThread[]> {
    return state.threads
      .filter((t) => t.repoPath === repoPath || repoPath === DEMO_REPO_PATH)
      .map((t) => ({ ...t, messages: [...t.messages] }));
  },

  async saveThread(thread: SavedThread): Promise<void> {
    const idx = state.threads.findIndex((t) => t.id === thread.id);
    const copy: SavedThread = { ...thread, messages: [...thread.messages] };
    if (idx >= 0) {
      state.threads[idx] = copy;
    } else {
      state.threads = [copy, ...state.threads];
    }
  },

  async deleteThread(threadId: string): Promise<void> {
    state.threads = state.threads.filter((t) => t.id !== threadId);
  },

  async listenAgentStream(handler: (event: AgentStreamEvent) => void): Promise<() => void> {
    state.streamSubscribers.add(handler);
    return () => {
      state.streamSubscribers.delete(handler);
    };
  },

  async listenAgentApproval(handler: (event: AgentApprovalRequest) => void): Promise<() => void> {
    state.approvalSubscribers.add(handler);
    return () => {
      state.approvalSubscribers.delete(handler);
    };
  },

  async listenBrowserCommand(_handler: (event: BrowserCommandEvent) => void): Promise<() => void> {
    return () => {};
  },

  async submitBrowserBridgeResult(
    _requestId: string,
    _result: unknown = null,
    _error: string | null = null,
  ): Promise<void> {},

  async pickRepoDirectory(): Promise<string | null> {
    if (typeof window !== "undefined" && typeof window.prompt === "function") {
      const selected = window.prompt("Demo mode — enter repository path:", DEMO_REPO_PATH);
      return selected?.trim() ? selected.trim() : null;
    }
    return DEMO_REPO_PATH;
  },

  async openExternalUrl(url: string): Promise<void> {
    const trimmed = url.trim();
    if (!trimmed) return;
    if (typeof window !== "undefined") {
      window.open(trimmed, "_blank", "noopener,noreferrer");
    }
  },
};
