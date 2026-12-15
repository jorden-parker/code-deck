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

- macOS (or Linux) with Tauri v2 system prerequisites (Xcode Command Line Tools on macOS)
- Node.js 22+ and `pnpm` 12+
- Rust toolchain (`rustup`, `cargo`, `clippy`, `rustfmt`)
- `git` and `gh` CLI (authenticated via `gh auth login`)
- Optionally `claude` CLI (or a corporate Anthropic / Bedrock proxy config)

### Setup & Run

```bash
git clone https://github.com/jorden-parker/code-deck.git ~/src/code-deck
cd ~/src/code-deck
git config core.hooksPath .githooks
pnpm install --frozen-lockfile
```

Build a standalone native desktop bundle (no Vite dev server needed):

```bash
pnpm tauri:build
```

Run the desktop app in development mode when hacking on it:

```bash
pnpm tauri:dev
```

Or preview the UI in a standard browser with demo data (no Tauri runtime required):

```bash
pnpm dev
# Open http://127.0.0.1:1420/?demo=1
```

## Running on a Work Machine

Code Deck is designed to build cleanly from source and run safely inside corporate networks without third-party installers, telemetry, or credential leaks.

### 1. Fresh Work-Machine Setup (Build from Source)

Avoid unverified third-party binaries by building the native app locally:

1. Install prerequisites: Node.js 22+, `pnpm` 12+, Rust (`rustup`), `git`, `gh` CLI (`gh auth login`), and optionally `claude` CLI.
2. Clone, enable the repo's local Git hooks, and install exact dependencies:

   ```bash
   git clone https://github.com/jorden-parker/code-deck.git ~/src/code-deck
   cd ~/src/code-deck
   git config core.hooksPath .githooks
   pnpm install --frozen-lockfile
   ```

3. Build a standalone macOS `.app` and `.dmg` bundle so you can launch Code Deck directly from `/Applications` without running a Vite dev server:

   ```bash
   pnpm tauri:build
   ```

   - App bundle: `src-tauri/target/release/bundle/macos/Code Deck.app`
   - Disk image: `src-tauri/target/release/bundle/dmg/`
   - If you are actively modifying Code Deck, use `pnpm tauri:dev` instead.

4. Update cleanly later:

   ```bash
   git pull --ff-only && pnpm install --frozen-lockfile && pnpm tauri:build
   ```

### 2. Connecting to a Corporate Claude / Bedrock Proxy

- **Option A — `claude` CLI mode (default):** Works out of the box if `claude` is already configured with your corporate proxy environment variables (`ANTHROPIC_BASE_URL`, etc.). When `ANTHROPIC_BASE_URL` is unset, Code Deck automatically removes stale `ANTHROPIC_API_KEY` env vars so your `claude.ai` OAuth login isn't overridden; when `ANTHROPIC_BASE_URL` _is_ set, your proxy environment variables pass through untouched.
- **Option B — Direct Anthropic / Bedrock Proxy mode (standalone, zero CLI required):** Open **Settings** and switch **Agent Backend** to **Direct Anthropic / Bedrock Proxy** (or reuse `~/.bedrock-harness/config.json` / env vars `HARNESS_BASE_URL`, `HARNESS_API_KEY_COMMAND`, `HARNESS_TOKEN_REFRESH_COMMAND`, and `ANTHROPIC_API_KEY`):
  - **Built-in cost-aware Rust agent loop:** Runs repo-sandboxed `read_file` / `edit_file` / `write_file` / `list_files` / `grep_files` / `run_command` tools and all 8 `browser_*` self-review tools directly in-process — no `claude` CLI needed.
  - **Approval-gated actions:** Edits and shell commands pause for inline **Approve / Approve for session / Deny** confirmation in Agent Chat (optional auto-approve toggles in Settings).
  - **Lower token spend:** Uses a tiny baseline prompt (~700 tokens), Anthropic prompt caching (`cache_control: { type: "ephemeral" }`), cheaper-model `explore` sub-calls & history compaction (`exploreModel`, e.g. `haiku`), live session/daily cost tracking (`~/.code-deck/usage.jsonl`), and an optional daily USD budget (`Warn` / `Stop`).
  - Keys are kept in memory only and never written to disk; requests send both `Authorization: Bearer` and `x-api-key`, retry once after `HARNESS_TOKEN_REFRESH_COMMAND` on `401`, and enforce a strict Rust host allowlist with HTTP redirects disabled.

### 3. What Corporate IT / DLP / Audit Logs See & Guardrails

- **Zero third-party outbound calls:** Outbound traffic goes _only_ to your configured AI proxy/provider and GitHub (`gh` / `git`). There is zero telemetry, analytics, crash reporting, auto-updater polling, or external relay.
- **GitHub API politeness:** **GitHub PR Polling** defaults to **Manual only** (`0` seconds) so Code Deck never spams GitHub Enterprise audit logs or API rate limits.
- **Process & credential hygiene:** `git` and `gh` subprocesses run via explicit argument arrays (no `sh -c` shell interpolation) with AI secret env vars stripped (`ANTHROPIC_API_KEY`, `HARNESS_API_KEY_COMMAND`, `HARNESS_TOKEN_REFRESH_COMMAND`, `AWS_BEARER_TOKEN_BEDROCK`).
- **Localhost-only browser preview & MCP:** Both the preview proxy and the Browser Self-Review MCP server bind strictly to `127.0.0.1`, require a per-session random nonce / `Bearer` token, reject any URL outside `http://localhost` or `http://127.0.0.1`, and give previewed pages zero Tauri IPC access. In **Settings**, you can also set **Browser Self-Check Mode** to **Manual only** or **Off** if preferred.
- **Policy reminder:** Always review your company's internal dev-tool and AI usage policies before installing or running Code Deck on a corporate device.

## Model & Proxy Configuration

Code Deck respects your existing environment variables and local proxy configuration:

- `claude` CLI OAuth and proxy environment variables (`ANTHROPIC_BASE_URL`, etc.)
- `HARNESS_BASE_URL`
- `HARNESS_API_KEY_COMMAND`
- `HARNESS_TOKEN_REFRESH_COMMAND`
- `ANTHROPIC_API_KEY`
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
