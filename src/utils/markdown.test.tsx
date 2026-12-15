import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../api";
import { MarkdownView } from "./markdown";

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    openExternalUrl: vi.fn(),
  };
});

const mockedOpenExternalUrl = vi.mocked(api.openExternalUrl);

describe("MarkdownView", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("renders Dependabot mixed Markdown and collapsed <details> HTML cleanly", () => {
    const dependabotBody = [
      "Bumps [actions/setup-node](https://github.com/actions/setup-node) from 5.0.0 to 7.2.0.",
      "<details>",
      "<summary>Release notes</summary>",
      '<p><em>Sourced from <a href="https://github.com/actions/setup-node/releases">actions/setup-node\'s releases</a>.</em></p>',
      "<blockquote>",
      "<h2>v7.2.0</h2>",
      "<ul>",
      '<li>Support Node 24 by <a href="https://github.com/alice"><code>@alice</code></a></li>',
      "</ul>",
      "</blockquote>",
      "</details>",
      "<details>",
      "<summary>Commits</summary>",
      "<ul>",
      '<li><a href="https://github.com/actions/setup-node/commit/abc1234"><code>abc1234</code></a> Bump version</li>',
      "</ul>",
      "</details>",
    ].join("\n");

    const { container } = render(<MarkdownView content={dependabotBody} />);

    expect(container.querySelector(".markdown-body")).toBeInTheDocument();

    const detailsEls = container.querySelectorAll("details");
    expect(detailsEls).toHaveLength(2);
    expect(detailsEls[0]).not.toHaveAttribute("open");
    expect(detailsEls[1]).not.toHaveAttribute("open");

    const summaries = Array.from(container.querySelectorAll("summary")).map((el) => el.textContent);
    expect(summaries).toEqual(["Release notes", "Commits"]);

    expect(container.querySelector("blockquote h2")).toHaveTextContent("v7.2.0");
    expect(container.querySelectorAll("ul li")).toHaveLength(2);

    const releasesLink = screen.getByRole("link", {
      name: "actions/setup-node's releases",
    });
    expect(releasesLink).toHaveAttribute("href", "https://github.com/actions/setup-node/releases");

    const clickEvent = new MouseEvent("click", { bubbles: true, cancelable: true });
    releasesLink.dispatchEvent(clickEvent);
    expect(clickEvent.defaultPrevented).toBe(true);
    expect(mockedOpenExternalUrl).toHaveBeenCalledWith(
      "https://github.com/actions/setup-node/releases",
    );

    const markdownLink = screen.getByRole("link", { name: "actions/setup-node" });
    fireEvent.click(markdownLink);
    expect(mockedOpenExternalUrl).toHaveBeenCalledWith("https://github.com/actions/setup-node");

    const text = container.textContent ?? "";
    expect(text).not.toContain("<details>");
    expect(text).not.toContain("<summary>");
    expect(text).not.toContain("<a ");
    expect(text).not.toContain("<li>");
    expect(text).not.toContain("<blockquote>");
  });

  it("renders Markdown blocks inside <details> bodies", () => {
    const content = [
      "<details>",
      "<summary>Migration steps</summary>",
      "",
      "### Breaking changes",
      "- Update `config.json`",
      "- Run **pnpm test**",
      "",
      "```ts",
      "const ok = true;",
      "```",
      "",
      "</details>",
    ].join("\n");

    const { container } = render(<MarkdownView content={content} />);
    const details = container.querySelector("details");
    expect(details).toBeInTheDocument();
    expect(details?.querySelector("summary")).toHaveTextContent("Migration steps");
    expect(details?.querySelector("h3")).toHaveTextContent("Breaking changes");
    expect(details?.querySelectorAll("ul li")).toHaveLength(2);
    expect(details?.querySelector("pre code")).toHaveTextContent("const ok = true;");
  });

  it("strips HTML comments outside code while preserving literal comments inside code", () => {
    const content = [
      "<!-- Single line comment -->",
      "Visible intro",
      "<!--",
      "  Multi-line PR template comment",
      "-->",
      "Keep inline `<!-- literal -->` code.",
      "",
      "```html",
      "<!-- preserved in fenced code -->",
      "```",
    ].join("\n");

    const { container } = render(<MarkdownView content={content} />);
    const text = container.textContent ?? "";

    expect(text).toContain("Visible intro");
    expect(text).toContain("<!-- literal -->");
    expect(text).toContain("<!-- preserved in fenced code -->");
    expect(text).not.toContain("Single line comment");
    expect(text).not.toContain("Multi-line PR template comment");
  });

  it("neutralizes XSS payloads and unsafe URLs completely", () => {
    const xss = [
      "<script>alert(1)</script>",
      "Before <script>alert(2)</script> after",
      "<img src=x onerror=alert(1)>",
      '<a href="javascript:alert(1)">bad-js</a>',
      '<a href="&#106;&#97;vascript:alert(1)">bad-encoded</a>',
      '<a href="data:text/html,<script>alert(1)</script>">bad-data</a>',
      "[bad-md](javascript:alert(1))",
      '<iframe src="https://evil.example"></iframe>',
      "<style>body { display: none; }</style>",
      '<div onclick="alert(1)" style="color:red">clean-inner</div>',
    ].join("\n\n");

    const { container } = render(<MarkdownView content={xss} />);

    expect(container.querySelector("script")).not.toBeInTheDocument();
    expect(container.querySelector("img")).not.toBeInTheDocument();
    expect(container.querySelector("iframe")).not.toBeInTheDocument();
    expect(container.querySelector("style")).not.toBeInTheDocument();
    expect(container.querySelectorAll("a")).toHaveLength(0);

    expect(container.innerHTML).not.toContain("javascript:");
    expect(container.innerHTML).not.toContain("onerror");
    expect(container.innerHTML).not.toContain("onclick");
    expect(container.textContent).not.toContain("alert(1)");
    expect(container.textContent).not.toContain("alert(2)");
    expect(container.textContent).toContain("bad-js");
    expect(container.textContent).toContain("bad-encoded");
    expect(container.textContent).toContain("bad-data");
    expect(container.textContent).toContain("bad-md");
    expect(container.textContent).toContain("clean-inner");
  });

  it("decodes HTML entities safely without executing escaped tags", () => {
    const content =
      "<p>5 &lt; 10 &amp;&amp; &quot;ok&quot; &#39;yes&#39; &lt;script&gt;nope&lt;/script&gt;</p>";
    const { container } = render(<MarkdownView content={content} />);

    expect(container.querySelector("script")).not.toBeInTheDocument();
    expect(container.textContent).toContain("5 < 10 && \"ok\" 'yes' <script>nope</script>");
  });

  it("renders standard Markdown headings, lists, blockquotes, tables, code blocks, and generics", () => {
    const content = [
      "# Main Title",
      "## Section",
      "",
      "Returns `Promise<string>` or Promise<string> cleanly.",
      "",
      "> Quoted **text** with [docs](https://example.com/docs)",
      "",
      "- First bullet",
      "- Second bullet",
      "",
      "1. Step one",
      "2. Step two",
      "",
      "| Package | Version |",
      "| --- | --- |",
      "| react | 19.1.0 |",
      "",
      "```tsx",
      "export const demo = '<script>safe</script>';",
      "```",
    ].join("\n");

    const { container } = render(<MarkdownView content={content} />);

    expect(screen.getByRole("heading", { level: 1, name: "Main Title" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 2, name: "Section" })).toBeInTheDocument();
    expect(container.textContent).toContain("Promise<string>");
    expect(container.querySelector("blockquote strong")).toHaveTextContent("text");
    expect(screen.getByRole("link", { name: "docs" })).toHaveAttribute(
      "href",
      "https://example.com/docs",
    );
    expect(container.querySelectorAll("ul li")).toHaveLength(2);
    expect(container.querySelectorAll("ol li")).toHaveLength(2);
    expect(container.querySelectorAll("table th")).toHaveLength(2);
    expect(container.querySelectorAll("table td")).toHaveLength(2);
    expect(container.querySelector("pre code")).toHaveTextContent(
      "export const demo = '<script>safe</script>';",
    );
  });
});
