import { Prisma, type ChatPrismaClient, type MessageCardData } from '../../packages/db/src/index';

/**
 * Sanitized multi-day channel fixture derived from the production `#bubai`
 * channel structure where clicking Retry on a 51.4-hour-old timed-out turn
 * triggered an immediate 7-second `等待回复超时` expiration.
 *
 * All identifiers, usernames, IPs, paths, and business details have been
 * replaced with synthetic placeholders while preserving:
 * - Multi-day relative timeline offsets (-4.7d, -2.75d, -51.4h)
 * - Out-of-order concurrent message completion timestamps
 * - Threaded conversation replies (10 replies on an earlier root)
 * - Long structured Markdown replies that fold behind "Show more"
 * - The exact 51.4h-old server-reaped 7-tool timed-out card + trigger message
 */
export interface SanitizedSeedMessage {
  key: string;
  role: 'human' | 'agent';
  offsetBeforeTriggerMin: number;
  durationSec?: number;
  triggerKey?: string;
  threadReplyCount?: number;
  content: string;
}

export const SANITIZED_RETRY_GAP_MS = Math.round(51.4 * 60 * 60_000);

const LONG_ARCHITECTURE_PLAN_MD = [
  '### 核心结论',
  '',
  '要解决「对话流里产出的静态文件无法一键预览」，核心需要同时打通两层能力：',
  '',
  '1. **隔离静态预览域**：为防主站同源脚本风险，普通附件维持安全下载头，而经过显式授权的静态产物通过独立预览域提供只读渲染与严格目录边界校验。',
  '2. **受控声明式目录白名单**：仅允许访问显式配置的隔离输出目录与当前工作区子路径，统一做 `realpath` 归一化、符号链接穿透拦截与隐藏敏感文件黑名单拦截。',
  '',
  '### 一、边界与安全约束',
  '',
  '- 严禁读取 `~/.ssh`、`.env`、系统凭证目录或工作区外部任意绝对路径。',
  '- 所有预览链接绑定租户与频道作用域，失效或移除成员后立即返回 `403`。',
  '- 默认不自动放开宿主机目录，仅在工作坊启用插件并配置根目录后生效。',
  '',
  '### 二、接口与协议分层',
  '',
  '- **阶段 1（预览链路）**：建立隔离静态网关、签名校验与统一前端预览弹窗（支持桌面与移动端）。',
  '- **阶段 2（工作坊配置）**：新增 `demo.static-serve` 插件配置抽屉、健康探测与 Bot 侧命令封装。',
  '- **阶段 3（对抗性回归）**：补齐路径穿越、符号链接逃逸、跨租户越权及超大目录列举反例测试。',
  '',
  '### 三、验收基线',
  '',
  '- 单测、真实 PGlite 集成测试、真实浏览器预览交互与无障碍扫描全部通过。',
  '- 主工作区零污染，变更集中在隔离 worktree 并经过完整 `check:ship` 门禁。',
].join('\n');

const LONG_UI_PLAN_MD = [
  '已完成落盘文档 **`docs/demo-static-serve-plan.md`**（89 非空行，已纳入拍板的单子域名预览域与双默认目录安全边界），并完成了全量界面规划与门禁体检（0 error / 0 warning）。',
  '',
  '### 一、界面规划摘要（4 个触点，零新一级页面）',
  '',
  '> 设计原则：`Operate`（对话流卡片 / 插件抽屉 / Bot 详情）重克制与扫描效率，`Read`（预览弹窗）重内容沉浸与清晰退出。',
  '',
  '#### 1. 对话流交付物卡片',
  '- 保留现有紧凑文件行结构，对可预览 HTML / SVG / 图表产物在行尾提供单一 `Preview` 入口，避免堆砌多个竞争主按钮。',
  '- 移动端与桌面端共享统一点击热区与键盘可达焦点环。',
  '',
  '#### 2. 统一预览弹窗',
  '- 顶栏仅保留文件名、尺寸摘要、铺满全页切换与关闭按钮；支持 `Escape` 一键退出与无障碍标题绑定。',
  '',
  '#### 3. 工作坊配置抽屉',
  '- 使用标准分组行展示根目录列表、访问范围开关与自动预览策略，折叠高级参数，默认配置开箱即用。',
  '',
  '#### 4. Bot 详情入口',
  '- 不增新 Tab，在 `Overview → Runtime` 的 `Working directory` 下增加 1 行状态摘要与快捷跳转按钮。',
  '',
  '### 二、防自嗨验真',
  '- **真痛点 / 反膨胀**：收口隔离预览域、安全白名单与 4 触点极简 UI 至单篇短文档，未增常驻 Bot 或多余流程税。',
  '- **真外部路径 + 反例**：已实跑静态门禁并验证超长文档告警拦截后精简通过。',
  '- **产品去仪式感**：砍掉独立文件管理页与空壳向导，1 次点击直达交付物。',
  '',
  '请确认以上界面规划是否满意；拍板后立即进入隔离 worktree 开发并交付验收录屏。',
].join('\n');

export const SANITIZED_HISTORY_MESSAGES: readonly SanitizedSeedMessage[] = [
  {
    key: 'h0',
    role: 'human',
    offsetBeforeTriggerMin: 6760,
    content: '@Lead Bot commit push main',
  },
  {
    key: 'h1',
    role: 'human',
    offsetBeforeTriggerMin: 6758,
    threadReplyCount: 10,
    content: '@Lead Bot 首页选择接入方式也调整一下，Self-host 与 Team Plan Waitlist 一起规划一下',
  },
  {
    key: 'a0',
    role: 'agent',
    offsetBeforeTriggerMin: 6760,
    durationSec: 166,
    triggerKey: 'h0',
    content:
      '已无冲突变基并推送至 **`origin/main`**（`a1b2c3d` — `feat(quotas): add workspace quota enforcement`），本地临时 worktree 与分支已清理。',
  },
  {
    key: 'h2',
    role: 'human',
    offsetBeforeTriggerMin: 3971,
    content: '@Lead Bot 上次团队角色精简方案是放在哪个频道讨论的，能定位一下吗？',
  },
  {
    key: 'a2',
    role: 'agent',
    offsetBeforeTriggerMin: 3971,
    durationSec: 190,
    triggerKey: 'h2',
    content:
      '已定位，是在 **`#project-adapters`** 频道讨论后收敛为 3 核心角色（`leader` / `dev` / `test`），旧文档已归档至 `docs/archive/`。',
  },
  {
    key: 'h3',
    role: 'human',
    offsetBeforeTriggerMin: 3964,
    content: '@Lead Bot staging 环境里的团队配置和提示词也同步对齐一下',
  },
  {
    key: 'a3',
    role: 'agent',
    offsetBeforeTriggerMin: 3964,
    durationSec: 407,
    triggerKey: 'h3',
    content: [
      '### Staging 环境团队对齐结果',
      '',
      '> 已完成 staging 环境（`192.0.2.10:4000`）3 角色精简与提示词漂移修复。',
      '',
      '- 移除冗余常驻角色并保留核心 `leader` / `dev` / `test` 协作链路。',
      '- 执行 `ops-sync-team.mjs --apply` 校验零漂移，全部在线健康检查通过。',
    ].join('\n'),
  },
  {
    key: 'h4',
    role: 'human',
    offsetBeforeTriggerMin: 3944,
    content: '@Lead Bot 同步',
  },
  {
    key: 'a4',
    role: 'agent',
    offsetBeforeTriggerMin: 3944,
    durationSec: 37,
    triggerKey: 'h4',
    content: '已完成线上与 staging 配置文件双向核对，当前均实现零漂移。',
  },
  {
    key: 'h5',
    role: 'human',
    offsetBeforeTriggerMin: 112,
    content:
      '@Lead Bot 规划一个方案，工作坊里增加静态文件预览插件，解决对话流中生成的 HTML/报表文件无法直接在线打开的问题。',
  },
  {
    key: 'a5',
    role: 'agent',
    offsetBeforeTriggerMin: 112,
    durationSec: 308,
    triggerKey: 'h5',
    content: LONG_ARCHITECTURE_PLAN_MD,
  },
  {
    key: 'h6',
    role: 'human',
    offsetBeforeTriggerMin: 104,
    content: '@Lead Bot 1. 落文档；2. 先上单子域名；3. 默认开放隔离输出目录与工作区；顺便完成界面规划。',
  },
  {
    key: 'a6',
    role: 'agent',
    offsetBeforeTriggerMin: 104,
    durationSec: 258,
    triggerKey: 'h6',
    content: LONG_UI_PLAN_MD,
  },
];

export interface SeededRetryChannel {
  triggerMessageId: string;
  timedOutMessageId: string;
  longPlanningMessageId: string;
  threadedRootId: string;
  triggerCreatedAt: Date;
}

export async function seedSanitizedRetryChannel(
  prisma: ChatPrismaClient,
  params: {
    channelId: string;
    humanUserId: string;
    agentId: string;
    agentName: string;
    nowMs?: number;
  },
): Promise<SeededRetryChannel> {
  const nowMs = params.nowMs ?? Date.now();
  const triggerCreatedMs = nowMs - SANITIZED_RETRY_GAP_MS;
  const idsByKey = new Map<string, string>();

  for (const item of SANITIZED_HISTORY_MESSAGES) {
    const createdAt = new Date(triggerCreatedMs - item.offsetBeforeTriggerMin * 60_000);
    const finishedAt =
      item.role === 'agent' && item.durationSec !== undefined
        ? createdAt.getTime() + item.durationSec * 1_000
        : undefined;
    const triggerMessageId = item.triggerKey ? idsByKey.get(item.triggerKey) : undefined;
    const card: MessageCardData | undefined =
      item.role === 'agent'
        ? {
            title: params.agentName,
            status: 'completed',
            ...(triggerMessageId ? { triggerMessageId } : {}),
            startedAt: createdAt.getTime(),
            finishedAt: finishedAt ?? createdAt.getTime() + 5_000,
            summary: 'Agent turn completed (gateway)',
          }
        : undefined;

    const row = await prisma.message.create({
      data: {
        channelId: params.channelId,
        senderUserId: item.role === 'human' ? params.humanUserId : null,
        senderAgentId: item.role === 'agent' ? params.agentId : null,
        content: item.content,
        createdAt,
        updatedAt: finishedAt ? new Date(finishedAt) : createdAt,
        ...(card ? { card: card as unknown as Prisma.InputJsonValue } : {}),
      },
    });
    idsByKey.set(item.key, row.id);

    if (item.threadReplyCount && item.threadReplyCount > 0) {
      for (let replyIndex = 0; replyIndex < item.threadReplyCount; replyIndex += 1) {
        const replyAt = new Date(createdAt.getTime() + (replyIndex + 1) * 45_000);
        await prisma.message.create({
          data: {
            channelId: params.channelId,
            threadId: row.id,
            senderUserId: replyIndex % 2 === 0 ? params.humanUserId : null,
            senderAgentId: replyIndex % 2 === 1 ? params.agentId : null,
            content:
              replyIndex % 2 === 0
                ? `子线程补充说明 #${replyIndex + 1}：核对接入卡片文案与层级。`
                : `已记录子线程反馈 #${replyIndex + 1}，同步更新到界面方案。`,
            createdAt: replyAt,
            updatedAt: replyAt,
          },
        });
      }
    }
  }

  const triggerCreatedAt = new Date(triggerCreatedMs);
  const triggerMsg = await prisma.message.create({
    data: {
      channelId: params.channelId,
      senderUserId: params.humanUserId,
      content: `@${params.agentName} 确认；\n\n最后给我验收录屏`,
      createdAt: triggerCreatedAt,
      updatedAt: triggerCreatedAt,
    },
  });

  // Exact shape of the 51.4-hour-old server-reaped timed-out agent turn
  // (created 51.4h ago, 7 progress steps, `等待回复超时`).
  const timedOutCreatedAt = new Date(triggerCreatedMs + 60);
  const timedOutCard: MessageCardData = {
    title: params.agentName,
    status: 'timeout',
    triggerMessageId: triggerMsg.id,
    startedAt: timedOutCreatedAt.getTime(),
    finishedAt: timedOutCreatedAt.getTime() + 7_000,
    summary: '等待回复超时',
    timedOutBy: 'server',
    progress: {
      toolCount: 7,
      steps: [
        { id: 's1', kind: 'read', label: 'PROJECT_CONTEXT.md', status: 'done' },
        { id: 's2', kind: 'read', label: 'leader.md', status: 'done' },
        { id: 's3', kind: 'read', label: 'demo-static-serve-plan.md', status: 'done' },
        { id: 's4', kind: 'shell', label: 'git status && git worktree list', status: 'done' },
        { id: 's5', kind: 'shell', label: 'Inspect static serve routes', status: 'done' },
        { id: 's6', kind: 'shell', label: 'Run API integration tests', status: 'done' },
        { id: 's7', kind: 'shell', label: 'Prepare preview verification', status: 'failed' },
      ],
      updatedAt: timedOutCreatedAt.getTime() + 7_000,
    },
  };

  const timedOutMsg = await prisma.message.create({
    data: {
      channelId: params.channelId,
      senderAgentId: params.agentId,
      content: '等待回复超时',
      createdAt: timedOutCreatedAt,
      updatedAt: new Date(timedOutCreatedAt.getTime() + 7_000),
      card: timedOutCard as unknown as Prisma.InputJsonValue,
    },
  });

  return {
    triggerMessageId: triggerMsg.id,
    timedOutMessageId: timedOutMsg.id,
    longPlanningMessageId: idsByKey.get('a6')!,
    threadedRootId: idsByKey.get('h1')!,
    triggerCreatedAt,
  };
}
