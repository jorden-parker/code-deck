import { Fragment, type ReactNode } from "react";
import { openExternalUrl } from "../api";

interface FencedCodeBlock {
  lang: string;
  code: string;
}

interface InlineContext {
  codeSpans: string[];
  mdLinks: Array<{ isImage: boolean; label: string; url: string }>;
  allowLinks: boolean;
}

const FENCED_PLACEHOLDER_PREFIX = "\uE000FENCED_";
const CODE_PLACEHOLDER_PREFIX = "\uE000CODE_";
const MDLINK_PLACEHOLDER_PREFIX = "\uE000MDLINK_";
const PLACEHOLDER_SUFFIX = "\uE000";

const FENCED_LINE_RE = /^\s*\uE000FENCED_(\d+)\uE000\s*$/;

const BLOCK_HTML_START_RE =
  /^\s*<(details|blockquote|table|ul|ol|pre|div|p|h[1-6]|hr|br|script|style|iframe|object|embed|form|noscript|template|svg|math)(?=[\s>/])/i;

const KNOWN_HTML_TAG_RE =
  /<\/?(?:details|summary|p|br|hr|h[1-6]|blockquote|ul|ol|li|pre|code|strong|b|em|i|del|s|a|table|thead|tbody|tfoot|tr|th|td|div|span|img|kbd|sub|sup|ins|script|style|iframe|object|embed|form|input|textarea|select|button|svg|math|noscript|template|video|audio|source|track|link|meta|base|head|title|body|marquee|picture|figure|figcaption|mark|small|dl|dt|dd|section|article|header|footer|main|aside|center|font|applet|frame|frameset|portal|slot)\b/i;

const EVENT_HANDLER_TAG_RE = /<[a-z][^>]*\son[a-z]+\s*=/i;
const HTML_ENTITY_RE = /&(?:#\d+|#x[\da-fA-F]+|[a-zA-Z][a-zA-Z0-9]+);/;

const DROPPED_TAGS = new Set([
  "script",
  "style",
  "iframe",
  "object",
  "embed",
  "form",
  "input",
  "textarea",
  "select",
  "button",
  "noscript",
  "template",
  "svg",
  "math",
  "meta",
  "link",
  "base",
  "head",
  "title",
  "video",
  "audio",
  "source",
  "track",
  "applet",
  "frame",
  "frameset",
  "portal",
  "slot",
]);

const SKIP_WHITESPACE_CONTAINERS = new Set([
  "details",
  "blockquote",
  "ul",
  "ol",
  "table",
  "thead",
  "tbody",
  "tfoot",
  "tr",
]);

const BLOCK_CONTAINERS = new Set(["details", "blockquote", "div", "section", "article"]);

const SIMPLE_INLINE_RE = /(\*\*[^*]+\*\*|~~[^~]+~~|\*[^*]+\*)/;

function getSafeHttpUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return trimmed;
    }
    return null;
  } catch {
    return null;
  }
}

function parseHtmlDocument(html: string): Document {
  return new DOMParser().parseFromString(html, "text/html");
}

function extractFencedCodeBlocks(text: string): {
  text: string;
  fencedBlocks: FencedCodeBlock[];
} {
  const lines = text.split("\n");
  const out: string[] = [];
  const fencedBlocks: FencedCodeBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const openMatch = /^\s*```(.*)$/.exec(lines[i]);
    if (openMatch) {
      const lang = openMatch[1].trim();
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) {
        i += 1;
      }
      const idx = fencedBlocks.length;
      fencedBlocks.push({ lang, code: codeLines.join("\n") });
      out.push(`${FENCED_PLACEHOLDER_PREFIX}${idx}${PLACEHOLDER_SUFFIX}`);
      continue;
    }

    out.push(lines[i]);
    i += 1;
  }

  return { text: out.join("\n"), fencedBlocks };
}

function extractInlineCodeSpans(text: string): { text: string; codeSpans: string[] } {
  const codeSpans: string[] = [];
  let result = "";
  let i = 0;

  while (i < text.length) {
    if (text[i] === "`") {
      let tickLen = 1;
      while (i + tickLen < text.length && text[i + tickLen] === "`") {
        tickLen += 1;
      }
      const closingFence = "`".repeat(tickLen);
      const closeIdx = text.indexOf(closingFence, i + tickLen);
      if (closeIdx !== -1) {
        const rawCode = text.slice(i + tickLen, closeIdx);
        if (!rawCode.includes("\n")) {
          const code =
            rawCode.length >= 2 &&
            rawCode.startsWith(" ") &&
            rawCode.endsWith(" ") &&
            rawCode.trim().length > 0
              ? rawCode.slice(1, -1)
              : rawCode;
          const idx = codeSpans.length;
          codeSpans.push(code);
          result += `${CODE_PLACEHOLDER_PREFIX}${idx}${PLACEHOLDER_SUFFIX}`;
          i = closeIdx + tickLen;
          continue;
        }
      }
    }
    result += text[i];
    i += 1;
  }

  return { text: result, codeSpans };
}

function restoreInlineCodeSpans(text: string, codeSpans: string[]): string {
  return text.replace(/\uE000CODE_(\d+)\uE000/g, (_match, rawIdx: string) => {
    const code = codeSpans[Number(rawIdx)] ?? "";
    const fence = code.includes("`") ? "``" : "`";
    return fence === "``" ? `\`\` ${code} \`\`` : `\`${code}\``;
  });
}

function stripHtmlCommentsOutsideCode(text: string): string {
  const { text: protectedText, codeSpans } = extractInlineCodeSpans(text);
  const stripped = protectedText.replace(/<!--[\s\S]*?-->/g, "");
  return restoreInlineCodeSpans(stripped, codeSpans);
}

function findMarkdownLinkEnd(
  text: string,
  startBracketIdx: number,
): {
  labelEnd: number;
  urlStart: number;
  urlEnd: number;
} | null {
  let depth = 0;
  let i = startBracketIdx;
  while (i < text.length) {
    if (text[i] === "\\") {
      i += 2;
      continue;
    }
    if (text[i] === "[") {
      depth += 1;
    } else if (text[i] === "]") {
      depth -= 1;
      if (depth === 0) {
        break;
      }
    }
    i += 1;
  }

  if (depth !== 0 || text[i + 1] !== "(") {
    return null;
  }

  const labelEnd = i;
  const urlStart = i + 2;
  let parenDepth = 1;
  let j = urlStart;
  while (j < text.length) {
    if (text[j] === "\\") {
      j += 2;
      continue;
    }
    if (text[j] === "(") {
      parenDepth += 1;
    } else if (text[j] === ")") {
      parenDepth -= 1;
      if (parenDepth === 0) {
        return { labelEnd, urlStart, urlEnd: j };
      }
    } else if (text[j] === "\n") {
      return null;
    }
    j += 1;
  }

  return null;
}

function protectMarkdownLinks(text: string): {
  text: string;
  mdLinks: Array<{ isImage: boolean; label: string; url: string }>;
} {
  const mdLinks: Array<{ isImage: boolean; label: string; url: string }> = [];
  let result = "";
  let i = 0;

  while (i < text.length) {
    const isImage = text[i] === "!" && text[i + 1] === "[";
    const bracketIdx = isImage ? i + 1 : text[i] === "[" ? i : -1;

    if (bracketIdx !== -1) {
      const span = findMarkdownLinkEnd(text, bracketIdx);
      if (span) {
        const label = text.slice(bracketIdx + 1, span.labelEnd);
        const url = text.slice(span.urlStart, span.urlEnd);
        if (!label.includes("<") && !url.includes("<") && !url.includes(">")) {
          const idx = mdLinks.length;
          mdLinks.push({ isImage, label, url });
          result += `${MDLINK_PLACEHOLDER_PREFIX}${idx}${PLACEHOLDER_SUFFIX}`;
          i = span.urlEnd + 1;
          continue;
        }
      }
    }

    result += text[i];
    i += 1;
  }

  return { text: result, mdLinks };
}

function renderLinkElement(href: string, children: ReactNode, key: string): ReactNode {
  const safeHref = getSafeHttpUrl(href);
  if (!safeHref) {
    return <Fragment key={key}>{children}</Fragment>;
  }
  return (
    <a
      key={key}
      href={safeHref}
      className="md-link"
      rel="noopener noreferrer"
      onClick={(event) => {
        event.preventDefault();
        void openExternalUrl(safeHref);
      }}
    >
      {children}
    </a>
  );
}

function renderImageElement(src: string, alt: string, key: string): ReactNode {
  const safeSrc = getSafeHttpUrl(src);
  if (!safeSrc) {
    return null;
  }
  return <img key={key} src={safeSrc} alt={alt} loading="lazy" />;
}

function renderProtectedInline(text: string, keyPrefix: string, ctx: InlineContext): ReactNode[] {
  const parts: ReactNode[] = [];
  let cursor = 0;
  let tokenIdx = 0;

  while (cursor < text.length) {
    // Find earliest placeholder or simple inline token or markdown link
    const codePos = text.indexOf(CODE_PLACEHOLDER_PREFIX, cursor);
    const mdLinkPos = text.indexOf(MDLINK_PLACEHOLDER_PREFIX, cursor);
    const simpleMatch = SIMPLE_INLINE_RE.exec(text.slice(cursor));
    const simplePos = simpleMatch ? cursor + simpleMatch.index : -1;

    let bracketPos = -1;
    let isImgBracket = false;
    let bracketSpan: ReturnType<typeof findMarkdownLinkEnd> = null;
    for (let scan = cursor; scan < text.length; scan += 1) {
      if (text[scan] === "!" && text[scan + 1] === "[") {
        const span = findMarkdownLinkEnd(text, scan + 1);
        if (span) {
          bracketPos = scan;
          isImgBracket = true;
          bracketSpan = span;
          break;
        }
      } else if (text[scan] === "[") {
        const span = findMarkdownLinkEnd(text, scan);
        if (span) {
          bracketPos = scan;
          isImgBracket = false;
          bracketSpan = span;
          break;
        }
      }
    }

    const candidates = [codePos, mdLinkPos, simplePos, bracketPos].filter((p) => p !== -1);
    if (candidates.length === 0) {
      parts.push(text.slice(cursor));
      break;
    }

    const nextPos = Math.min(...candidates);
    if (nextPos > cursor) {
      parts.push(text.slice(cursor, nextPos));
    }

    const key = `${keyPrefix}-${tokenIdx++}`;

    if (nextPos === codePos) {
      const endPos = text.indexOf(PLACEHOLDER_SUFFIX, codePos + CODE_PLACEHOLDER_PREFIX.length);
      if (endPos !== -1) {
        const idx = Number(text.slice(codePos + CODE_PLACEHOLDER_PREFIX.length, endPos));
        const code = ctx.codeSpans[idx] ?? "";
        parts.push(
          <code key={key} className="md-inline-code">
            {code}
          </code>,
        );
        cursor = endPos + 1;
        continue;
      }
    }

    if (nextPos === mdLinkPos) {
      const endPos = text.indexOf(PLACEHOLDER_SUFFIX, mdLinkPos + MDLINK_PLACEHOLDER_PREFIX.length);
      if (endPos !== -1) {
        const idx = Number(text.slice(mdLinkPos + MDLINK_PLACEHOLDER_PREFIX.length, endPos));
        const item = ctx.mdLinks[idx];
        if (item) {
          if (item.isImage) {
            const img = renderImageElement(item.url, item.label, key);
            if (img) {
              parts.push(img);
            } else {
              parts.push(item.label);
            }
          } else if (ctx.allowLinks) {
            const innerChildren = renderProtectedInline(item.label, `${key}-l`, {
              ...ctx,
              allowLinks: false,
            });
            parts.push(renderLinkElement(item.url, innerChildren, key));
          } else {
            parts.push(
              ...renderProtectedInline(item.label, `${key}-l`, {
                ...ctx,
                allowLinks: false,
              }),
            );
          }
        }
        cursor = endPos + 1;
        continue;
      }
    }

    if (nextPos === bracketPos && bracketSpan) {
      const bracketStart = isImgBracket ? bracketPos + 1 : bracketPos;
      const label = text.slice(bracketStart + 1, bracketSpan.labelEnd);
      const url = text.slice(bracketSpan.urlStart, bracketSpan.urlEnd);
      if (isImgBracket) {
        const img = renderImageElement(url, label, key);
        parts.push(img ?? label);
      } else if (ctx.allowLinks) {
        const innerChildren = renderProtectedInline(label, `${key}-l`, {
          ...ctx,
          allowLinks: false,
        });
        parts.push(renderLinkElement(url, innerChildren, key));
      } else {
        parts.push(
          ...renderProtectedInline(label, `${key}-l`, {
            ...ctx,
            allowLinks: false,
          }),
        );
      }
      cursor = bracketSpan.urlEnd + 1;
      continue;
    }

    if (nextPos === simplePos && simpleMatch) {
      const token = simpleMatch[0];
      if (token.startsWith("**") && token.endsWith("**")) {
        parts.push(
          <strong key={key}>{renderProtectedInline(token.slice(2, -2), `${key}-b`, ctx)}</strong>,
        );
      } else if (token.startsWith("~~") && token.endsWith("~~")) {
        parts.push(
          <del key={key}>{renderProtectedInline(token.slice(2, -2), `${key}-s`, ctx)}</del>,
        );
      } else if (token.startsWith("*") && token.endsWith("*")) {
        parts.push(<em key={key}>{renderProtectedInline(token.slice(1, -1), `${key}-i`, ctx)}</em>);
      } else {
        parts.push(token);
      }
      cursor = simplePos + token.length;
      continue;
    }

    // Fallback advance
    parts.push(text[nextPos]);
    cursor = nextPos + 1;
  }

  return parts;
}

function renderInline(rawText: string, keyPrefix: string, allowLinks = true): ReactNode[] {
  const { text: withoutCode, codeSpans } = extractInlineCodeSpans(rawText);
  const hasHtml = KNOWN_HTML_TAG_RE.test(withoutCode) || EVENT_HANDLER_TAG_RE.test(withoutCode);
  const hasEntity = HTML_ENTITY_RE.test(withoutCode);

  if (!hasHtml && !hasEntity) {
    return renderProtectedInline(withoutCode, keyPrefix, {
      codeSpans,
      mdLinks: [],
      allowLinks,
    });
  }

  const { text: protectedText, mdLinks } = protectMarkdownLinks(withoutCode);
  const htmlInput = hasHtml
    ? protectedText
    : protectedText.replace(/</g, "&lt;").replace(/>/g, "&gt;");

  const doc = parseHtmlDocument(htmlInput);
  return domNodesToReact(doc.body.childNodes, keyPrefix, {
    codeSpans,
    mdLinks,
    fencedBlocks: [],
    allowLinks,
    inCode: false,
    skipWhitespaceOnly: false,
    inBlockContainer: false,
  });
}

interface DomWalkContext {
  codeSpans: string[];
  mdLinks: Array<{ isImage: boolean; label: string; url: string }>;
  fencedBlocks: FencedCodeBlock[];
  allowLinks: boolean;
  inCode: boolean;
  skipWhitespaceOnly: boolean;
  inBlockContainer: boolean;
}

function isBlockMarkdownText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) {
    return false;
  }
  if (FENCED_LINE_RE.test(trimmed)) {
    return true;
  }
  if (trimmed.includes("\n\n")) {
    return true;
  }
  return /^(?:#{1,6}\s+|[-*+]\s+|\d+\.\s+|>\s?|---+$|\uE000FENCED_\d+\uE000)/m.test(trimmed);
}

function domNodesToReact(
  nodeList: NodeListOf<ChildNode> | ChildNode[],
  keyPrefix: string,
  ctx: DomWalkContext,
): ReactNode[] {
  const out: ReactNode[] = [];
  const nodes = Array.from(nodeList);

  for (let idx = 0; idx < nodes.length; idx += 1) {
    const node = nodes[idx];
    const key = `${keyPrefix}-${idx}`;

    if (node.nodeType === 8 /* Node.COMMENT_NODE */) {
      continue;
    }

    if (node.nodeType === 3 /* Node.TEXT_NODE */) {
      const text = node.textContent ?? "";
      if (ctx.inCode) {
        out.push(text);
        continue;
      }
      if (ctx.skipWhitespaceOnly && !text.trim()) {
        continue;
      }
      if (ctx.inBlockContainer && isBlockMarkdownText(text)) {
        out.push(...renderMarkdownBlocksInner(text, key, ctx.fencedBlocks));
        continue;
      }
      if (ctx.codeSpans.length === 0 && text.includes("`")) {
        const { text: withoutCode, codeSpans } = extractInlineCodeSpans(text);
        out.push(
          ...renderProtectedInline(withoutCode, key, {
            codeSpans,
            mdLinks: ctx.mdLinks,
            allowLinks: ctx.allowLinks,
          }),
        );
        continue;
      }
      out.push(
        ...renderProtectedInline(text, key, {
          codeSpans: ctx.codeSpans,
          mdLinks: ctx.mdLinks,
          allowLinks: ctx.allowLinks,
        }),
      );
      continue;
    }

    if (node.nodeType !== 1 /* Node.ELEMENT_NODE */) {
      continue;
    }

    const el = node as Element;
    const tag = el.tagName.toLowerCase();

    if (DROPPED_TAGS.has(tag)) {
      continue;
    }

    if (tag === "pre") {
      const codeText = collectSafePreText(el);
      out.push(
        <div key={key} className="md-code-block">
          <pre>
            <code>{codeText}</code>
          </pre>
        </div>,
      );
      continue;
    }

    if (tag === "code") {
      const codeText = collectSafePreText(el);
      out.push(
        <code key={key} className="md-inline-code">
          {codeText}
        </code>,
      );
      continue;
    }

    if (tag === "br") {
      out.push(<br key={key} />);
      continue;
    }

    if (tag === "hr") {
      out.push(<hr key={key} className="md-hr" />);
      continue;
    }

    if (tag === "img") {
      const img = renderImageElement(
        el.getAttribute("src") ?? "",
        el.getAttribute("alt") ?? "",
        key,
      );
      if (img) {
        out.push(img);
      }
      continue;
    }

    if (tag === "details") {
      const childNodes = Array.from(el.childNodes);
      const summaryIndex = childNodes.findIndex(
        (child) => child.nodeType === 1 && (child as Element).tagName.toLowerCase() === "summary",
      );
      let summaryEl: ReactNode = <summary className="md-summary">Details</summary>;
      const bodyChildNodes: ChildNode[] = [];

      childNodes.forEach((child, childIdx) => {
        if (childIdx === summaryIndex) {
          summaryEl = (
            <summary className="md-summary">
              {domNodesToReact(child.childNodes, `${key}-sum`, {
                ...ctx,
                skipWhitespaceOnly: false,
                inBlockContainer: false,
              })}
            </summary>
          );
        } else {
          bodyChildNodes.push(child);
        }
      });

      const bodyNodes = domNodesToReact(bodyChildNodes, `${key}-body`, {
        ...ctx,
        skipWhitespaceOnly: true,
        inBlockContainer: true,
      });

      out.push(
        <details key={key} className="md-details" open={el.hasAttribute("open") ? true : undefined}>
          {summaryEl}
          {bodyNodes.length > 0 && <div className="md-details-content">{bodyNodes}</div>}
        </details>,
      );
      continue;
    }

    const childCtx: DomWalkContext = {
      ...ctx,
      allowLinks: tag === "a" ? false : ctx.allowLinks,
      skipWhitespaceOnly: SKIP_WHITESPACE_CONTAINERS.has(tag),
      inBlockContainer: BLOCK_CONTAINERS.has(tag),
    };
    const children = domNodesToReact(el.childNodes, key, childCtx);

    switch (tag) {
      case "summary":
        out.push(
          <summary key={key} className="md-summary">
            {children}
          </summary>,
        );
        break;
      case "h1":
        out.push(
          <h1 key={key} className="md-h1">
            {children}
          </h1>,
        );
        break;
      case "h2":
        out.push(
          <h2 key={key} className="md-h2">
            {children}
          </h2>,
        );
        break;
      case "h3":
        out.push(
          <h3 key={key} className="md-h3">
            {children}
          </h3>,
        );
        break;
      case "h4":
        out.push(
          <h4 key={key} className="md-h4">
            {children}
          </h4>,
        );
        break;
      case "h5":
        out.push(
          <h5 key={key} className="md-h4">
            {children}
          </h5>,
        );
        break;
      case "h6":
        out.push(
          <h6 key={key} className="md-h4">
            {children}
          </h6>,
        );
        break;
      case "p":
        out.push(
          <p key={key} className="md-p">
            {children}
          </p>,
        );
        break;
      case "blockquote":
        out.push(
          <blockquote key={key} className="md-quote">
            {children}
          </blockquote>,
        );
        break;
      case "ul":
        out.push(
          <ul key={key} className="md-list">
            {children}
          </ul>,
        );
        break;
      case "ol":
        out.push(
          <ol key={key} className="md-list">
            {children}
          </ol>,
        );
        break;
      case "li":
        out.push(<li key={key}>{children}</li>);
        break;
      case "table":
        out.push(
          <div key={key} className="md-table-wrap">
            <table>{children}</table>
          </div>,
        );
        break;
      case "thead":
        out.push(<thead key={key}>{children}</thead>);
        break;
      case "tbody":
        out.push(<tbody key={key}>{children}</tbody>);
        break;
      case "tfoot":
        out.push(<tfoot key={key}>{children}</tfoot>);
        break;
      case "tr":
        out.push(<tr key={key}>{children}</tr>);
        break;
      case "th":
        out.push(<th key={key}>{children}</th>);
        break;
      case "td":
        out.push(<td key={key}>{children}</td>);
        break;
      case "strong":
      case "b":
        out.push(<strong key={key}>{children}</strong>);
        break;
      case "em":
      case "i":
        out.push(<em key={key}>{children}</em>);
        break;
      case "del":
      case "s":
        out.push(<del key={key}>{children}</del>);
        break;
      case "kbd":
        out.push(<kbd key={key}>{children}</kbd>);
        break;
      case "sub":
        out.push(<sub key={key}>{children}</sub>);
        break;
      case "sup":
        out.push(<sup key={key}>{children}</sup>);
        break;
      case "a":
        out.push(renderLinkElement(el.getAttribute("href") ?? "", children, key));
        break;
      default:
        out.push(<Fragment key={key}>{children}</Fragment>);
        break;
    }
  }

  return out;
}

function collectSafePreText(el: Element): string {
  let result = "";
  for (const child of Array.from(el.childNodes)) {
    if (child.nodeType === 3) {
      result += child.textContent ?? "";
    } else if (child.nodeType === 1) {
      const childEl = child as Element;
      if (!DROPPED_TAGS.has(childEl.tagName.toLowerCase())) {
        result += collectSafePreText(childEl);
      }
    }
  }
  return result;
}

function findClosingHtmlTag(
  lines: string[],
  startLine: number,
  tagName: string,
): { endLine: number; endCol: number } | null {
  const tagRegex = new RegExp(`<(\\/)?${tagName}(?=[\\s>/])[^>]*>`, "gi");
  let depth = 0;

  for (let lineIdx = startLine; lineIdx < lines.length; lineIdx += 1) {
    const line = lines[lineIdx];
    tagRegex.lastIndex = 0;
    let match = tagRegex.exec(line);
    while (match !== null) {
      const isClosing = Boolean(match[1]);
      const isSelfClosing = !isClosing && match[0].trimEnd().endsWith("/>");
      if (isClosing) {
        depth -= 1;
        if (depth <= 0) {
          return { endLine: lineIdx, endCol: match.index + match[0].length };
        }
      } else if (!isSelfClosing) {
        depth += 1;
      }
      match = tagRegex.exec(line);
    }
  }

  return null;
}

function renderDetailsBlock(
  rawHtml: string,
  keyPrefix: string,
  fencedBlocks: FencedCodeBlock[],
): ReactNode {
  const openMatch = /^\s*<details\b([^>]*)>/i.exec(rawHtml);
  const attrs = openMatch?.[1] ?? "";
  const openDoc = parseHtmlDocument(`<details${attrs}></details>`);
  const isOpen = openDoc.body.firstElementChild?.hasAttribute("open") ?? false;

  let inner = rawHtml.slice(openMatch ? openMatch[0].length : 0);
  inner = inner.replace(/<\/details>\s*$/i, "");

  // Find the first <summary>...</summary> belonging to this <details> (before any nested <details>)
  const summaryMatch = /<summary\b[^>]*>([\s\S]*?)<\/summary>/i.exec(inner);
  const nestedDetailsIdx = inner.search(/<details(?=[\s>/])/i);
  const summaryBelongsToCurrent =
    summaryMatch !== null && (nestedDetailsIdx === -1 || summaryMatch.index < nestedDetailsIdx);

  let summaryNode: ReactNode = <summary className="md-summary">Details</summary>;
  let bodySource = inner;

  if (summaryBelongsToCurrent && summaryMatch) {
    const summaryHtml = summaryMatch[0];
    const summaryDoc = parseHtmlDocument(summaryHtml);
    const parsedSummaryEl = summaryDoc.body.firstElementChild;
    const summaryChildren = parsedSummaryEl
      ? domNodesToReact(parsedSummaryEl.childNodes, `${keyPrefix}-sum`, {
          codeSpans: [],
          mdLinks: [],
          fencedBlocks,
          allowLinks: true,
          inCode: false,
          skipWhitespaceOnly: false,
          inBlockContainer: false,
        })
      : [];
    summaryNode = <summary className="md-summary">{summaryChildren}</summary>;
    bodySource =
      inner.slice(0, summaryMatch.index) + inner.slice(summaryMatch.index + summaryMatch[0].length);
  }

  const bodyNodes = renderMarkdownBlocksInner(bodySource, `${keyPrefix}-b`, fencedBlocks);

  return (
    <details key={keyPrefix} className="md-details" open={isOpen ? true : undefined}>
      {summaryNode}
      {bodyNodes.length > 0 && <div className="md-details-content">{bodyNodes}</div>}
    </details>
  );
}

function parseTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((cell) => cell.trim());
}

const TABLE_SEPARATOR_RE = /^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*(?::?-{3,}:?\s*\|?)?\s*$/;

function isBlockStopLine(line: string): boolean {
  return (
    line.trim() === "" ||
    FENCED_LINE_RE.test(line) ||
    /^---+$/.test(line.trim()) ||
    /^#{1,6}\s+/.test(line) ||
    /^\s*[-*+]\s+/.test(line) ||
    /^\s*\d+\.\s+/.test(line) ||
    /^>\s?/.test(line) ||
    BLOCK_HTML_START_RE.test(line)
  );
}

function renderMarkdownBlocksInner(
  text: string,
  keyPrefix: string,
  fencedBlocks: FencedCodeBlock[],
): ReactNode[] {
  const lines = text.split("\n");
  const blocks: ReactNode[] = [];
  let i = 0;
  let blockKey = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (!line.trim()) {
      i += 1;
      continue;
    }

    const fencedMatch = FENCED_LINE_RE.exec(line);
    if (fencedMatch) {
      const fenced = fencedBlocks[Number(fencedMatch[1])];
      if (fenced) {
        blocks.push(
          <div key={`${keyPrefix}-code-${blockKey++}`} className="md-code-block">
            {fenced.lang && <span className="md-code-lang">{fenced.lang}</span>}
            <pre>
              <code>{fenced.code}</code>
            </pre>
          </div>,
        );
      }
      i += 1;
      continue;
    }

    if (/^\s*<hr\b[^>]*\/?>\s*$/i.test(line)) {
      blocks.push(<hr key={`${keyPrefix}-hr-${blockKey++}`} className="md-hr" />);
      i += 1;
      continue;
    }

    if (/^\s*<br\b[^>]*\/?>\s*$/i.test(line)) {
      blocks.push(<br key={`${keyPrefix}-br-${blockKey++}`} />);
      i += 1;
      continue;
    }

    const htmlStartMatch = BLOCK_HTML_START_RE.exec(line);
    if (htmlStartMatch) {
      const tagName = htmlStartMatch[1].toLowerCase();
      if (tagName === "hr" || tagName === "br") {
        // Void tag with trailing inline content on the same line
        const gtIdx = line.indexOf(">");
        if (gtIdx !== -1) {
          blocks.push(
            tagName === "hr" ? (
              <hr key={`${keyPrefix}-hr-${blockKey++}`} className="md-hr" />
            ) : (
              <br key={`${keyPrefix}-br-${blockKey++}`} />
            ),
          );
          const rest = line.slice(gtIdx + 1).trimStart();
          if (rest) {
            lines[i] = rest;
          } else {
            i += 1;
          }
          continue;
        }
      }

      const closePos = findClosingHtmlTag(lines, i, tagName);
      let rawHtml: string;

      if (closePos) {
        if (closePos.endLine === i) {
          rawHtml = lines[i].slice(0, closePos.endCol);
          const rest = lines[i].slice(closePos.endCol).trimStart();
          if (rest) {
            lines[i] = rest;
          } else {
            i += 1;
          }
        } else {
          const collected = lines.slice(i, closePos.endLine);
          collected.push(lines[closePos.endLine].slice(0, closePos.endCol));
          rawHtml = collected.join("\n");
          const rest = lines[closePos.endLine].slice(closePos.endCol).trimStart();
          if (rest) {
            lines[closePos.endLine] = rest;
            i = closePos.endLine;
          } else {
            i = closePos.endLine + 1;
          }
        }
      } else if (tagName === "p" || /^h[1-6]$/.test(tagName)) {
        const paraHtmlLines = [lines[i]];
        i += 1;
        while (i < lines.length && lines[i].trim() !== "") {
          paraHtmlLines.push(lines[i]);
          i += 1;
        }
        rawHtml = paraHtmlLines.join("\n");
      } else {
        rawHtml = lines.slice(i).join("\n");
        i = lines.length;
      }

      const htmlKey = `${keyPrefix}-html-${blockKey++}`;
      if (tagName === "details") {
        blocks.push(renderDetailsBlock(rawHtml, htmlKey, fencedBlocks));
      } else {
        const doc = parseHtmlDocument(rawHtml);
        blocks.push(
          ...domNodesToReact(doc.body.childNodes, htmlKey, {
            codeSpans: [],
            mdLinks: [],
            fencedBlocks,
            allowLinks: true,
            inCode: false,
            skipWhitespaceOnly: true,
            inBlockContainer: true,
          }),
        );
      }
      continue;
    }

    if (/^---+$/.test(line.trim())) {
      blocks.push(<hr key={`${keyPrefix}-hr-${blockKey++}`} className="md-hr" />);
      i += 1;
      continue;
    }

    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(line);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const key = `${keyPrefix}-h-${blockKey++}`;
      const body = renderInline(headingMatch[2], key);
      if (level === 1) {
        blocks.push(
          <h1 key={key} className="md-h1">
            {body}
          </h1>,
        );
      } else if (level === 2) {
        blocks.push(
          <h2 key={key} className="md-h2">
            {body}
          </h2>,
        );
      } else if (level === 3) {
        blocks.push(
          <h3 key={key} className="md-h3">
            {body}
          </h3>,
        );
      } else if (level === 4) {
        blocks.push(
          <h4 key={key} className="md-h4">
            {body}
          </h4>,
        );
      } else if (level === 5) {
        blocks.push(
          <h5 key={key} className="md-h4">
            {body}
          </h5>,
        );
      } else {
        blocks.push(
          <h6 key={key} className="md-h4">
            {body}
          </h6>,
        );
      }
      i += 1;
      continue;
    }

    if (/^>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^>\s?/, ""));
        i += 1;
      }
      const qKey = `${keyPrefix}-q-${blockKey++}`;
      blocks.push(
        <blockquote key={qKey} className="md-quote">
          {renderMarkdownBlocksInner(quoteLines.join("\n"), qKey, fencedBlocks)}
        </blockquote>,
      );
      continue;
    }

    if (line.includes("|") && i + 1 < lines.length && TABLE_SEPARATOR_RE.test(lines[i + 1])) {
      const headers = parseTableRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].includes("|") && lines[i].trim() !== "") {
        rows.push(parseTableRow(lines[i]));
        i += 1;
      }
      const tKey = `${keyPrefix}-tbl-${blockKey++}`;
      blocks.push(
        <div key={tKey} className="md-table-wrap">
          <table>
            <thead>
              <tr>
                {headers.map((header, hIdx) => (
                  <th key={hIdx}>{renderInline(header, `${tKey}-th-${hIdx}`)}</th>
                ))}
              </tr>
            </thead>
            {rows.length > 0 && (
              <tbody>
                {rows.map((row, rIdx) => (
                  <tr key={rIdx}>
                    {headers.map((_h, cIdx) => (
                      <td key={cIdx}>
                        {renderInline(row[cIdx] ?? "", `${tKey}-td-${rIdx}-${cIdx}`)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            )}
          </table>
        </div>,
      );
      continue;
    }

    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*+]\s+/, ""));
        i += 1;
      }
      const ulKey = `${keyPrefix}-ul-${blockKey++}`;
      blocks.push(
        <ul key={ulKey} className="md-list">
          {items.map((item, idx) => (
            <li key={idx}>{renderInline(item, `${ulKey}-${idx}`)}</li>
          ))}
        </ul>,
      );
      continue;
    }

    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+\.\s+/, ""));
        i += 1;
      }
      const olKey = `${keyPrefix}-ol-${blockKey++}`;
      blocks.push(
        <ol key={olKey} className="md-list">
          {items.map((item, idx) => (
            <li key={idx}>{renderInline(item, `${olKey}-${idx}`)}</li>
          ))}
        </ol>,
      );
      continue;
    }

    const paraLines: string[] = [];
    while (i < lines.length && !isBlockStopLine(lines[i])) {
      paraLines.push(lines[i]);
      i += 1;
    }

    const pKey = `${keyPrefix}-p-${blockKey++}`;
    blocks.push(
      <p key={pKey} className="md-p">
        {renderInline(paraLines.join(" "), pKey)}
      </p>,
    );
  }

  return blocks;
}

export function MarkdownView({ content }: { content: string }) {
  if (!content.trim()) {
    return null;
  }

  const sanitizedInput = content.replace(/\uE000/g, "").replace(/\r\n/g, "\n");
  const { text: withoutFenced, fencedBlocks } = extractFencedCodeBlocks(sanitizedInput);
  const withoutComments = stripHtmlCommentsOutsideCode(withoutFenced);
  const blocks = renderMarkdownBlocksInner(withoutComments, "md", fencedBlocks);

  if (blocks.length === 0) {
    return null;
  }

  return <div className="md-root markdown-body">{blocks}</div>;
}
