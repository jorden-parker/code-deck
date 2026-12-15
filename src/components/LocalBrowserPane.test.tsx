import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { LocalBrowserPane } from "./LocalBrowserPane";
import * as api from "../api";

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    discoverLocalPorts: vi.fn(),
    validatePreviewUrl: vi.fn(),
    openExternalUrl: vi.fn(),
  };
});

const mockedDiscoverLocalPorts = vi.mocked(api.discoverLocalPorts);
const mockedValidatePreviewUrl = vi.mocked(api.validatePreviewUrl);

describe("LocalBrowserPane", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedDiscoverLocalPorts.mockResolvedValue([
      { port: 3000, process: "node", pid: "101", url: "http://localhost:3000" },
      { port: 5173, process: "vite", pid: "202", url: "http://localhost:5173" },
    ]);
    mockedValidatePreviewUrl.mockImplementation(async (rawUrl: string) => rawUrl.trim());
  });

  it("renders discovered local port chips and clicking one loads the sandboxed iframe", async () => {
    render(<LocalBrowserPane />);

    const viteChip = await screen.findByRole("button", { name: ":5173 (vite)" });
    expect(screen.getByRole("button", { name: ":3000 (node)" })).toBeInTheDocument();
    expect(screen.queryByTitle("Localhost application preview")).not.toBeInTheDocument();

    fireEvent.click(viteChip);

    await waitFor(() => {
      expect(mockedValidatePreviewUrl).toHaveBeenCalledWith("http://localhost:5173");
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
});
