import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AgentChat } from "./AgentChat";
import * as api from "../api";
import type {
  AgentApprovalRequest,
  AgentRunResult,
  AgentStreamEvent,
  AgentUsageEvent,
  AppConfig,
  UsageSummary,
} from "../types";

let idCounter = 0;

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    cancelAgentRun: vi.fn(),
    createRunId: vi.fn(() => `test-id-${++idCounter}`),
    deleteThread: vi.fn(),
    getUsageSummary: vi.fn(),
    listThreads: vi.fn(),
    listenAgentApproval: vi.fn(),
    listenAgentStream: vi.fn(),
    resolveAgentApproval: vi.fn(),
    runAgentTurn: vi.fn(),
    saveThread: vi.fn(),
  };
});

const mockedGetUsageSummary = vi.mocked(api.getUsageSummary);
const mockedListThreads = vi.mocked(api.listThreads);
const mockedListenAgentApproval = vi.mocked(api.listenAgentApproval);
const mockedListenAgentStream = vi.mocked(api.listenAgentStream);
const mockedResolveAgentApproval = vi.mocked(api.resolveAgentApproval);
const mockedRunAgentTurn = vi.mocked(api.runAgentTurn);
const mockedSaveThread = vi.mocked(api.saveThread);

const BASE_DIRECT_PROXY_CONFIG: AppConfig = {
  backend: "direct_proxy",
  baseUrl: "https://proxy.internal/v1",
  apiKeyCommand: null,
  tokenRefreshCommand: null,
  model: "sonnet",
  exploreModel: "haiku",
  effort: "medium",
  recentRepos: ["/Users/jorden/src/demo-repo"],
  prPollSeconds: 0,
  browserCheckMode: "auto",
  dailyBudgetUsd: null,
  budgetMode: "warn",
  priceMultiplier: 1,
  autoApproveEdits: false,
  autoApproveCommands: false,
};

const BASE_USAGE_SUMMARY: UsageSummary = {
  todayUsd: 0.12,
  last7DaysUsd: 0.84,
  todayRequests: 4,
  todayInputTokens: 28400,
  todayOutputTokens: 2100,
  todayCacheReadTokens: 215000,
  dailyBudgetUsd: null,
  budgetMode: "warn",
  budgetExceeded: false,
};

describe("AgentChat", () => {
  let streamHandler: ((event: AgentStreamEvent) => void) | null = null;
  let approvalHandler: ((event: AgentApprovalRequest) => void) | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    idCounter = 0;
    streamHandler = null;
    approvalHandler = null;

    mockedGetUsageSummary.mockResolvedValue({ ...BASE_USAGE_SUMMARY });
    mockedListThreads.mockResolvedValue([]);
    mockedSaveThread.mockResolvedValue(undefined);
    mockedResolveAgentApproval.mockResolvedValue(true);
    mockedListenAgentStream.mockImplementation(async (handler) => {
      streamHandler = handler;
      return () => {
        streamHandler = null;
      };
    });
    mockedListenAgentApproval.mockImplementation(async (handler) => {
      approvalHandler = handler;
      return () => {
        approvalHandler = null;
      };
    });
  });

  it("renders the live cost meter and enabled Auto | Manual | Off browser switcher in direct_proxy mode", async () => {
    const onBrowserCheckModeChange = vi.fn();

    render(
      <AgentChat
        repoPath="/Users/jorden/src/demo-repo"
        config={{ ...BASE_DIRECT_PROXY_CONFIG, dailyBudgetUsd: 5 }}
        models={["sonnet", "opus", "haiku"]}
        activePreviewUrl="http://localhost:5173"
        externalPrompt={null}
        onConsumeExternalPrompt={vi.fn()}
        onModelChange={vi.fn()}
        onBrowserCheckModeChange={onBrowserCheckModeChange}
        onNotify={vi.fn()}
      />,
    );

    expect(screen.getByText("Direct Proxy")).toBeInTheDocument();

    const browserGroup = screen.getByRole("group", { name: "Browser self-check mode" });
    expect(browserGroup).not.toHaveClass("is-disabled");

    const autoBtn = within(browserGroup).getByRole("button", { name: "Auto" });
    const manualBtn = within(browserGroup).getByRole("button", { name: "Manual" });
    const offBtn = within(browserGroup).getByRole("button", { name: "Off" });

    expect(autoBtn).toBeEnabled();
    expect(autoBtn).toHaveAttribute("aria-pressed", "true");
    expect(manualBtn).toBeEnabled();
    expect(offBtn).toBeEnabled();

    fireEvent.click(manualBtn);
    expect(onBrowserCheckModeChange).toHaveBeenCalledWith("manual");

    const costBar = await screen.findByLabelText("Usage and cost summary");
    expect(costBar).toHaveTextContent(
      /Session \$0\.00 · Today \$0\.12 \/ \$5\.00 budget · 88% cached/,
    );
  });

  it("updates cost meter live when usage stream events arrive", async () => {
    let resolveTurn!: (value: AgentRunResult) => void;
    mockedRunAgentTurn.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveTurn = resolve;
        }),
    );

    render(
      <AgentChat
        repoPath="/Users/jorden/src/demo-repo"
        config={{ ...BASE_DIRECT_PROXY_CONFIG, dailyBudgetUsd: 0.15 }}
        models={["sonnet"]}
        activePreviewUrl={null}
        externalPrompt={null}
        onConsumeExternalPrompt={vi.fn()}
        onModelChange={vi.fn()}
        onBrowserCheckModeChange={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    await screen.findByText(/Today \$0\.12/);

    const composer = screen.getByLabelText("Message to Agent");
    fireEvent.change(composer, { target: { value: "Check webhook tests" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => {
      expect(mockedRunAgentTurn).toHaveBeenCalledTimes(1);
      expect(streamHandler).not.toBeNull();
    });

    const activeRunId = mockedRunAgentTurn.mock.calls[0][0].runId;

    const usagePayload: AgentUsageEvent = {
      model: "sonnet",
      inputTokens: 1200,
      outputTokens: 350,
      cacheWriteTokens: 0,
      cacheReadTokens: 12000,
      turnCostUsd: 0.04,
      sessionCostUsd: 0.04,
      todayCostUsd: 0.16,
      dailyBudgetUsd: 0.15,
      budgetExceeded: true,
    };

    act(() => {
      streamHandler?.({
        runId: activeRunId,
        kind: "usage",
        text: JSON.stringify(usagePayload),
        done: false,
      });
    });

    const costBar = screen.getByLabelText("Usage and cost summary");
    expect(costBar).toHaveTextContent(/Session \$0\.04 · Today \$0\.16 \/ \$0\.15 budget/);
    expect(costBar).toHaveClass("is-over-budget");

    await act(async () => {
      resolveTurn({
        runId: activeRunId,
        text: "Done checking.",
        sessionId: "sess-1",
        backend: "direct_proxy",
      });
    });
  });

  it("displays an inline approval card on agent-approval and calls resolveAgentApproval when Approve is clicked", async () => {
    let resolveTurn!: (value: AgentRunResult) => void;
    mockedRunAgentTurn.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveTurn = resolve;
        }),
    );

    render(
      <AgentChat
        repoPath="/Users/jorden/src/demo-repo"
        config={BASE_DIRECT_PROXY_CONFIG}
        models={["sonnet"]}
        activePreviewUrl={null}
        externalPrompt={null}
        onConsumeExternalPrompt={vi.fn()}
        onModelChange={vi.fn()}
        onBrowserCheckModeChange={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(approvalHandler).not.toBeNull();
    });

    const composer = screen.getByLabelText("Message to Agent");
    fireEvent.change(composer, { target: { value: "Fix the failing unit test" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => {
      expect(mockedRunAgentTurn).toHaveBeenCalledTimes(1);
    });

    const activeRunId = mockedRunAgentTurn.mock.calls[0][0].runId;

    act(() => {
      approvalHandler?.({
        approvalId: "approval-42",
        runId: activeRunId,
        tool: "edit_file",
        summary: "Update src/webhooks/verify.ts",
        detail:
          "--- a/src/webhooks/verify.ts\n+++ b/src/webhooks/verify.ts\n+if (!idempotencyKey?.trim())",
        path: "src/webhooks/verify.ts",
        command: null,
      });
    });

    const approvalCard = await screen.findByRole("region", { name: "Pending tool approval" });
    expect(within(approvalCard).getByText("edit_file")).toBeInTheDocument();
    expect(within(approvalCard).getByText("Update src/webhooks/verify.ts")).toBeInTheDocument();
    expect(within(approvalCard).getByText("src/webhooks/verify.ts")).toBeInTheDocument();
    expect(
      within(approvalCard).getByText(/\+if \(!idempotencyKey\?\.trim\(\)\)/),
    ).toBeInTheDocument();

    expect(
      within(approvalCard).getByRole("button", { name: "Approve for session" }),
    ).toBeInTheDocument();
    expect(within(approvalCard).getByRole("button", { name: "Deny" })).toBeInTheDocument();

    fireEvent.click(within(approvalCard).getByRole("button", { name: "Approve" }));

    await waitFor(() => {
      expect(mockedResolveAgentApproval).toHaveBeenCalledWith("approval-42", "allow");
    });

    await waitFor(() => {
      expect(
        screen.queryByRole("region", { name: "Pending tool approval" }),
      ).not.toBeInTheDocument();
    });

    await act(async () => {
      resolveTurn({
        runId: activeRunId,
        text: "Updated verify.ts.",
        sessionId: "sess-1",
        backend: "direct_proxy",
      });
    });
  });
});
