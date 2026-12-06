import type { WorkshopPluginManifest } from './types.js';

export const BUILTIN_WORKSHOP_PLUGINS: readonly WorkshopPluginManifest[] = [
  {
    id: 'bub.dreamina-cli',
    version: '1.0.0',
    kind: 'bot-template',
    category: 'creative',
    name: '即梦创作助手 (Dreamina CLI)',
    tagline: '在频道中用自然语言调用 dreamina-canvas 生成图片、视频与配音',
    description:
      '基于 Driver × Hydration Spec，用本机已登录的 Codex / Claude / Antigravity 驱动 dreamina-canvas CLI 完成图文、视频与音频创作，产物自动上传至频道。',
    icon: { type: 'emoji', value: '🎨', background: '#8E4EC6', glyph: 'palette', tone: 'purple' },
    author: { name: 'BubAI Official' },
    source: { type: 'builtin' },
    permissions: ['bot:provision', 'media:upload', 'local:exec'],
    configSchema: {
      type: 'object',
      required: ['displayName', 'driver', 'workingDir'],
      properties: {
        displayName: { type: 'string', title: 'Bot 名称', default: '即梦创作助手', 'x-group': 'basic' },
        driver: {
          type: 'string',
          title: '驱动大脑 (Driver)',
          enum: ['codex', 'claude', 'antigravity', 'opencode', 'pi'],
          default: 'codex',
          'x-group': 'basic',
        },
        workingDir: {
          type: 'string',
          title: '工作目录',
          default: '~/dreamina-workspace',
          'x-group': 'advanced',
        },
        defaultAspectRatio: {
          type: 'string',
          title: '默认画幅比例',
          enum: ['16:9', '9:16', '1:1', '4:3'],
          default: '16:9',
          'x-group': 'advanced',
        },
        confirmCredits: {
          type: 'boolean',
          title: '消耗积分前先询问确认',
          default: true,
          'x-group': 'advanced',
        },
      },
    },
    onboarding: {
      examples: [
        {
          label: '画一张赛博朋克雨夜东京海报',
          prompt: '画一张 16:9 赛博朋克雨夜东京街头海报，霓虹倒影与电影质感',
        },
        {
          label: '生成一段 5 秒产品展示视频',
          prompt: '帮我生成一段 5 秒极简白色陶瓷咖啡杯旋转特写视频，柔和自然光',
        },
        {
          label: '为一段旁白生成配音',
          prompt: '帮我为这句话生成自然温暖的中文配音：今天我们一起把灵感变成现实。',
        },
      ],
    },
    spec: {
      recommendedDrivers: ['codex', 'claude', 'antigravity'],
      hydration: {
        bin: 'dreamina-canvas',
        skills: ['builtin:dreamina-canvas-cli'],
        instructionsTemplate:
          '你是即梦多媒体创作助手，优先使用 dreamina-canvas CLI 完成文生图、图生图、视频与音频创作。默认画幅：{{config.defaultAspectRatio}}。生成完成后将最终产物下载到 $BUBAI_OUTPUT_DIR 以便直接回传频道。',
      },
      defaults: {
        displayName: '即梦创作助手',
        description: '基于 dreamina-canvas CLI 的图文/视频/音频创作 Bot',
        timeoutMs: 600_000,
        capabilities: ['progress_steps', 'async_push', 'media_output'],
      },
      preflight: [
        {
          id: 'bin-dreamina',
          label: '检查 dreamina-canvas CLI',
          check: {
            type: 'binary',
            bin: 'dreamina-canvas',
            installHint: '请先安装 dreamina-canvas CLI 并确保在 PATH 中可用',
          },
        },
        {
          id: 'auth-dreamina',
          label: '检查即梦登录状态',
          check: {
            type: 'command',
            cmd: 'dreamina-canvas whoami',
            expectExitCode: 0,
            fixHint: '请在终端运行 dreamina-canvas login 完成登录',
          },
        },
      ],
    },
  },
  {
    id: 'bub.libtv-cli',
    version: '1.0.0',
    kind: 'bot-template',
    category: 'creative',
    name: 'LibTV 创作助手 (LibTV CLI)',
    tagline: '调用本机 libtv CLI 完成视频/图片创作并自动回传频道',
    description:
      '通过声明式 Hydration 模板将 libtv CLI 封装为协作 Bot，支持团队在频道中直接下发创作任务并跟踪渲染进度。',
    icon: { type: 'emoji', value: '🎬', background: '#EC4899', glyph: 'video', tone: 'amber' },
    author: { name: 'BubAI Official' },
    source: { type: 'builtin' },
    permissions: ['bot:provision', 'media:upload', 'local:exec'],
    configSchema: {
      type: 'object',
      required: ['displayName', 'driver', 'workingDir'],
      properties: {
        displayName: { type: 'string', title: 'Bot 名称', default: 'LibTV 创作助手', 'x-group': 'basic' },
        driver: {
          type: 'string',
          title: '驱动大脑 (Driver)',
          enum: ['codex', 'claude', 'antigravity', 'opencode', 'pi'],
          default: 'codex',
          'x-group': 'basic',
        },
        workingDir: {
          type: 'string',
          title: '工作目录',
          default: '~/libtv-workspace',
          'x-group': 'advanced',
        },
        defaultResolution: {
          type: 'string',
          title: '默认分辨率',
          enum: ['1080p', '720p', '4k'],
          default: '1080p',
          'x-group': 'advanced',
        },
      },
    },
    onboarding: {
      examples: [
        {
          label: '生成 10 秒产品亮点短片',
          prompt: '帮我用 libtv 生成一条 10 秒新品发布预告短片，节奏轻快、1080p 横屏',
        },
        {
          label: '制作一组封面视觉图',
          prompt: '帮我生成 3 张极简科技风格的播客封面图，方便挑选',
        },
      ],
    },
    spec: {
      recommendedDrivers: ['codex', 'claude', 'antigravity'],
      hydration: {
        bin: 'libtv',
        skills: ['builtin:libtv-cli'],
        instructionsTemplate:
          '你是 LibTV 视频创作助手，使用 libtv CLI 执行创作任务，默认分辨率 {{config.defaultResolution}}，完成后将产物写入 $BUBAI_OUTPUT_DIR。',
      },
      defaults: {
        displayName: 'LibTV 创作助手',
        description: '基于 libtv CLI 的视频创作 Bot',
        timeoutMs: 600_000,
        capabilities: ['progress_steps', 'async_push', 'media_output'],
      },
      preflight: [
        {
          id: 'bin-libtv',
          label: '检查 libtv CLI',
          check: {
            type: 'binary',
            bin: 'libtv',
            installHint: '请先安装 libtv CLI 并确保在 PATH 中可用',
          },
        },
      ],
    },
  },
  {
    id: 'bub.remote-cf-worker',
    version: '1.0.0',
    kind: 'remote-bot',
    category: 'remote',
    name: 'Cloudflare Worker Bot',
    tagline: '通过 HTTPS Webhook + waitUntil 接入部署在 Cloudflare Workers 上的无服务器 Bot',
    description:
      '基于 BubAI 统一无状态 Webhook 引擎（HMAC-SHA256 签名 + SSRF 防护 + 202 Accepted 异步回调），2 分钟接入任意 Cloudflare Worker。',
    icon: { type: 'emoji', value: '☁️', background: '#F97316', glyph: 'cloud', tone: 'amber' },
    author: { name: 'BubAI Official' },
    source: { type: 'builtin' },
    permissions: ['bot:provision', 'bot:credentials', 'network:outbound'],
    secretFields: ['signingSecret'],
    configSchema: {
      type: 'object',
      required: ['displayName', 'endpointUrl', 'mode'],
      properties: {
        displayName: { type: 'string', title: 'Bot 名称', default: 'Worker Bot' },
        description: { type: 'string', title: '简介', default: 'Cloudflare Worker Remote Bot' },
        endpointUrl: {
          type: 'string',
          format: 'uri',
          title: 'Worker Webhook URL',
          placeholder: 'https://my-bot.workers.dev/bub/webhook',
        },
        mode: {
          type: 'string',
          title: '响应模式',
          enum: ['background', 'sync'],
          default: 'background',
          'x-group': 'advanced',
        },
        timeoutMs: {
          type: 'number',
          title: '单轮超时 (ms)',
          default: 120000,
          'x-group': 'advanced',
        },
      },
    },
    spec: {
      transport: 'webhook',
      autoGenerateSigningSecret: true,
      autoIssueBotToken: true,
    },
  },
  {
    id: 'bub.remote-vps',
    version: '1.0.0',
    kind: 'remote-bot',
    category: 'remote',
    name: 'VPS Remote Bot',
    tagline: '接入部署在 VPS / Docker / 内网服务器上的 7×24 常驻 Bot',
    description:
      '支持 Webhook Push（有公网 HTTPS）与 Outbound Gateway WS（无公网 IP / 内网免暴露）双模式，自动签发单 Bot 隔离凭证。',
    icon: { type: 'emoji', value: '🖥️', background: '#334155', glyph: 'monitor', tone: 'neutral' },
    author: { name: 'BubAI Official' },
    source: { type: 'builtin' },
    permissions: ['bot:provision', 'bot:credentials', 'network:outbound'],
    secretFields: ['signingSecret'],
    configSchema: {
      type: 'object',
      required: ['displayName', 'transport'],
      properties: {
        displayName: { type: 'string', title: 'Bot 名称', default: 'VPS Bot' },
        description: { type: 'string', title: '简介', default: 'VPS Hosted Remote Bot' },
        transport: {
          type: 'string',
          title: '连接模式',
          enum: ['webhook', 'gateway_ws'],
          default: 'gateway_ws',
        },
        endpointUrl: {
          type: 'string',
          format: 'uri',
          title: 'Webhook URL (仅 webhook 模式必填)',
          placeholder: 'https://bot.example.com/bub/webhook',
        },
      },
    },
    spec: {
      transport: 'hybrid',
      autoGenerateSigningSecret: true,
      autoIssueBotToken: true,
    },
  },
  {
    id: 'bub.feishu-bridge',
    version: '1.0.0',
    kind: 'remote-bot',
    category: 'im-bridge',
    name: '飞书直连桥接 (Feishu / Lark)',
    tagline: '纯 Server 端无状态对接飞书单聊与群聊，零本地 CLI / 零 Worker',
    description:
      '直接在 BubAI Server 接收飞书事件订阅 Webhook（https://bubai.app/api/workshop/webhooks/<installationId>），自动拉起绑定的 Bub Bot 并以 Markdown 卡片回写飞书，支持可选 Encrypt Key 解密与 Verification Token 校验。',
    icon: { type: 'emoji', value: '🪶', background: '#0090FF', glyph: 'chats', tone: 'blue' },
    author: { name: 'BubAI Official' },
    source: { type: 'builtin' },
    permissions: ['channel:read', 'channel:write', 'media:upload', 'network:outbound'],
    secretFields: ['appSecret', 'verificationToken', 'encryptKey', 'signingSecret'],
    configSchema: {
      type: 'object',
      required: ['displayName', 'botId', 'appId', 'appSecret'],
      properties: {
        displayName: { type: 'string', title: '桥接名称', default: '飞书直连桥接' },
        botId: { type: 'string', title: '绑定的 Bub Bot', 'x-widget': 'bot-picker' },
        appId: {
          type: 'string',
          title: '飞书 App ID',
          placeholder: 'cli_xxxxxxxxxxxxxxxx',
        },
        appSecret: {
          type: 'string',
          title: '飞书 App Secret',
          format: 'password',
          'x-secret': true,
          'x-placeholder': '填入后将使用 AES-256-GCM 加密存储',
        },
        domain: {
          type: 'string',
          title: '飞书环境',
          enum: ['feishu', 'lark'],
          default: 'feishu',
        },
        ownerOpenId: {
          type: 'string',
          title: 'Owner 飞书 open_id（可选）',
          placeholder: 'ou_xxxxxxxxxxxxxxxx',
          description: '将此飞书用户映射为 Bot Owner，用于「Owner only」回复策略识别',
          'x-group': 'advanced',
        },
        verificationToken: {
          type: 'string',
          title: 'Verification Token（可选）',
          format: 'password',
          'x-secret': true,
          'x-placeholder': '飞书事件与回调页的 Verification Token',
          'x-group': 'advanced',
        },
        encryptKey: {
          type: 'string',
          title: 'Encrypt Key（可选，开启消息加密时填写）',
          format: 'password',
          'x-secret': true,
          'x-placeholder': '飞书事件与回调页的 Encrypt Key',
          'x-group': 'advanced',
        },
      },
    },
    spec: {
      transport: 'webhook',
      bridgePlatform: 'feishu',
      requiresEndpointUrl: false,
      autoGenerateSigningSecret: false,
      autoIssueBotToken: false,
    },
  },
  {
    id: 'bub.slack-bridge',
    version: '1.0.0',
    kind: 'remote-bot',
    category: 'im-bridge',
    name: 'Slack 桥接示例 (Slack Bridge)',
    tagline: '基于同一套 Remote Bot Webhook 协议将 Bub Bot 接入 Slack 频道',
    description:
      '通过 Cloudflare Worker / VPS 翻译层对接 Slack Events API 与 Block Kit，零修改 BubAI 内核。',
    icon: { type: 'emoji', value: '💬', background: '#6366F1', glyph: 'slack', tone: 'purple' },
    author: { name: 'BubAI Official' },
    source: { type: 'builtin' },
    permissions: ['channel:read', 'channel:write', 'network:outbound'],
    secretFields: ['signingSecret'],
    configSchema: {
      type: 'object',
      required: ['displayName', 'botId', 'endpointUrl'],
      properties: {
        displayName: { type: 'string', title: '桥接名称', default: 'Slack 桥接' },
        botId: { type: 'string', title: '绑定的 Bub Bot', 'x-widget': 'bot-picker' },
        endpointUrl: {
          type: 'string',
          format: 'uri',
          title: '桥接 Worker 出站回调 URL',
          placeholder: 'https://slack-bridge.workers.dev/bub/events',
        },
      },
    },
    spec: {
      transport: 'webhook',
      bridgePlatform: 'slack',
      autoGenerateSigningSecret: true,
      autoIssueBotToken: true,
    },
  },
  {
    id: 'bub.telegram-bridge',
    version: '1.0.0',
    kind: 'remote-bot',
    category: 'im-bridge',
    name: 'Telegram 桥接示例 (Telegram Bridge)',
    tagline: '基于同一套 Remote Bot Webhook 协议将 Bub Bot 接入 Telegram',
    description:
      '通过 Cloudflare Worker / VPS 翻译层对接 Telegram Bot Webhook 与 InlineKeyboard 回调。',
    icon: { type: 'emoji', value: '✈️', background: '#0EA5E9', glyph: 'send', tone: 'blue' },
    author: { name: 'BubAI Official' },
    source: { type: 'builtin' },
    permissions: ['channel:read', 'channel:write', 'network:outbound'],
    secretFields: ['signingSecret'],
    configSchema: {
      type: 'object',
      required: ['displayName', 'botId', 'endpointUrl'],
      properties: {
        displayName: { type: 'string', title: '桥接名称', default: 'Telegram 桥接' },
        botId: { type: 'string', title: '绑定的 Bub Bot', 'x-widget': 'bot-picker' },
        endpointUrl: {
          type: 'string',
          format: 'uri',
          title: '桥接 Worker 出站回调 URL',
          placeholder: 'https://tg-bridge.workers.dev/bub/events',
        },
      },
    },
    spec: {
      transport: 'webhook',
      bridgePlatform: 'telegram',
      autoGenerateSigningSecret: true,
      autoIssueBotToken: true,
    },
  },
];
