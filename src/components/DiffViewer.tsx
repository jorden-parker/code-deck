import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Columns2, FileCode2, MessageSquarePlus, Rows3 } from "lucide-react";
import type { ParsedDiffHunk, ParsedDiffLine } from "../types";
import { formatLineReviewPrompt, getDiffDisplayPath, parseUnifiedDiff } from "../utils/diffParser";

interface DiffViewerProps {
  diff: string;
  emptyMessage?: string;
  highlightFile?: string | null;
  highlightLine?: number | null;
  onAskAgent?: (prompt: string) => void;
}

interface SideBySideRow {
  left: ParsedDiffLine | null;
  right: ParsedDiffLine | null;
}

function buildSideBySideRows(hunk: ParsedDiffHunk): SideBySideRow[] {
  const rows: SideBySideRow[] = [];
  let idx = 0;

  while (idx < hunk.lines.length) {
    const current = hunk.lines[idx];
    if (current.type === "context") {
      rows.push({ left: current, right: current });
      idx += 1;
      continue;
    }

    const dels: ParsedDiffLine[] = [];
    const adds: ParsedDiffLine[] = [];

    while (idx < hunk.lines.length && hunk.lines[idx].type === "del") {
      dels.push(hunk.lines[idx]);
      idx += 1;
    }
    while (idx < hunk.lines.length && hunk.lines[idx].type === "add") {
      adds.push(hunk.lines[idx]);
      idx += 1;
    }

    const count = Math.max(dels.length, adds.length);
    for (let pairIdx = 0; pairIdx < count; pairIdx += 1) {
      rows.push({
        left: dels[pairIdx] ?? null,
        right: adds[pairIdx] ?? null,
      });
    }
  }

  return rows;
}

export function DiffViewer({
  diff,
  emptyMessage = "No diff to display.",
  highlightFile,
  highlightLine,
  onAskAgent,
}: DiffViewerProps) {
  const [viewMode, setViewMode] = useState<"unified" | "split">("unified");
  const [activeNoteKey, setActiveNoteKey] = useState<string | null>(null);
  const [noteText, setNoteText] = useState("");
  const fileRefs = useRef<Map<string, HTMLElement>>(new Map());
  const lineRefs = useRef<Map<string, HTMLElement>>(new Map());
  const noteInputId = useId();

  const files = useMemo(() => parseUnifiedDiff(diff), [diff]);

  useEffect(() => {
    if (!highlightFile) return;

    let targetEl: HTMLElement | undefined;
    if (highlightLine !== null && highlightLine !== undefined) {
      targetEl = lineRefs.current.get(`${highlightFile}:${highlightLine}`);
    }
    if (!targetEl) {
      targetEl = fileRefs.current.get(highlightFile);
    }
    targetEl?.scrollIntoView?.({ block: "center", behavior: "smooth" });
  }, [highlightFile, highlightLine, files, viewMode]);

  if (files.length === 0) {
    return <p className="empty-hint">{emptyMessage}</p>;
  }

  const openNoteComposer = (key: string) => {
    setActiveNoteKey(key);
    setNoteText("");
  };

  const submitLineNote = (filePath: string, line: ParsedDiffLine) => {
    if (!onAskAgent) return;
    onAskAgent(formatLineReviewPrompt(filePath, line, noteText));
    setActiveNoteKey(null);
    setNoteText("");
  };

  const jumpToFile = (path: string) => {
    const el = fileRefs.current.get(path);
    el?.scrollIntoView?.({ block: "start", behavior: "smooth" });
  };

  return (
    <div className="diff-viewer">
      <div className="diff-toolbar">
        <div className="diff-file-jumps" aria-label="Changed files">
          {files.map((file) => {
            const path = getDiffDisplayPath(file);
            const isHighlighted = highlightFile === path;
            return (
              <button
                key={path}
                type="button"
                className={`pill-btn ${isHighlighted ? "is-highlighted" : ""}`}
                onClick={() => jumpToFile(path)}
              >
                <FileCode2 size={13} aria-hidden="true" />
                <span className="truncate-path">{path}</span>
              </button>
            );
          })}
        </div>

        <div className="segmented-control" role="group" aria-label="Diff layout">
          <button
            type="button"
            className="seg-btn"
            aria-pressed={viewMode === "unified"}
            onClick={() => setViewMode("unified")}
          >
            <Rows3 size={14} aria-hidden="true" />
            Unified
          </button>
          <button
            type="button"
            className="seg-btn"
            aria-pressed={viewMode === "split"}
            onClick={() => setViewMode("split")}
          >
            <Columns2 size={14} aria-hidden="true" />
            Side-by-Side
          </button>
        </div>
      </div>

      <div className="diff-files-list">
        {files.map((file) => {
          const displayPath = getDiffDisplayPath(file);
          const isTargetFile = highlightFile === displayPath;
          const adds = file.hunks.reduce(
            (acc, h) => acc + h.lines.filter((l) => l.type === "add").length,
            0,
          );
          const dels = file.hunks.reduce(
            (acc, h) => acc + h.lines.filter((l) => l.type === "del").length,
            0,
          );

          return (
            <section
              key={displayPath}
              ref={(el) => {
                if (el) fileRefs.current.set(displayPath, el);
                else fileRefs.current.delete(displayPath);
              }}
              className={`diff-file-card ${isTargetFile ? "is-highlighted" : ""}`}
            >
              <header className="diff-file-header">
                <span className="diff-file-path">{displayPath}</span>
                <span className="diff-file-stats">
                  <span className="stat-add">+{adds}</span>
                  <span className="stat-del">-{dels}</span>
                </span>
              </header>

              {file.hunks.length === 0 ? (
                <p className="diff-empty-hunk">Binary file or metadata-only change.</p>
              ) : (
                <div className="diff-hunks">
                  {file.hunks.map((hunk, hunkIdx) => (
                    <div key={`${displayPath}-hunk-${hunkIdx}`} className="diff-hunk">
                      <div className="diff-hunk-header">{hunk.header}</div>

                      {viewMode === "unified" ? (
                        <div className="diff-lines">
                          {hunk.lines.map((line, lineIdx) => {
                            const lineNumber = line.newLine ?? line.oldLine;
                            const isTargetLine =
                              isTargetFile &&
                              highlightLine !== null &&
                              highlightLine !== undefined &&
                              line.newLine === highlightLine;
                            const noteKey = `${displayPath}:${hunkIdx}:${lineIdx}`;
                            const marker =
                              line.type === "add" ? "+" : line.type === "del" ? "-" : " ";

                            return (
                              <div key={noteKey} className="diff-line-wrapper">
                                <div
                                  ref={(el) => {
                                    if (el && line.newLine !== null) {
                                      lineRefs.current.set(`${displayPath}:${line.newLine}`, el);
                                    }
                                  }}
                                  className={`diff-line is-${line.type} ${
                                    isTargetLine ? "is-target-line" : ""
                                  }`}
                                >
                                  <span className="diff-ln">{line.oldLine ?? ""}</span>
                                  <span className="diff-ln">{line.newLine ?? ""}</span>
                                  <span className="diff-marker" aria-hidden="true">
                                    {marker}
                                  </span>
                                  <code className="diff-code">{line.content || " "}</code>
                                  {onAskAgent && (
                                    <button
                                      type="button"
                                      className="diff-ask-btn"
                                      onClick={() => openNoteComposer(noteKey)}
                                      aria-label={`Ask agent about ${displayPath} line ${lineNumber ?? ""}`}
                                    >
                                      <MessageSquarePlus size={12} aria-hidden="true" />+ Ask Agent
                                    </button>
                                  )}
                                </div>

                                {activeNoteKey === noteKey && (
                                  <form
                                    className="diff-inline-note"
                                    onSubmit={(e) => {
                                      e.preventDefault();
                                      submitLineNote(displayPath, line);
                                    }}
                                  >
                                    <label htmlFor={noteInputId} className="visually-hidden">
                                      Question or review note for {displayPath}
                                    </label>
                                    <input
                                      id={noteInputId}
                                      type="text"
                                      autoFocus
                                      value={noteText}
                                      onChange={(e) => setNoteText(e.target.value)}
                                      placeholder="Ask Claude about this line (or press Enter to review)..."
                                    />
                                    <button type="submit" className="btn btn-primary btn-xs">
                                      Send
                                    </button>
                                    <button
                                      type="button"
                                      className="btn btn-ghost btn-xs"
                                      onClick={() => setActiveNoteKey(null)}
                                    >
                                      Cancel
                                    </button>
                                  </form>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      ) : (
                        <div className="diff-split-table">
                          {buildSideBySideRows(hunk).map((row, rowIdx) => {
                            const targetLine = row.right ?? row.left;
                            const noteKey = `${displayPath}:split:${hunkIdx}:${rowIdx}`;
                            const isTargetLine =
                              isTargetFile &&
                              highlightLine !== null &&
                              highlightLine !== undefined &&
                              row.right?.newLine === highlightLine;

                            return (
                              <div key={noteKey} className="diff-line-wrapper">
                                <div
                                  ref={(el) => {
                                    if (
                                      el &&
                                      row.right?.newLine !== null &&
                                      row.right?.newLine !== undefined
                                    ) {
                                      lineRefs.current.set(
                                        `${displayPath}:${row.right.newLine}`,
                                        el,
                                      );
                                    }
                                  }}
                                  className={`diff-split-row ${isTargetLine ? "is-target-line" : ""}`}
                                >
                                  <div
                                    className={`diff-split-cell is-${
                                      row.left ? row.left.type : "empty"
                                    }`}
                                  >
                                    <span className="diff-ln">{row.left?.oldLine ?? ""}</span>
                                    <code className="diff-code">{row.left?.content ?? ""}</code>
                                  </div>
                                  <div
                                    className={`diff-split-cell is-${
                                      row.right ? row.right.type : "empty"
                                    }`}
                                  >
                                    <span className="diff-ln">{row.right?.newLine ?? ""}</span>
                                    <code className="diff-code">{row.right?.content ?? ""}</code>
                                    {onAskAgent && targetLine && (
                                      <button
                                        type="button"
                                        className="diff-ask-btn"
                                        onClick={() => openNoteComposer(noteKey)}
                                        aria-label={`Ask agent about ${displayPath} line ${
                                          targetLine.newLine ?? targetLine.oldLine ?? ""
                                        }`}
                                      >
                                        <MessageSquarePlus size={12} aria-hidden="true" />+ Ask
                                        Agent
                                      </button>
                                    )}
                                  </div>
                                </div>

                                {activeNoteKey === noteKey && targetLine && (
                                  <form
                                    className="diff-inline-note"
                                    onSubmit={(e) => {
                                      e.preventDefault();
                                      submitLineNote(displayPath, targetLine);
                                    }}
                                  >
                                    <label htmlFor={noteInputId} className="visually-hidden">
                                      Question or review note for {displayPath}
                                    </label>
                                    <input
                                      id={noteInputId}
                                      type="text"
                                      autoFocus
                                      value={noteText}
                                      onChange={(e) => setNoteText(e.target.value)}
                                      placeholder="Ask Claude about this line (or press Enter to review)..."
                                    />
                                    <button type="submit" className="btn btn-primary btn-xs">
                                      Send
                                    </button>
                                    <button
                                      type="button"
                                      className="btn btn-ghost btn-xs"
                                      onClick={() => setActiveNoteKey(null)}
                                    >
                                      Cancel
                                    </button>
                                  </form>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </section>
          );
        })}
      </div>
    </div>
  );
}
