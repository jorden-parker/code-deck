import { describe, expect, it } from "vitest";
import { formatLineReviewPrompt, getDiffDisplayPath, parseUnifiedDiff } from "./diffParser";
import type { ParsedDiffLine } from "../types";

describe("parseUnifiedDiff", () => {
  it("returns an empty array for empty or whitespace-only diffs", () => {
    expect(parseUnifiedDiff("")).toEqual([]);
    expect(parseUnifiedDiff("   \n\t\n")).toEqual([]);
  });

  it("parses multi-file diffs with added, deleted, and context line numbers", () => {
    const rawDiff = [
      "diff --git a/src/alpha.ts b/src/alpha.ts",
      "index 1111111..2222222 100644",
      "--- a/src/alpha.ts",
      "+++ b/src/alpha.ts",
      "@@ -10,4 +10,5 @@ export function alpha() {",
      " const keep = 1;",
      "-const oldVal = 2;",
      "+const newVal = 20;",
      "+const extraVal = 30;",
      " return keep;",
      "\\ No newline at end of file",
      "diff --git a/src/beta.ts b/src/beta.ts",
      "index 3333333..4444444 100644",
      "--- a/src/beta.ts",
      "+++ b/src/beta.ts",
      "@@ -1,2 +1,2 @@",
      "-export const beta = false;",
      "+export const beta = true;",
      " export const stable = 1;",
    ].join("\n");

    const files = parseUnifiedDiff(rawDiff);
    expect(files).toHaveLength(2);

    expect(files[0].oldPath).toBe("src/alpha.ts");
    expect(files[0].newPath).toBe("src/alpha.ts");
    expect(getDiffDisplayPath(files[0])).toBe("src/alpha.ts");
    expect(files[0].hunks).toHaveLength(1);
    expect(files[0].hunks[0].header).toBe("@@ -10,4 +10,5 @@ export function alpha() {");

    expect(files[0].hunks[0].lines).toEqual<ParsedDiffLine[]>([
      { type: "context", oldLine: 10, newLine: 10, content: "const keep = 1;" },
      { type: "del", oldLine: 11, newLine: null, content: "const oldVal = 2;" },
      { type: "add", oldLine: null, newLine: 11, content: "const newVal = 20;" },
      { type: "add", oldLine: null, newLine: 12, content: "const extraVal = 30;" },
      { type: "context", oldLine: 12, newLine: 13, content: "return keep;" },
    ]);

    expect(files[1].oldPath).toBe("src/beta.ts");
    expect(files[1].newPath).toBe("src/beta.ts");
    expect(files[1].hunks[0].lines).toEqual<ParsedDiffLine[]>([
      { type: "del", oldLine: 1, newLine: null, content: "export const beta = false;" },
      { type: "add", oldLine: null, newLine: 1, content: "export const beta = true;" },
      { type: "context", oldLine: 2, newLine: 2, content: "export const stable = 1;" },
    ]);
  });

  it("handles new files, deleted files, and getDiffDisplayPath", () => {
    const rawDiff = [
      "diff --git a/src/created.ts b/src/created.ts",
      "new file mode 100644",
      "index 0000000..aaaaaaa",
      "--- /dev/null",
      "+++ b/src/created.ts",
      "@@ -0,0 +1,2 @@",
      "+export const created = true;",
      "+export const version = 1;",
      "diff --git a/src/removed.ts b/src/removed.ts",
      "deleted file mode 100644",
      "index bbbbbbb..0000000",
      "--- a/src/removed.ts",
      "+++ /dev/null",
      "@@ -1,2 +0,0 @@",
      "-export const removed = true;",
      "-export const legacy = 0;",
    ].join("\n");

    const files = parseUnifiedDiff(rawDiff);
    expect(files).toHaveLength(2);

    const createdFile = files[0];
    expect(createdFile.oldPath).toBe("/dev/null");
    expect(createdFile.newPath).toBe("src/created.ts");
    expect(getDiffDisplayPath(createdFile)).toBe("src/created.ts");
    expect(createdFile.hunks[0].lines).toEqual<ParsedDiffLine[]>([
      { type: "add", oldLine: null, newLine: 1, content: "export const created = true;" },
      { type: "add", oldLine: null, newLine: 2, content: "export const version = 1;" },
    ]);

    const removedFile = files[1];
    expect(removedFile.oldPath).toBe("src/removed.ts");
    expect(removedFile.newPath).toBe("/dev/null");
    expect(getDiffDisplayPath(removedFile)).toBe("src/removed.ts");
    expect(removedFile.hunks[0].lines).toEqual<ParsedDiffLine[]>([
      { type: "del", oldLine: 1, newLine: null, content: "export const removed = true;" },
      { type: "del", oldLine: 2, newLine: null, content: "export const legacy = 0;" },
    ]);
  });
});

describe("formatLineReviewPrompt", () => {
  it("formats a default review prompt for an added line with newLine", () => {
    const line: ParsedDiffLine = {
      type: "add",
      oldLine: null,
      newLine: 42,
      content: "const total = items.reduce((a, b) => a + b, 0);",
    };

    expect(formatLineReviewPrompt("src/cart.ts", line)).toBe(
      [
        "Review and explain this change at `src/cart.ts:42`:",
        "```",
        "+const total = items.reduce((a, b) => a + b, 0);",
        "```",
        "Check for edge cases, bugs, or cleaner alternatives.",
      ].join("\n"),
    );
  });

  it("formats a custom note prompt for a deleted line using oldLine", () => {
    const line: ParsedDiffLine = {
      type: "del",
      oldLine: 17,
      newLine: null,
      content: "return fallbackValue;",
    };

    expect(formatLineReviewPrompt("src/cart.ts", line, "  Is removing this safe?  ")).toBe(
      [
        "Regarding `src/cart.ts (old line 17)`:",
        "```",
        "-return fallbackValue;",
        "```",
        "Is removing this safe?",
      ].join("\n"),
    );
  });

  it("falls back to file path when both line numbers are null", () => {
    const line: ParsedDiffLine = {
      type: "context",
      oldLine: null,
      newLine: null,
      content: "export {};",
    };

    expect(formatLineReviewPrompt("src/empty.ts", line, "Check module boundary")).toBe(
      ["Regarding `src/empty.ts`:", "```", " export {};", "```", "Check module boundary"].join(
        "\n",
      ),
    );
  });
});
