# AgentDesk Architecture Blueprint (V0.6)

## Vision
AgentDesk is a local-first, hybrid-cloud AI coding control center. It manages heterogeneous AI coding CLIs (`antigravity-cli`, `claude-code`, `codex`, `gemini-cli`, `deepseek-harness`, `muse-code`, plus future ACP-compliant providers) through a unified **Daemon**, isolating parallel work via **Git Worktrees**, projecting unified **Skills / MCP / AGENTS.md** assets with zero Git pollution, enforcing **three-tier permission gates**, tracking **token usage & costs** (subscription vs. API), and enabling **remote mobile PWA approvals** through an Ubuntu 24.04 Oracle Cloud Relay published via Cloudflare Tunnel (recommended) or Caddy.

## V0.6 control, execution and memory

**Single control daemon.** The relay routes clients to `RELAY_PRIMARY_NODE_ID`. That daemon owns SQLite, permissions, scheduling and task state. The other node, identified by `peerNodeId`, can execute tasks. The web console uses `/api/v1/health` to identify the primary. A worker going offline changes its availability without disconnecting the console.

| Control host | Ubuntu setup after Relay | Windows desktop mode |
| --- | --- | --- |
| Windows `local-win` (default) | Optional `install-worker.sh` for OCI compute | `AGENTDESK_MODE=local` or omitted, daemon on `127.0.0.1:4789` |
| OCI `oci-phoenix` (24/7) | `install-cloud-control.sh` installs `agentdesk-daemon.service` | `AGENTDESK_MODE=cloud-worker`, Windows worker and remote console |

**Cloud control.** Follow the [deployment guide](../deploy/ubuntu24/README.md) during idle time. Cloud state starts in `/var/lib/agentdesk` without migrating the Windows database. The desktop reads `%USERPROFILE%\.agentdesk\relay.env`, runs the worker under `worker/` with `AGENTDESK_WORKER_TOKEN` or the previous `AGENTDESK_RELAY_TOKEN`, and uses `AGENTDESK_CLIENT_TOKEN` for the console and tray watcher. Bearer headers are scoped to the relay API and `/ws`. Optional Cloudflare Access headers also cover same-origin static files and the worker tunnel. Mobile access and cloud jobs continue when the PC is off.

**Execution.** Dispatch can override a project's default node. Git merges update the execution host's repository. The compatibility field `cloudRepoPath` always names the worker repository. Windows-only projects use a control-side placeholder under `/var/lib/agentdesk/remote-repos/` with `initGit=false`. Folder tasks return artifacts for archival on the primary. Worker dispatch transfers task context, required role assets and MCP secrets.

**SQLite FTS5 long-term memory.** The control plane indexes titles, content and tags using normalized CJK bigrams and single characters alongside English words and identifier components. Eligible tasks, reviews, artifact summaries and briefings are ingested automatically. Global briefings contribute aggregate counts only. Backfill skips existing records. The Star-Dome Memory Vault combines separate project and global searches, supports manual edits and archiving, and previews the exact recall block without incrementing counters.

**Recall boundary.** Before ranking, recall excludes archived entries and other projects. A project may include shared entries, and unscoped recall is global-only. Department filters allow that department and unassigned entries. Pinned entries precede BM25 matches. The daemon prepends bounded, escaped excerpts in an `<agentdesk_memory>` block to the prompt sent to the selected executor, including remote workers. Project `memoryEnabled: false` disables automatic ingestion and injection. Dispatch `useMemory: false` skips injection only.

## Monorepo Layout
- `providers/*.yaml` — Declarative L1 ACP provider manifests (`antigravity-cli`, `claude-code`, `codex`, `gemini-cli`, `deepseek-harness`, `muse-code`).
- `packages/shared` — Pure TypeScript types, Zod schemas, constants, and protocol envelopes (zero IO).
- `packages/git-worktree` — Short-path Git Worktree manager, setup hooks, `.git/info/exclude` zero-pollution registration, unified diff & merge/cleanup.
- `packages/config-compiler` — Single-source-of-truth asset library (`rules`, `skills`, `mcps`, `profiles`) and per-provider compiler (Windows Junctions + format translation).
- `packages/acp-runtime` — Universal ACP JSON-RPC 2.0 over stdio client, Windows `.cmd`/`.ps1`-free spawner, process tree teardown, CLI `probe()`, and L1/L2/L3 adapter layer.
- `packages/relay-protocol` — Authenticated WebSocket tunnel protocol between the control daemon, worker, OCI Relay and clients.
- `packages/core` — SQLite (`node:sqlite`) repository, FTS5 memory, worker execution, Permission Gate, Cost Calculator, Orchestrator (Plan → Contract → Parallel Worktree Execute → Cross-Review).
- `apps/daemon` — Fastify HTTP + WebSocket API server and background engine (`127.0.0.1:4789` default).
- `apps/desktop` — Electron shell running either the Windows daemon or worker and monitoring approvals in the system tray.
- `apps/relay` — Ubuntu 24.04 Multi-Node Relay Hub serving the PWA and routing authenticated traffic between clients, the daemon and the worker.
- `apps/web` — Responsive React 19 + Vite + Tailwind v4 PWA with eight Star-Dome desktop views and mobile Cockpit, approvals, tasks, dispatch and MCP tabs.
- `deploy/ubuntu24/` — [Ubuntu 24.04 deployment guide](../deploy/ubuntu24/README.md), systemd service, installer, Cloudflare Tunnel ingress example and optional Caddyfile.

## Core Milestones (V0.1)
- **M0**: Monorepo scaffold, `packages/shared` schemas/types, `providers/*.yaml`, CI workflow.
- **M1**: `packages/git-worktree` + `packages/config-compiler` with Windows Junction & zero-Git-pollution integration tests.
- **M2**: `packages/acp-runtime` + `PermissionGate` + `MockAcpAgent` integration tests + real local CLI probing (`codex`, `claude`).
- **M3**: `packages/core` (SQLite 7 tables, Cost Calculator, Orchestrator) + `apps/daemon` HTTP/WS server.
- **M4**: `apps/web` Desktop 5-view Mission Control + Mobile 3-tab responsive PWA.
- **M5**: `packages/relay-protocol` + `apps/relay` + `deploy/ubuntu24/` (Cloudflare Tunnel or Caddy HTTPS) + end-to-end verification.
