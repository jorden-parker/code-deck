# Code Deck

Code Deck is a local-first, zero-telemetry Tauri 2 desktop workspace designed for high-velocity software engineering. It provides an integrated environment for managing Git worktrees, reviewing GitHub PRs, running PR Review Guide tours, interacting with local Claude/Bedrock proxy chat, and previewing local services in a sandboxed `localhost` browser.

## Features

- **Git Worktree Manager**: Seamlessly create, switch, and prune Git worktrees without context switching.
- **GitHub PR Integration**: Inspect pull requests, view diffs, and check CI statuses locally.
- **"Explain this PR" & PR Review Guide Tours**: AI-powered code tour generation and walkthroughs for deep codebase comprehension.
- **Claude / Bedrock Proxy Chat**: Integrated assistant chat connecting to local proxies or Bedrock credentials.
- **Sandboxed `localhost` Preview**: Securely preview local dev servers directly inside the desktop app.

## Security & Privacy Guarantees

- **Zero Telemetry**: Code Deck runs 100% locally with zero analytics, tracking, or remote metric collection.
- **Strict Tauri CSP**: The preview iframe is restricted via Content Security Policy strictly to `localhost` and `127.0.0.1` with zero IPC privileges.
- **Rust Host-Allowlist HTTP Guard**: Outbound HTTP requests are filtered through a Rust-enforced host allowlist with automatic redirect disabling.
- **Arg-Array Subprocesses**: All shell/subprocess executions use explicit argument arrays to prevent injection vulnerabilities.
- **No Stored Tokens**: GitHub tokens, API keys, and AI credentials are never stored on disk or logged.

## Setup & Proxy Configuration

Code Deck automatically respects your existing environment variables and config files:

- Existing `claude` CLI proxy environment variables.
- `HARNESS_BASE_URL`
- `HARNESS_API_KEY_COMMAND`
- `HARNESS_TOKEN_REFRESH_COMMAND`
- `~/.bedrock-harness/config.json`

## Commands

```bash
# Start development desktop app
pnpm tauri:dev

# Build release desktop app binary
pnpm tauri:build

# Run all checks (format, lint, typecheck, test, clippy)
pnpm run check
```

## Git Hooks

This repository utilizes strict pre-commit hooks and conventional commit message validation configured in `.githooks/`. Ensure your commit messages follow Conventional Commits (e.g. `feat(scope): add feature`).
