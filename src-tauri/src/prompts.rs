use serde::{Deserialize, Serialize};

use crate::github::PrDetail;

const MAX_DIFF_CHARS: usize = 60_000;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReviewGuideStep {
    pub step: usize,
    pub title: String,
    pub file: String,
    pub start_line: Option<u64>,
    pub summary: String,
    pub what_to_verify: String,
    pub risk: String,
}

fn truncate_diff(diff: &str) -> String {
    if diff.chars().count() <= MAX_DIFF_CHARS {
        return diff.to_string();
    }
    let mut s: String = diff.chars().take(MAX_DIFF_CHARS).collect();
    s.push_str("\n\n... [diff truncated for context budget] ...");
    s
}

pub fn build_explain_pr_prompt(detail: &PrDetail) -> String {
    let files_list = detail
        .files
        .iter()
        .map(|f| format!("- {} (+{} / -{})", f.path, f.additions, f.deletions))
        .collect::<Vec<_>>()
        .join("\n");

    format!(
        "You are a principal software engineer reviewing a GitHub pull request.\n\
Explain this pull request clearly and concisely using these Markdown sections:\n\
1. **TL;DR** (2-3 sentences explaining the goal and approach)\n\
2. **Architecture & Behavior Changes** (how data/control flow changed)\n\
3. **Key Files & Logic** (group related changes, don't just repeat the diff)\n\
4. **Risks, Edge Cases & Security** (call out subtle bugs, migrations, permissions, or regressions)\n\
5. **Reviewer Checklist** (concrete things a reviewer should double-check)\n\n\
PR #{number}: {title}\n\
Branch: {head} -> {base} (+{add} / -{del} across {count} files)\n\
Description:\n{body}\n\n\
Changed Files:\n{files}\n\n\
Unified Diff:\n```diff\n{diff}\n```",
        number = detail.summary.number,
        title = detail.summary.title,
        head = detail.summary.head_ref_name,
        base = detail.summary.base_ref_name,
        add = detail.summary.additions,
        del = detail.summary.deletions,
        count = detail.summary.changed_files,
        body = if detail.body.trim().is_empty() {
            "(no description)"
        } else {
            detail.body.trim()
        },
        files = files_list,
        diff = truncate_diff(&detail.diff)
    )
}

pub fn build_review_guide_prompt(detail: &PrDetail) -> String {
    let files_list = detail
        .files
        .iter()
        .map(|f| format!("- {} (+{} / -{})", f.path, f.additions, f.deletions))
        .collect::<Vec<_>>()
        .join("\n");

    format!(
        "Create an ordered, step-by-step PR Review Guide (code review tour) for PR #{number}: {title}.\n\
Order steps so a reviewer understands the core contract/types first, then implementation, then tests.\n\
Return ONLY a valid JSON array (no extra prose before or after) where each element has:\n\
- \"step\": integer starting at 1\n\
- \"title\": short step heading\n\
- \"file\": exact changed file path from the PR\n\
- \"startLine\": integer line number in the new file (or null)\n\
- \"summary\": 2-3 sentence explanation of why this change exists\n\
- \"whatToVerify\": concrete check for the reviewer\n\
- \"risk\": \"low\" | \"medium\" | \"high\"\n\n\
Changed Files:\n{files}\n\n\
Unified Diff:\n```diff\n{diff}\n```",
        number = detail.summary.number,
        title = detail.summary.title,
        files = files_list,
        diff = truncate_diff(&detail.diff)
    )
}

pub fn build_address_comments_prompt(detail: &PrDetail) -> String {
    let formatted_comments = detail
        .comments
        .iter()
        .map(|c| {
            let loc = match (&c.path, c.line) {
                (Some(p), Some(l)) => format!(" ({p}:{l})"),
                (Some(p), None) => format!(" ({p})"),
                _ => String::new(),
            };
            format!("- @{}{loc}: {}", c.author, c.body.trim())
        })
        .collect::<Vec<_>>()
        .join("\n");

    format!(
        "Address the following review comments on PR #{number} ({title}) in the current worktree.\n\
For each comment, inspect the relevant file, make the minimal clean fix, and run relevant tests.\n\
Summarize what you changed for each comment at the end.\n\n\
Review Comments:\n{comments}",
        number = detail.summary.number,
        title = detail.summary.title,
        comments = if formatted_comments.is_empty() {
            "(no review comments found)"
        } else {
            &formatted_comments
        }
    )
}

pub fn build_fix_ci_prompt(detail: &PrDetail, failed_logs: &str) -> String {
    format!(
        "CI checks are failing on PR #{number} ({title}, branch `{head}`).\n\
Diagnose the root cause from the failed GitHub Actions logs below, fix the code or tests in this worktree, and verify the fix locally.\n\n\
Failed CI Logs:\n```\n{logs}\n```",
        number = detail.summary.number,
        title = detail.summary.title,
        head = detail.summary.head_ref_name,
        logs = failed_logs
    )
}

pub fn build_draft_pr_prompt(branch: &str, base: &str, diff: &str) -> String {
    format!(
        "Draft a clear, concise GitHub Pull Request title and Markdown description for branch `{branch}` targeting `{base}`.\n\
Return ONLY JSON with keys `title` (string, conventional commit style) and `body` (string, Markdown with Summary, Changes, and Test Plan sections).\n\n\
Diff:\n```diff\n{diff}\n```",
        diff = truncate_diff(diff)
    )
}

/// Extracts a JSON array of `ReviewGuideStep` even if wrapped in markdown code fences.
pub fn parse_review_guide_steps(raw: &str) -> Vec<ReviewGuideStep> {
    let trimmed = raw.trim();
    let candidate = if let Some(start) = trimmed.find('[') {
        if let Some(end) = trimmed.rfind(']') {
            &trimmed[start..=end]
        } else {
            trimmed
        }
    } else {
        trimmed
    };

    serde_json::from_str::<Vec<ReviewGuideStep>>(candidate).unwrap_or_else(|_| {
        vec![ReviewGuideStep {
            step: 1,
            title: "PR Review Notes".to_string(),
            file: String::new(),
            start_line: None,
            summary: trimmed.to_string(),
            what_to_verify: "Review the diff manually alongside these notes.".to_string(),
            risk: "medium".to_string(),
        }]
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::github::{PrCommentItem, PrSummary};

    fn sample_pr_detail() -> PrDetail {
        PrDetail {
            summary: PrSummary {
                number: 42,
                title: "Fix proxy timeout".to_string(),
                state: "OPEN".to_string(),
                is_draft: false,
                author: "jorden".to_string(),
                head_ref_name: "fix/proxy-timeout".to_string(),
                base_ref_name: "main".to_string(),
                updated_at: "2026-12-15T10:00:00Z".to_string(),
                additions: 10,
                deletions: 2,
                changed_files: 1,
                review_decision: String::new(),
                checks_state: "FAILURE".to_string(),
                url: "https://github.com/acme/repo/pull/42".to_string(),
                labels: vec![],
            },
            body: "Handles timeouts cleanly.".to_string(),
            mergeable: "MERGEABLE".to_string(),
            checks: vec![],
            comments: vec![PrCommentItem {
                id: "1".to_string(),
                author: "reviewer".to_string(),
                body: "Please add a unit test here.".to_string(),
                created_at: "2026-12-15T10:05:00Z".to_string(),
                path: Some("src/proxy.rs".to_string()),
                line: Some(88),
                is_review_comment: true,
            }],
            files: vec![],
            diff: String::new(),
        }
    }

    #[test]
    fn parses_fenced_review_guide_json() {
        let raw = "```json\n[{\"step\":1,\"title\":\"Guard proxy URL\",\"file\":\"src/config.rs\",\"startLine\":120,\"summary\":\"Blocks non-HTTPS URLs\",\"whatToVerify\":\"Check loopback handling\",\"risk\":\"high\"}]\n```";
        let steps = parse_review_guide_steps(raw);
        assert_eq!(steps.len(), 1);
        assert_eq!(steps[0].file, "src/config.rs");
        assert_eq!(steps[0].start_line, Some(120));
        assert_eq!(steps[0].risk, "high");
    }

    #[test]
    fn builds_address_comments_and_fix_ci_prompts() {
        let detail = sample_pr_detail();
        let comments_prompt = build_address_comments_prompt(&detail);
        assert!(comments_prompt.contains("PR #42"));
        assert!(comments_prompt.contains("@reviewer (src/proxy.rs:88)"));
        assert!(comments_prompt.contains("Please add a unit test here."));

        let ci_prompt = build_fix_ci_prompt(&detail, "error[E0308]: mismatched types");
        assert!(ci_prompt.contains("PR #42"));
        assert!(ci_prompt.contains("fix/proxy-timeout"));
        assert!(ci_prompt.contains("error[E0308]: mismatched types"));
    }
}
