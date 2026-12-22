import {
  DEPARTMENT_LABELS, type DepartmentId, type McpServerConfig, type RoleProfile, type RuleAsset, type WorkspaceMode,
} from './schemas.js';

const remote = (id: string, url: string): McpServerConfig => ({ id, transport: 'streamable_http', url });
const local = (id: string, pkg: string): McpServerConfig =>
  ({ id, transport: 'stdio', command: 'npx', args: ['-y', pkg], env: {} });

export const DEPARTMENT_MCPS = {
  context7: remote('context7', 'https://mcp.context7.com/mcp'),
  deepwiki: remote('deepwiki', 'https://mcp.deepwiki.com/mcp'),
  'cloudflare-docs': remote('cloudflare-docs', 'https://docs.mcp.cloudflare.com/mcp'),
  playwright: local('playwright', '@playwright/mcp@latest'),
  'sequential-thinking': local('sequential-thinking', '@modelcontextprotocol/server-sequential-thinking'),
  memory: local('memory', '@modelcontextprotocol/server-memory'),
};

export interface DepartmentPack {
  id: DepartmentId;
  name: string;
  pipelineCode: string;
  pipelineName: string;
  priority: 'P0' | 'P1';
  recommendedWorkspaceMode: WorkspaceMode;
  summary: string;
  rule: RuleAsset;
  mcpIds: (keyof typeof DEPARTMENT_MCPS)[];
  optionalMcpIds: (keyof typeof DEPARTMENT_MCPS)[];
  mcps: McpServerConfig[];
  profile: RoleProfile;
  taskTemplates: { title: string; prompt: string }[];
}

function pack(
  id: DepartmentId, pipelineCode: string, pipelineName: string, priority: 'P0' | 'P1',
  recommendedWorkspaceMode: WorkspaceMode, summary: string,
  standard: string, content: string, mcpIds: DepartmentPack['mcpIds'], optionalMcpIds: DepartmentPack['optionalMcpIds'],
  taskTemplates: DepartmentPack['taskTemplates'],
): DepartmentPack {
  const name = DEPARTMENT_LABELS[id];
  const rule = { id: 'dept-' + id + '-rule', name: name + ' · ' + standard, content };
  return {
    id, name, pipelineCode, pipelineName, priority, recommendedWorkspaceMode, summary, rule, mcpIds, optionalMcpIds,
    mcps: mcpIds.map(key => DEPARTMENT_MCPS[key]),
    profile: {
      id: 'dept-' + id + '-profile', name: name + '标准角色包', ruleIds: [rule.id], skillIds: [], mcpServerIds: mcpIds,
      permissionPolicy: { low: 'allow', medium: 'ask', high: 'deny' },
    },
    taskTemplates,
  };
}

export const DEPARTMENT_PACKS: readonly DepartmentPack[] = [
  pack('software', '01', '软件研发生产线', 'P0', 'git_worktree', '需求分析 → 分支隔离开发 → 自动测试 → 异构交叉审阅 → GitHub 合并部署闭环',
    '工程质量规范', '先阅读项目约定与相关代码。坚持严格类型，复用已有接口，将变更限制在任务范围。为正常路径和失败边界补回归测试，运行类型检查、测试与构建。检查输入校验、权限、依赖和密钥泄露风险。逐项报告变更、验证证据和未验证项。',
    ['context7', 'deepwiki'], ['sequential-thinking'], [
      { title: '功能模块开发与单测闭环', prompt: '目标功能与验收标准（请补充）。先定位相关模块和既有测试，明确输入输出与异常边界，最小范围实现功能并补齐单测。运行回归测试、类型检查及构建，汇报实际结果与风险。' },
      { title: '代码库架构与安全隐患巡检', prompt: '只读梳理依赖方向、数据流、信任边界与敏感配置处理。按影响和发生条件分级列出风险，给出文件行号、判断依据、修复建议和回归检查清单。将报告保存为 architecture-review.md。' },
    ]),
  pack('intelligence', '02', '情报研究生产线', 'P0', 'folder_artifacts', '定时收集 AI/GitHub/市场动态 → 交叉验证 → 价值排序 → 归档并自动推送 Telegram',
    '深度调研规范', '如有 references/，先阅读相关资料。优先查证一手来源，关键事实用独立来源交叉验证，标注链接、日期、统计口径与不确定性。区分事实与推断，无法核实的内容明确留空。在当前工作区保存中文 Markdown（.md），包含执行摘要、对比表、机会与风险、可执行的下一步。',
    ['deepwiki', 'cloudflare-docs'], ['playwright'], [
      { title: '海外小游戏平台（Poki / CrazyGames / Itch.io）热门品类、开发者政策与变现调研', prompt: '调研 Poki、CrazyGames、Itch.io。用有日期和来源的样本对比热门品类、发布门槛、独家条款、广告与收入分成，标明未知项。给出独立开发者选型矩阵与首周实验计划，写入 mini-game-market-report.md。' },
      { title: 'AI 与 GitHub 热门开源趋势调研简报', prompt: '按本次调研日期整理最近 24 小时 AI 动态与 GitHub 热门开源项目，核对发布页、许可证、活跃度和适用场景。按价值排序，附来源、风险与可复现实验，写入 tech-intelligence-brief.md。' },
    ]),
  pack('learning', '05', '学习与个人事务生产线', 'P1', 'folder_artifacts', '收集学习资料与通知 → 知识整理 → 考点手册与练习生成 → 每日复盘总结',
    '理工助教规范', '先扫描 references/ 的课程讲义与示例代码，标明教材出处，提炼核心概念、时间和空间复杂度、边界与常见误区。围绕 Java 和数据结构设计分级原创练习，逐步讲解解法，配套独立交互 HTML 自测卡。仅供学习辅助与复习，严禁代答计分考试或代交作业。',
    ['context7'], ['sequential-thinking'], [
      { title: 'Java / 数据结构核心考点提炼与分级模拟复习卷', prompt: '依据 references/ 讲义与代码整理 Java / 数据结构考点、复杂度和易错点，给出基础、进阶、挑战三档原创模拟题与分步解析，写入 study-guide.md。制作可离线答题、判分、重试的 quiz-cards.html。仅作复习，禁止代答计分考试。' },
      { title: '错题根因复盘与举一反三专项训练册', prompt: '按 references/ 中的历史错题归类知识盲点，逐题说明误区、反例和推导，设计由浅入深的原创变式题与独立答案区，输出 mistake-review.md。仅作复习，不代答计分考试。' },
    ]),
  pack('content', '04', '自媒体生产线', 'P1', 'folder_artifacts', '热点分析 → 创意生成 → 交互作品/多平台图文脚本制作 → 人工审批发布',
    '创意作品与脚本规范', '用 HTML5、SVG 或 Canvas 制作原创、响应式、零外部资源的单文件交互作品，适配键盘、触控和减少动态效果偏好。用 Markdown 起草小红书图文、抖音分镜与 X 文案，标注素材授权与待核查项。只生成草稿，必须经人工审阅后发布，禁止自动发布。',
    [], ['playwright', 'sequential-thinking'], [
      { title: '百万点赞级单文件交互动效作品创作（如鹈鹕骑车风格 · 推荐多模型赛马）', prompt: '以鹈鹕骑车为灵感，设计具有原创角色、自然物理节奏和惊喜互动的流畅动效。输出零外部依赖、可离线运行的 interactive-showcase.html，支持触摸、键盘、暂停与重播。在 creative-notes.md 说明创意、操作和桌面与手机验证结果。仅交付草稿。' },
      { title: '爆款选题多平台（小红书图文 + 抖音分镜 + X）发布草稿包', prompt: '围绕 references/ 提供的主题和目标受众，拟三组开场并说明取舍，分别写小红书图文、带时长和镜头提示的抖音分镜、X 短文。附事实与授权核查清单，保存到 social-content-pack.md，等待人工审阅，禁止发布。' },
    ]),
  pack('operations', '03', '基础设施运维生产线', 'P1', 'folder_artifacts', '检查甲骨文云 oci-phoenix、站点与 systemd 服务 → 故障分析 → 安全修复 → 自动汇报 Telegram',
    '云端运维安全规范', '优先执行只读健康探针（CPU、内存、磁盘、systemd 状态、端口监听、TLS 与外网可达性）。严禁读取或泄露私钥、凭证文件、环境变量中的敏感令牌；严禁执行破坏性清理或未经授权的防火墙变更。按严重度分级输出中文巡检报告 ops-report.md，明确根因、已确认状态与最小修复方案。',
    ['cloudflare-docs'], ['sequential-thinking'], [
      { title: '甲骨文云 oci-phoenix 与站点健康巡检', prompt: '检查当前主机的 CPU、内存、磁盘占用、agentdesk-relay 与 agentdesk-daemon 等关键 systemd 服务运行状态及本地健康探针，排查近期错误日志与潜在风险。给出可执行加固与处理建议，写入 ops-health-report.md。' },
      { title: 'systemd 服务异常与安全修复报告', prompt: '收集近期服务重启、超时或报错日志，定位直接根因与触发条件；在只读核查前提下给出安全范围内的分步恢复命令、回滚方案与监控预防建议，输出 ops-incident-report.md。' },
    ]),
];
