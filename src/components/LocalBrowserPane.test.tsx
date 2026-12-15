import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { LocalBrowserPane } from "./LocalBrowserPane";
import * as api from "../api";
import type { PickedElement } from "../types";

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
});
