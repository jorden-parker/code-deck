import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createRef } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { LocalBrowserPane, type LocalBrowserPaneHandle } from "./LocalBrowserPane";
import * as api from "../api";
import type { BrowserPageSnapshot, PickedElement } from "../types";

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    discoverLocalPorts: vi.fn(),
    validatePreviewUrl: vi.fn(),
    getPreviewProxyUrl: vi.fn(),
    openExternalUrl: vi.fn(),
  };
});

const mockedDiscoverLocalPorts = vi.mocked(api.discoverLocalPorts);
const mockedValidatePreviewUrl = vi.mocked(api.validatePreviewUrl);
const mockedGetPreviewProxyUrl = vi.mocked(api.getPreviewProxyUrl);

const SAMPLE_ELEMENT: PickedElement = {
  selector: "#checkout-submit",
  tagName: "button",
  id: "checkout-submit",
  className: "btn-primary",
  text: "Pay $42.00",
  htmlSnippet: '<button id="checkout-submit" class="btn-primary">Pay $42.00</button>',
  rect: { x: 120, y: 340, width: 164, height: 40 },
  styles: {
    color: "rgb(255, 255, 255)",
    backgroundColor: "rgb(0, 112, 243)",
    fontSize: "14px",
    padding: "8px 16px",
    display: "inline-flex",
  },
  pathname: "/checkout",
};

describe("LocalBrowserPane", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedDiscoverLocalPorts.mockResolvedValue([
      { port: 3000, process: "node", pid: "101", url: "http://localhost:3000" },
      { port: 5173, process: "vite", pid: "202", url: "http://localhost:5173" },
    ]);
    mockedValidatePreviewUrl.mockImplementation(async (rawUrl: string) => rawUrl.trim());
    mockedGetPreviewProxyUrl.mockImplementation(async (targetUrl: string) => ({
      proxyUrl: targetUrl,
      nonce: "test-nonce-123",
    }));
  });

  it("renders discovered local port chips and clicking one loads the sandboxed iframe", async () => {
    render(<LocalBrowserPane />);

    const viteChip = await screen.findByRole("button", { name: ":5173 (vite)" });
    expect(screen.getByRole("button", { name: ":3000 (node)" })).toBeInTheDocument();
    expect(screen.queryByTitle("Localhost application preview")).not.toBeInTheDocument();

    fireEvent.click(viteChip);

    await waitFor(() => {
      expect(mockedValidatePreviewUrl).toHaveBeenCalledWith("http://localhost:5173");
      expect(mockedGetPreviewProxyUrl).toHaveBeenCalledWith("http://localhost:5173");
    });

    const iframe = await screen.findByTitle("Localhost application preview");
    expect(iframe.tagName).toBe("IFRAME");
    expect(iframe).toHaveAttribute("src", "http://localhost:5173");
    expect(iframe).toHaveAttribute(
      "sandbox",
      "allow-scripts allow-forms allow-same-origin allow-popups",
    );
  });

  it("shows an accessible inline error for non-localhost URLs and does not load the iframe", async () => {
    mockedValidatePreviewUrl.mockRejectedValueOnce(
      new Error("Preview URL must use http://localhost or http://127.0.0.1"),
    );

    render(<LocalBrowserPane />);
    await screen.findByRole("button", { name: ":3000 (node)" });

    const input = screen.getByLabelText("Localhost Preview URL");
    fireEvent.change(input, { target: { value: "https://example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "Go" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Preview URL must use http://localhost or http://127.0.0.1");
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(input).toHaveAttribute("aria-describedby", alert.id);
    expect(screen.queryByTitle("Localhost application preview")).not.toBeInTheDocument();
  });

  it("picks an element, pins a comment, and sends formatted context to the agent", async () => {
    const onSendToAgent = vi.fn();
    render(<LocalBrowserPane onSendToAgent={onSendToAgent} />);

    fireEvent.click(await screen.findByRole("button", { name: ":5173 (vite)" }));
    await screen.findByTitle("Localhost application preview");

    const pickButton = screen.getByRole("button", { name: "Pick Element" });
    fireEvent.click(pickButton);
    expect(pickButton).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText(/Click any element to comment/i)).toBeInTheDocument();

    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            type: "codedeck:element-picked",
            nonce: "test-nonce-123",
            element: SAMPLE_ELEMENT,
          },
        }),
      );
    });

    expect(pickButton).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByText("<button#checkout-submit>")).toBeInTheDocument();
    expect(screen.getByText("164×40")).toBeInTheDocument();

    const textarea = screen.getByPlaceholderText(
      "Leave feedback or requested change on this element...",
    );
    fireEvent.change(textarea, {
      target: { value: "Increase horizontal padding and use subtle contrast border." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Pin Comment" }));

    expect(screen.getByText("1 pinned comment")).toBeInTheDocument();
    expect(
      screen.getByText("Increase horizontal padding and use subtle contrast border."),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Send to Agent (1)" }));

    expect(onSendToAgent).toHaveBeenCalledTimes(1);
    const [prompt, autoSend] = onSendToAgent.mock.calls[0];
    expect(autoSend).toBe(true);
    expect(prompt).toContain("http://localhost:5173");
    expect(prompt).toContain("#checkout-submit");
    expect(prompt).toContain("164×40px");
    expect(prompt).toContain("Pay $42.00");
    expect(prompt).toContain("Increase horizontal padding and use subtle contrast border.");
  });

  it("ignores postMessage events with a mismatched nonce", async () => {
    render(<LocalBrowserPane />);

    fireEvent.click(await screen.findByRole("button", { name: ":5173 (vite)" }));
    await screen.findByTitle("Localhost application preview");

    const pickButton = screen.getByRole("button", { name: "Pick Element" });
    fireEvent.click(pickButton);
    expect(pickButton).toHaveAttribute("aria-pressed", "true");

    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            type: "codedeck:element-picked",
            nonce: "wrong-nonce",
            element: SAMPLE_ELEMENT,
          },
        }),
      );
    });

    expect(pickButton).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByText("<button#checkout-submit>")).not.toBeInTheDocument();
  });

  it("posts codedeck:inspect on Review Page click and sends snapshot details to the agent", async () => {
    const onSendToAgent = vi.fn();
    render(<LocalBrowserPane onSendToAgent={onSendToAgent} />);

    fireEvent.click(await screen.findByRole("button", { name: ":5173 (vite)" }));
    const iframe = (await screen.findByTitle("Localhost application preview")) as HTMLIFrameElement;

    const postMessageSpy = vi.spyOn(iframe.contentWindow!, "postMessage");
    const reviewButton = screen.getByRole("button", { name: /Review Page/i });
    fireEvent.click(reviewButton);

    let inspectRequestId = "";
    await waitFor(() => {
      const call = postMessageSpy.mock.calls.find(
        ([payload]) =>
          payload &&
          typeof payload === "object" &&
          (payload as { type?: string }).type === "codedeck:inspect",
      );
      expect(call).toBeDefined();
      const payload = call![0] as { type: string; nonce: string; requestId: string };
      expect(payload.nonce).toBe("test-nonce-123");
      expect(typeof payload.requestId).toBe("string");
      inspectRequestId = payload.requestId;
    });

    const snapshot: BrowserPageSnapshot = {
      url: "http://localhost:5173/checkout",
      pathname: "/checkout",
      title: "Checkout",
      viewport: { width: 390, height: 844 },
      scrollWidth: 640,
      clientWidth: 390,
      hasHorizontalOverflow: true,
      brokenImages: ["/assets/missing-logo.png"],
      consoleErrors: ["Uncaught TypeError: Cannot read properties of null (reading 'total')"],
      consoleWarnings: ["Deprecated prop used in SummaryCard"],
      headings: ["h1: Checkout"],
      interactiveElements: [
        {
          tagName: "button",
          role: "button",
          text: "Pay $42.00",
          selector: "#checkout-submit",
          rect: { x: 24, y: 620, width: 342, height: 44 },
        },
      ],
      textPreview: "Checkout Order total $42.00",
    };

    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            type: "codedeck:inspect-result",
            nonce: "test-nonce-123",
            requestId: inspectRequestId,
            snapshot,
          },
        }),
      );
    });

    await waitFor(() => {
      expect(onSendToAgent).toHaveBeenCalledTimes(1);
    });

    const [prompt, autoSend] = onSendToAgent.mock.calls[0];
    expect(autoSend).toBe(true);
    expect(prompt).toContain("http://localhost:5173");
    expect(prompt).toContain("390×844px");
    expect(prompt).toContain("DETECTED");
    expect(prompt).toContain("640px > clientWidth 390px");
    expect(prompt).toContain("Cannot read properties of null");
    expect(prompt).toContain("/assets/missing-logo.png");
    expect(prompt).toContain("#checkout-submit");
  });

  it("renders a console error badge when codedeck:console errors arrive", async () => {
    const onSendToAgent = vi.fn();
    render(<LocalBrowserPane onSendToAgent={onSendToAgent} />);

    fireEvent.click(await screen.findByRole("button", { name: ":5173 (vite)" }));
    await screen.findByTitle("Localhost application preview");

    expect(screen.queryByRole("button", { name: /console error/i })).not.toBeInTheDocument();

    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            type: "codedeck:console",
            nonce: "test-nonce-123",
            entry: {
              level: "warn",
              message: "Minor warning",
              timestamp: "2026-12-15T11:50:00Z",
            },
          },
        }),
      );
    });

    expect(screen.queryByRole("button", { name: /console error/i })).not.toBeInTheDocument();

    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            type: "codedeck:console",
            nonce: "test-nonce-123",
            entry: {
              level: "error",
              message: "ReferenceError: checkoutTotal is not defined",
              timestamp: "2026-12-15T11:50:01Z",
            },
          },
        }),
      );
    });

    const badge = await screen.findByRole("button", { name: /1 console error/i });
    expect(badge).toBeInTheDocument();

    fireEvent.click(badge);
    expect(onSendToAgent).toHaveBeenCalledTimes(1);
    const [prompt, autoSend] = onSendToAgent.mock.calls[0];
    expect(autoSend).toBe(true);
    expect(prompt).toContain("ReferenceError: checkoutTotal is not defined");
  });

  it("handles reload via executeCommand and reports active URL changes via onActiveUrlChange", async () => {
    const paneRef = createRef<LocalBrowserPaneHandle>();
    const onActiveUrlChange = vi.fn();

    render(<LocalBrowserPane ref={paneRef} onActiveUrlChange={onActiveUrlChange} />);
    expect(onActiveUrlChange).toHaveBeenCalledWith(null);

    fireEvent.click(await screen.findByRole("button", { name: ":5173 (vite)" }));
    const initialIframe = (await screen.findByTitle(
      "Localhost application preview",
    )) as HTMLIFrameElement;

    await waitFor(() => {
      expect(onActiveUrlChange).toHaveBeenLastCalledWith("http://localhost:5173");
    });

    let reloadPromise!: Promise<unknown>;
    act(() => {
      reloadPromise = paneRef.current!.executeCommand({
        requestId: "req-reload-1",
        action: "reload",
        payload: {},
      });
    });

    expect(await screen.findByText("Agent · reloading preview…")).toBeInTheDocument();

    const reloadedIframe = await waitFor(() => {
      const candidate = screen.getByTitle("Localhost application preview") as HTMLIFrameElement;
      expect(candidate).not.toBe(initialIframe);
      return candidate;
    });

    const postMessageSpy = vi.spyOn(reloadedIframe.contentWindow!, "postMessage");
    fireEvent.load(reloadedIframe);

    let inspectRequestId = "";
    await waitFor(() => {
      const call = postMessageSpy.mock.calls.find(
        ([payload]) =>
          payload &&
          typeof payload === "object" &&
          (payload as { type?: string }).type === "codedeck:inspect",
      );
      expect(call).toBeDefined();
      inspectRequestId = (call![0] as { requestId: string }).requestId;
    });

    const freshSnapshot: BrowserPageSnapshot = {
      url: "http://localhost:5173/",
      pathname: "/",
      title: "App Preview",
      viewport: { width: 1280, height: 800 },
      scrollWidth: 1280,
      clientWidth: 1280,
      hasHorizontalOverflow: false,
      brokenImages: [],
      consoleErrors: [],
      consoleWarnings: [],
      headings: ["h1: Home"],
      interactiveElements: [],
      textPreview: "Home",
    };

    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            type: "codedeck:inspect-result",
            nonce: "test-nonce-123",
            requestId: inspectRequestId,
            snapshot: freshSnapshot,
          },
        }),
      );
    });

    let result!: {
      url: string;
      reloaded: boolean;
      snapshot: BrowserPageSnapshot;
    };
    await act(async () => {
      result = (await reloadPromise) as {
        url: string;
        reloaded: boolean;
        snapshot: BrowserPageSnapshot;
      };
    });

    expect(result.url).toBe("http://localhost:5173");
    expect(result.reloaded).toBe(true);
    expect(result.snapshot).toEqual(freshSnapshot);
    await waitFor(() => {
      expect(screen.queryByText("Agent · reloading preview…")).not.toBeInTheDocument();
    });
  });
});
