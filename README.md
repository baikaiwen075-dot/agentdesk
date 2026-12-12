# AgentDesk

AgentDesk is a Windows-first, local-first control center for AI coding CLIs. Its daemon gives each task a Git worktree, projects rules and skills into it, and routes agent actions through a permission gate. An Ubuntu 24.04 LTS relay connects mobile clients to the local daemon for approvals and monitoring. The Ubuntu node can also serve as a worker.

**Milestone 0** defines the workspace, shared domain contracts, provider manifests, and CI. The daemon, relay, and web UI are planned in later milestones. [Architecture and roadmap](docs/ARCHITECTURE.md)

## Workspace

| Location | Responsibility |
| --- | --- |
| `packages/shared` | Pure ESM types, Zod schemas, policy checks, and typed errors. Both nodes use the same versioned relay messages. |
| `providers/*.yaml` | Declarative ACP launch commands, headless alternatives, configuration targets, and account defaults. |
| `packages/*` (planned) | Worktree isolation, config compilation, ACP over stdio, relay protocol, and SQLite-backed orchestration. |
| `apps/*` (planned) | Windows daemon on port 4789, Ubuntu relay on port 4790, and a desktop/mobile web client. |

## Providers

| Provider ID | L1 ACP executable | Rules file | MCP format |
| --- | --- | --- | --- |
| `claude-code` | `claude-agent-acp` | `CLAUDE.md` | `claude-json` |
| `codex` | `codex-acp` | `AGENTS.md` | `codex-toml` |
| `gemini-cli` | `gemini --acp` | `GEMINI.md` | `gemini-json` |
| `deepseek-harness` | `dsh --profile acp` | `AGENTS.md` | `dsh-cordis-yaml` |
| `muse-code` | `muse-code-acp` | `AGENTS.md` | `muse-json` |

Add an ACP provider with a uniquely named manifest in `providers/`. Commands and arguments are separate fields. The headless command receives the prompt as one final argument. MCP stdio servers declare an explicit environment map. Secret values use references such as `${secret:API_KEY}`.

Billing and privacy defaults describe the selected account profile. Set the Muse Contributor account override to `training_allowed`. The shared privacy check rejects dispatch from a `private` project if either the provider or the account permits training.

## Development

Use Node.js 22.19+ and pnpm 12.29.0. From the repository root, run

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm build
```

`pnpm test:watch` reruns the schema and manifest tests as files change. CI runs the same checks on Windows and Ubuntu with Node.js 22 and 24.

## 中文简介

AgentDesk 是一个以 Windows 本地守护进程为核心的多智能体编程控制台。每个任务在独立的 Git 工作树中运行，Ubuntu 24.04 节点可中继手机端审批请求，也可承担执行任务。M0 提供共享类型、Zod 校验、五个 ACP 提供方清单和跨平台 CI。开发命令见上文。
