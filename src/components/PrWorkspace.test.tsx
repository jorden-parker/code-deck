import { useState } from "react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PrWorkspace } from "./PrWorkspace";
import * as api from "../api";
import type { GhStatus, PrDetail, PrSummary, RepoInfo, ReviewGuideStep } from "../types";

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    cancelAgentRun: vi.fn(),
    createRunId: vi.fn(() => "test-run-1"),
    explainPr: vi.fn(),
    generatePrReviewGuide: vi.fn(),
    getPrFailedLogs: vi.fn(),
    listenAgentStream: vi.fn(async () => () => {}),
    mergePr: vi.fn(),
    openExternalUrl: vi.fn(),
    submitPrReview: vi.fn(),
  };
});

const mockedGeneratePrReviewGuide = vi.mocked(api.generatePrReviewGuide);

const MOCK_REPO: RepoInfo = {
  path: "/Users/jorden/src/demo-repo",
  name: "demo-repo",
  branch: "main",
  remoteUrl: "https://github.com/acme/demo-repo.git",
  githubSlug: "acme/demo-repo",
  dirtyCount: 0,
};

const MOCK_GH_STATUS: GhStatus = {
  installed: true,
  authenticated: true,
  summary: "Authenticated",
};

const PR_LIST: PrSummary[] = [
  {
    number: 101,
    title: "Add diff parser tests",
    state: "OPEN",
    isDraft: false,
    author: "alice",
    headRefName: "feat/diff-tests",
    baseRefName: "main",
    updatedAt: "2026-12-15T09:00:00Z",
    additions: 45,
    deletions: 4,
    changedFiles: 2,
    reviewDecision: "REVIEW_REQUIRED",
    checksState: "SUCCESS",
    url: "https://github.com/acme/demo-repo/pull/101",
    labels: ["testing"],
  },
  {
    number: 102,
    title: "Harden localhost preview validation",
    state: "OPEN",
    isDraft: false,
    author: "bob",
    headRefName: "fix/preview-validation",
    baseRefName: "main",
    updatedAt: "2026-12-15T10:00:00Z",
    additions: 22,
    deletions: 8,
    changedFiles: 1,
    reviewDecision: "CHANGES_REQUESTED",
    checksState: "FAILURE",
    url: "https://github.com/acme/demo-repo/pull/102",
    labels: ["security"],
  },
];

const SAMPLE_DIFF = [
  "diff --git a/src/preview.ts b/src/preview.ts",
  "index 1111111..2222222 100644",
  "--- a/src/preview.ts",
  "+++ b/src/preview.ts",
  "@@ -1,3 +1,4 @@",
  " export function validate(url: string): boolean {",
  "-  return url.startsWith('http://');",
  "+  const parsed = new URL(url);",
  "+  return parsed.hostname === 'localhost';",
  " }",
].join("\n");

const PR_102_DETAIL: PrDetail = {
  summary: PR_LIST[1],
  body: "Ensures only localhost URLs are accepted for preview.",
  mergeable: "MERGEABLE",
  checks: [
    {
      name: "unit-tests",
      status: "COMPLETED",
      conclusion: "SUCCESS",
      detailsUrl: "https://github.com/acme/demo-repo/actions/runs/1",
      runId: "1",
    },
  ],
  comments: [
    {
      id: "c1",
      author: "reviewer1",
      body: "Also allow 127.0.0.1 explicitly.",
      createdAt: "2026-12-15T10:05:00Z",
      path: "src/preview.ts",
      line: 3,
      isReviewComment: true,
    },
    {
      id: "c2",
      author: "reviewer2",
      body: "Add unit test coverage for external domains.",
      createdAt: "2026-12-15T10:10:00Z",
      path: null,
      line: null,
      isReviewComment: false,
    },
  ],
  files: [{ path: "src/preview.ts", additions: 2, deletions: 1 }],
  diff: SAMPLE_DIFF,
};

const GUIDE_STEPS: ReviewGuideStep[] = [
  {
    step: 1,
    title: "Verify localhost hostname check",
    file: "src/preview.ts",
    startLine: 3,
    summary: "Checks parsed hostname against localhost.",
    whatToVerify: "Confirm IPv4 loopback and port parsing work as intended.",
    risk: "high",
  },
  {
    step: 2,
    title: "Confirm function signature remains stable",
    file: "src/preview.ts",
    startLine: 1,
    summary: "Public validate helper keeps boolean return type.",
    whatToVerify: "No breaking caller assumptions.",
    risk: "low",
  },
];

interface HarnessProps {
  onSendToAgent?: (prompt: string, autoSend?: boolean) => void;
}

function PrWorkspaceHarness({ onSendToAgent = vi.fn() }: HarnessProps) {
  const [selectedPrNumber, setSelectedPrNumber] = useState<number | null>(null);
  const prDetail = selectedPrNumber === 102 ? PR_102_DETAIL : null;

  return (
    <PrWorkspace
      repo={MOCK_REPO}
      ghStatus={MOCK_GH_STATUS}
      prs={PR_LIST}
      prsLoading={false}
      selectedPrNumber={selectedPrNumber}
      prDetail={prDetail}
      detailLoading={false}
      stateFilter="open"
      onStateFilterChange={vi.fn()}
      onSelectPr={setSelectedPrNumber}
      onRefreshPrs={vi.fn()}
      onOpenNewPrModal={vi.fn()}
      onCheckoutWorktree={vi.fn(async () => {})}
      onSendToAgent={onSendToAgent}
      onPrMutated={vi.fn(async () => {})}
      onNotify={vi.fn()}
    />
  );
}

describe("PrWorkspace", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedGeneratePrReviewGuide.mockResolvedValue(GUIDE_STEPS);
  });

  it("lists PRs and renders PR detail when a PR is selected", () => {
    render(<PrWorkspaceHarness />);

    expect(screen.getByText("Select a Pull Request")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /#101.*Add diff parser tests/i }),
    ).toBeInTheDocument();

    const pr102Button = screen.getByRole("button", {
      name: /#102.*Harden localhost preview validation/i,
    });
    fireEvent.click(pr102Button);

    expect(
      screen.getByRole("heading", { name: "Harden localhost preview validation" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Ensures only localhost URLs are accepted for preview."),
    ).toBeInTheDocument();
    expect(screen.getByText("unit-tests")).toBeInTheDocument();
  });

  it("renders ordered review guide steps and jumps to the diff tab", async () => {
    render(<PrWorkspaceHarness />);

    fireEvent.click(
      screen.getByRole("button", { name: /#102.*Harden localhost preview validation/i }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Review Guide" }));

    await waitFor(() => {
      expect(mockedGeneratePrReviewGuide).toHaveBeenCalledWith(MOCK_REPO.path, 102, "test-run-1");
    });

    const guidePanel = screen.getByRole("tabpanel", { name: /Review Guide/i });
    const stepItems = await within(guidePanel).findAllByRole("listitem");
    expect(stepItems).toHaveLength(2);
    expect(within(stepItems[0]).getByText("Step 1")).toBeInTheDocument();
    expect(within(stepItems[0]).getByText("Verify localhost hostname check")).toBeInTheDocument();
    expect(within(stepItems[0]).getByText("high risk")).toBeInTheDocument();
    expect(within(stepItems[0]).getByText("src/preview.ts:3")).toBeInTheDocument();
    expect(within(stepItems[1]).getByText("Step 2")).toBeInTheDocument();
    expect(
      within(stepItems[1]).getByText("Confirm function signature remains stable"),
    ).toBeInTheDocument();

    const diffTab = screen.getByRole("tab", { name: /Files & Diff/i });
    expect(diffTab).toHaveAttribute("aria-selected", "false");

    fireEvent.click(within(stepItems[0]).getByRole("button", { name: "Jump to diff" }));

    expect(diffTab).toHaveAttribute("aria-selected", "true");
    const diffPanel = screen.getByRole("tabpanel", { name: /Files & Diff/i });
    expect(within(diffPanel).getByText("1 changed files")).toBeInTheDocument();
    expect(
      within(diffPanel).getByText("return parsed.hostname === 'localhost';"),
    ).toBeInTheDocument();
  });

  it("invokes onSendToAgent with comment context when clicking Address Comments", () => {
    const onSendToAgent = vi.fn();
    render(<PrWorkspaceHarness onSendToAgent={onSendToAgent} />);

    fireEvent.click(
      screen.getByRole("button", { name: /#102.*Harden localhost preview validation/i }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Address Comments (2)" }));

    expect(onSendToAgent).toHaveBeenCalledTimes(1);
    const [prompt, autoSend] = onSendToAgent.mock.calls[0];
    expect(autoSend).toBe(true);
    expect(prompt).toContain("PR #102 (Harden localhost preview validation");
    expect(prompt).toContain("fix/preview-validation");
    expect(prompt).toContain("@reviewer1 (src/preview.ts:3): Also allow 127.0.0.1 explicitly.");
    expect(prompt).toContain("@reviewer2: Add unit test coverage for external domains.");
  });
});
