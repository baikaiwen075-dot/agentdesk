# AGENTS.md — AgentDesk Engineering Contract

This repository implements **AgentDesk**, a local-first + hybrid-cloud AI coding control center for orchestrating multiple CLI agents (`antigravity-cli`, `claude-code`, `codex`, `gemini-cli`, `deepseek-harness`, `muse-code`, and future ACP providers) on **Windows (primary)** and **Ubuntu 24.04 LTS (cloud relay & optional worker)**.

Read `docs/ARCHITECTURE.md` before designing or editing any module.

## 1. Architecture & Dependency Boundaries

- **Monorepo**: `pnpm` workspace (`TypeScript` strict mode, Node.js `>= 22.19`, ESM `"type": "module"`).
- **Strict one-way dependencies**:
  - `packages/shared` has **zero** Node IO/FS/process dependencies (pure types, Zod schemas, constants, error classes).
  - `packages/git-worktree`, `packages/config-compiler`, `packages/acp-runtime`, `packages/relay-protocol` may depend only on `packages/shared` (and external npm packages).
  - `packages/core` coordinates domain state (SQLite/Drizzle, Orchestrator, Permission Gate, Cost Calculator) and may depend on `packages/shared`, `packages/git-worktree`, `packages/config-compiler`, `packages/acp-runtime`, `packages/relay-protocol`.
  - `apps/daemon`, `apps/relay`, `apps/web` are entrypoints/shells. Business logic must live in `packages/*`.
- **SQLite choice**: Prefer Node.js built-in `node:sqlite` (`DatabaseSync`, available natively in Node 22.19+/24 without native C++ node-gyp compilation failures on Windows & Linux ARM64!) with a thin typed repository layer, OR pure-JS fallback only if needed. Do NOT require Visual Studio Build Tools (`node-gyp`) to run `pnpm install` on Windows.

## 2. Windows-First Engineering Rules (Mandatory)

1. **No `shell: true` for spawning CLI agents**:
   - Never pass user prompts or arguments through `cmd.exe` (`shell: true`).
   - Resolve npm `.cmd` / `.ps1` shims to their underlying `.js` entry script and spawn directly via `process.execPath` (`node.exe`), or spawn native `.exe` binaries directly (e.g., `codex.exe`, `claude.exe`).
2. **UTF-8 everywhere**:
   - Always pass `PYTHONUTF8=1`, `FORCE_COLOR=0`, `NO_COLOR=1`, `LANG=en_US.UTF-8` when spawning child processes.
   - Parse NDJSON/JSON-RPC lines with `\r?\n` splitting and explicit UTF-8 decoding. Never crash the RPC parser on non-JSON `stderr` noise; route `stderr` to `diagnostic` events.
3. **Clean process tree teardown**:
   - Killing an agent session on Windows must terminate the full process tree (including descendant test runners/dev servers) using `taskkill /PID <pid> /T /F` fallback or Windows Job Objects, and retry worktree removal on transient `EBUSY`/`EPERM` locks.
4. **Zero-Admin Config Sync**:
   - Mount Skill directories into worktrees using Windows **Directory Junctions** (`fs.symlinkSync(src, dst, 'junction')` on `win32`, regular symlink on POSIX). Never require admin privileges or Developer Mode file symlinks.
   - Generate managed rule/MCP files per target format (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `.mcp.json`, `config.toml`, `.gemini/settings.json`, `cordis.patch.yml`, `muse/settings.json` with `"schema_version": 1`).
5. **Zero Git Pollution in Worktrees**:
   - Every generated config file or mounted skill directory projected into a worktree MUST be registered in that worktree's private git exclude file (resolve via `git rev-parse --git-path info/exclude`), NEVER by editing the target repository's `.gitignore`.
   - `git status --porcelain` in a freshly provisioned worktree must stay completely empty.
6. **Short Worktree Paths**:
   - Store managed worktrees under a short configurable root (default e.g. `<drive>:\ad-wt\<repo-slug>\<task-short-id>` on Windows) to avoid 260-char MAX_PATH errors.
7. **Privacy Policy Enforcement**:
   - Projects with `dataPolicy: 'private'` MUST reject dispatching tasks to providers/accounts marked `dataPolicy: 'training_allowed'`.

## 3. Code Quality & Verification

- Every package must have unit/integration tests using `vitest`.
- Before finishing any milestone, run and verify:
  - `pnpm typecheck`
  - `pnpm test`
  - `pnpm build`
- Never commit secrets, `.env`, or local SQLite databases.
- Keep commits and code clean, well-typed, readable, and idiomatic TypeScript.
