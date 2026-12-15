import type { ParsedDiffFile, ParsedDiffHunk, ParsedDiffLine } from "../types";

const DIFF_HEADER_RE = /^diff --git a\/(.+?) b\/(.+)$/;
const HUNK_HEADER_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

function stripPathPrefix(raw: string, prefix: "a/" | "b/"): string {
  const trimmed = raw.trim().replace(/^"|"$/g, "");
  if (trimmed === "/dev/null") {
    return "/dev/null";
  }
  if (trimmed.startsWith(prefix)) {
    return trimmed.slice(prefix.length);
  }
  return trimmed;
}

export function getDiffDisplayPath(file: ParsedDiffFile): string {
  if (file.newPath && file.newPath !== "/dev/null") {
    return file.newPath;
  }
  return file.oldPath;
}

export function parseUnifiedDiff(diffText: string): ParsedDiffFile[] {
  if (!diffText || !diffText.trim()) {
    return [];
  }

  const lines = diffText.replace(/\r\n/g, "\n").split("\n");
  const files: ParsedDiffFile[] = [];
  let currentFile: ParsedDiffFile | null = null;
  let currentHunk: ParsedDiffHunk | null = null;
  let oldLineNum = 0;
  let newLineNum = 0;

  const pushHunk = () => {
    if (currentFile && currentHunk) {
      currentFile.hunks.push(currentHunk);
      currentHunk = null;
    }
  };

  const pushFile = () => {
    pushHunk();
    if (currentFile) {
      files.push(currentFile);
      currentFile = null;
    }
  };

  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      pushFile();
      const match = DIFF_HEADER_RE.exec(line);
      currentFile = {
        oldPath: match ? match[1] : "",
        newPath: match ? match[2] : "",
        hunks: [],
      };
      continue;
    }

    if (!currentFile && (line.startsWith("--- ") || line.startsWith("@@ "))) {
      currentFile = { oldPath: "", newPath: "", hunks: [] };
    }

    if (!currentFile) {
      continue;
    }

    if (!currentHunk) {
      if (line.startsWith("--- ")) {
        currentFile.oldPath = stripPathPrefix(line.slice(4), "a/");
        continue;
      }
      if (line.startsWith("+++ ")) {
        currentFile.newPath = stripPathPrefix(line.slice(4), "b/");
        continue;
      }
    }

    if (line.startsWith("@@ ")) {
      pushHunk();
      const hunkMatch = HUNK_HEADER_RE.exec(line);
      oldLineNum = hunkMatch ? Number.parseInt(hunkMatch[1], 10) : 1;
      newLineNum = hunkMatch ? Number.parseInt(hunkMatch[2], 10) : 1;
      currentHunk = {
        header: line,
        lines: [],
      };
      continue;
    }

    if (!currentHunk) {
      continue;
    }

    if (line.startsWith("\\ No newline at end of file")) {
      continue;
    }

    if (line.startsWith("+")) {
      currentHunk.lines.push({
        type: "add",
        oldLine: null,
        newLine: newLineNum,
        content: line.slice(1),
      });
      newLineNum += 1;
    } else if (line.startsWith("-")) {
      currentHunk.lines.push({
        type: "del",
        oldLine: oldLineNum,
        newLine: null,
        content: line.slice(1),
      });
      oldLineNum += 1;
    } else if (line.startsWith(" ")) {
      currentHunk.lines.push({
        type: "context",
        oldLine: oldLineNum,
        newLine: newLineNum,
        content: line.slice(1),
      });
      oldLineNum += 1;
      newLineNum += 1;
    }
  }

  pushFile();
  return files;
}

export function formatLineReviewPrompt(
  filePath: string,
  line: ParsedDiffLine,
  note?: string,
): string {
  const lineRef =
    line.newLine !== null
      ? `${filePath}:${line.newLine}`
      : line.oldLine !== null
        ? `${filePath} (old line ${line.oldLine})`
        : filePath;
  const prefix = line.type === "add" ? "+" : line.type === "del" ? "-" : " ";
  const cleanNote = note?.trim();

  if (cleanNote) {
    return `Regarding \`${lineRef}\`:\n\`\`\`\n${prefix}${line.content}\n\`\`\`\n${cleanNote}`;
  }
  return `Review and explain this change at \`${lineRef}\`:\n\`\`\`\n${prefix}${line.content}\n\`\`\`\nCheck for edge cases, bugs, or cleaner alternatives.`;
}
