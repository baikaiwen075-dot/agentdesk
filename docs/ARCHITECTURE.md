# AgentDesk Architecture Blueprint (V0.1)

## Vision
AgentDesk is a local-first, hybrid-cloud AI coding control center. It manages heterogeneous AI coding CLIs (`antigravity-cli`, `claude-code`, `codex`, `gemini-cli`, `deepseek-harness`, `muse-code`, plus future ACP-compliant providers) through a unified **Daemon**, isolating parallel work via **Git Worktrees**, projecting unified **Skills / MCP / AGENTS.md** assets with zero Git pollution, enforcing **three-tier permission gates**, tracking **token usage & costs** (subscription vs. API), and enabling **remote mobile PWA approvals** through an Ubuntu 24.04 Oracle Cloud Relay published via Cloudflare Tunnel (recommended) or Caddy.

## Monorepo Layout
- `providers/*.yaml` — Declarative L1 ACP provider manifests (`antigravity-cli`, `claude-code`, `codex`, `gemini-cli`, `deepseek-harness`, `muse-code`).
- `packages/shared` — Pure TypeScript types, Zod schemas, constants, and protocol envelopes (zero IO).
- `packages/git-worktree` — Short-path Git Worktree manager, setup hooks, `.git/info/exclude` zero-pollution registration, unified diff & merge/cleanup.
- `packages/config-compiler` — Single-source-of-truth asset library (`rules`, `skills`, `mcps`, `profiles`) and per-provider compiler (Windows Junctions + format translation).
- `packages/acp-runtime` — Universal ACP JSON-RPC 2.0 over stdio client, Windows `.cmd`/`.ps1`-free spawner, process tree teardown, CLI `probe()`, and L1/L2/L3 adapter layer.
- `packages/relay-protocol` — Authenticated outbound WebSocket tunnel protocol between Local Windows Daemon, OCI Ubuntu 24 Relay, and Mobile PWA clients.
- `packages/core` — SQLite (`node:sqlite`) 7-table repository, Permission Gate, Cost Calculator, Orchestrator (Plan → Contract → Parallel Worktree Execute → Cross-Review).
- `apps/daemon` — Fastify HTTP + WebSocket API server and background engine (`127.0.0.1:4789` default).
- `apps/relay` — Lightweight Ubuntu 24.04 relay server hosting Mobile PWA static assets + authenticated WS bridge to Local Daemon.
- `apps/web` — Responsive React 19 + Vite + Tailwind v4 PWA serving both Desktop Mission Control (5 views: Mission Control, Plan Studio, Review & Merge, Asset Hub, Telemetry & Nodes) and Mobile 3-tab Approval/Monitor/Dispatch UI.
- `deploy/ubuntu24/` — [Ubuntu 24.04 deployment guide](../deploy/ubuntu24/README.md), systemd service, installer, Cloudflare Tunnel ingress example and optional Caddyfile.

## Core Milestones (V0.1)
- **M0**: Monorepo scaffold, `packages/shared` schemas/types, `providers/*.yaml`, CI workflow.
- **M1**: `packages/git-worktree` + `packages/config-compiler` with Windows Junction & zero-Git-pollution integration tests.
- **M2**: `packages/acp-runtime` + `PermissionGate` + `MockAcpAgent` integration tests + real local CLI probing (`codex`, `claude`).
- **M3**: `packages/core` (SQLite 7 tables, Cost Calculator, Orchestrator) + `apps/daemon` HTTP/WS server.
- **M4**: `apps/web` Desktop 5-view Mission Control + Mobile 3-tab responsive PWA.
- **M5**: `packages/relay-protocol` + `apps/relay` + `deploy/ubuntu24/` (Cloudflare Tunnel or Caddy HTTPS) + end-to-end verification.
