# Code Deck

A local-first, zero-telemetry Tauri 2 + Rust + React 19 desktop workspace for managing Git worktrees, reviewing GitHub PRs, running AI coding agents, and inspecting local dev servers in a sandboxed browser preview.

## Features

- **Zero-Telemetry, Local-First Architecture**: Built on Tauri 2, Rust, and React 19. Runs 100% locally with no analytics, remote tracking, or telemetry collection.
- **Git Worktree Manager**: Create, switch, inspect, and prune Git worktrees without leaving your review or coding context.
- **GitHub PR Viewer & Review Workflows**:
  - Powered by your local `gh` CLI (no tokens stored on disk or logged).
  - **Explain this PR** summary generation and an interactive multi-step **PR Review Guide** tour.
  - **Side-by-Side Diff Viewer** with inline agent notes.
  - Full GitHub-Flavored Markdown (GFM) rendering including collapsible `<details>` sections in PR descriptions and reviews.
- **Dual Model Backend**:
  - **Claude CLI**: Spawns your local `claude` CLI with smart OAuth and proxy environment handling.
  - **Direct Anthropic / Bedrock Proxy**: Connects directly to Anthropic-compatible or Bedrock proxy endpoints via `HARNESS_BASE_URL`, `HARNESS_API_KEY_COMMAND`, `HARNESS_TOKEN_REFRESH_COMMAND`, and `~/.bedrock-harness/config.json`.
- **Sandboxed Localhost Browser Preview & Self-Review MCP Server**:
  - Embedded preview restricted to `localhost` / `127.0.0.1` via strict Tauri CSP, with automatic local port discovery.
  - **Element Picker & Pinned Comments**: Click elements in the preview to inspect and pin review comments directly to UI nodes.
  - **Loopback Browser Self-Review MCP Server**: Built-in localhost-only (`127.0.0.1`) MCP bridge supporting `Auto`, `Manual`, and `Off` verification modes with 8 browser inspection and interaction tools (`browser_navigate`, `browser_snapshot`, `browser_click`, `browser_fill`, `browser_inspect_element`, `browser_set_viewport`, `browser_list_ports`, `browser_reload`).

## Security Guarantees

- **Strict Tauri CSP**: Preview frames are locked to `http://localhost:*` and `http://127.0.0.1:*` with zero IPC privileges.
- **Rust Host-Allowlist HTTP Guard**: Outbound proxy requests are validated against a Rust-enforced host allowlist with redirects disabled.
- **Arg-Array Subprocesses**: All CLI invocations (`git`, `gh`, `claude`, token commands) use explicit argument arrays to prevent shell injection.
- **No Stored Credentials**: GitHub tokens, API keys, and proxy credentials remain in memory or your existing CLI/environment config.

## Quick Start

### Prerequisites

- Node.js 22+ and `pnpm`
- Rust toolchain (`rustup`, `cargo`, `clippy`, `rustfmt`)
- Tauri v2 system prerequisites
- Local `gh` CLI (authenticated) and `claude` CLI / proxy config as needed

### Setup & Run

```bash
git clone https://github.com/jorden-parker/code-deck.git
cd code-deck
git config core.hooksPath .githooks
pnpm install
```

Run the full desktop app:

```bash
pnpm tauri:dev
```

Or preview the UI in a standard browser with demo data (no Tauri runtime required):

```bash
pnpm dev
# Open http://127.0.0.1:1420/?demo=1
```

Build a release bundle:

```bash
pnpm tauri:build
```

## Model & Proxy Configuration

Code Deck respects your existing environment variables and local proxy configuration:

- `claude` CLI OAuth and proxy environment variables
- `HARNESS_BASE_URL`
- `HARNESS_API_KEY_COMMAND`
- `HARNESS_TOKEN_REFRESH_COMMAND`
- `~/.bedrock-harness/config.json`

## Tooling & Git Hooks

Code Deck enforces formatting, linting, typechecking, and tests across both TypeScript/React and Rust via `.githooks/`:

- **Pre-commit (`pre-commit`)**:
  1. `oxfmt --check`
  2. `oxlint --deny-warnings`
  3. `tsc --noEmit`
  4. `vitest run`
  5. `cargo fmt --manifest-path src-tauri/Cargo.toml -- --check`
  6. `cargo clippy --offline --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`
  7. `cargo test --offline --manifest-path src-tauri/Cargo.toml`
- **Commit messages (`commit-msg`)**: Enforces [Conventional Commits](https://www.conventionalcommits.org/) (`feat`, `fix`, `chore`, `docs`, `style`, `refactor`, `perf`, `test`, `build`, `ci`, `revert`).

Run the entire verification suite anytime with:

```bash
pnpm run check
```

## License

[MIT](./LICENSE) © 2026 Jorden Parker
