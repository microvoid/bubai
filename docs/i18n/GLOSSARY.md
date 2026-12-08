# BubAI 多语言产品术语表（Glossary）

> 本文件为 `bubai-team-i18n` 与全研发团队共享的权威翻译口径基准。
> - **基准源语种（Canonical Source）**：`en`
> - **支持产品语种（10 个）**：`en`、`zh-CN`、`zh-TW`、`ja`、`ko`、`es`、`fr`、`de`、`pt-BR`、`ru`
> - **文档站支持（2 个）**：`en`（`/`）、`zh-CN`（`/zh/`）

---

## 一、品牌与技术专有名词（严禁翻译，保持原拼写）

| 专有名词 | 规范写法 | 说明 |
|---|---|---|
| 产品名 | `BubAI` | 所有语种统一大小写 `BubAI`（历史 `Buzz` / `Bubai` 统一收敛为 `BubAI`） |
| 命令行工具 | `bub` / `@bubx/cli` | 命令行与包名不翻译 |
| 桌面运行时 | `Bridge` / `Local Bridge` | 本地桥接守护进程，中文可写「本地 Bridge」，英文 `Local Bridge` |
| 外部生态名 | `Codex`、`Claude`、`Antigravity`、`GitHub`、`Cloudflare`、`Docker`、`PostgreSQL`、`PGlite`、`Tauri`、`Expo`、`Feishu` / `飞书`（中文语境可用飞书） | 品牌原名 |
| 协议 / 格式 | `Markdown`、`Cron`、`Webhook`、`API`、`WebSocket`、`OTP`、`QR`、`URL` | 通用技术缩写 |

---

## 二、核心业务术语跨语种对照表

| 概念 (`en`) | `zh-CN` | `zh-TW` | `ja` | `ko` | `es` | `fr` | `de` | `pt-BR` | `ru` |
|---|---|---|---|---|---|---|---|---|---|
| **Workspace** | 工作区 | 工作區 | ワークスペース | 워크스페이스 | Espacio de trabajo | Espace de travail | Arbeitsbereich | Espaço de trabalho | Рабочее пространство |
| **Channel** | 频道 | 頻道 | チャンネル | 채널 | Canal | Canal | Kanal | Canal | Канал |
| **Direct Message (DM)** | 私信 | 私訊 | ダイレクトメッセージ | 다이렉트 메시지 | Mensaje directo | Message direct | Direktnachricht | Mensagem direta | Личное сообщение |
| **Thread** | 话题 | 討論串 | スレッド | 스레드 | Hilo | Fil de discussion | Thread | Tópico | Тред |
| **Agent** | Agent / 智能体（上下文统一：Web/Desktop 优先 `Agent`，面向大众提示可用 `智能体`） | Agent / 智慧體 | エージェント | 에이전트 | Agente | Agent | Agent | Agente | Агент |
| **Bot** | 机器人 / Bot | 機器人 / Bot | ボット | 봇 | Bot | Bot | Bot | Bot | Бот |
| **Workshop** | 工坊 | 工坊 | ワークショップ | 워크숍 | Taller | Atelier | Workshop | Oficina | Мастерская |
| **Schedule** | 定时任务 | 排程任務 | スケジュール | 예약 작업 | Programación | Tâche planifiée | Zeitplan | Agendamento | Расписание |
| **Approval / Ask** | 审批 | 審批 | 承認 | 승인 | Aprobación | Approbation | Genehmigung | Aprovação | Одобрение |
| **Activity** | 动态 | 動態 | アクティビティ | 활동 | Actividad | Activité | Aktivität | Atividade | Активность |
| **Reminder** | 提醒 | 提醒 | リマインダー | 알림 | Recordatorio | Rappel | Erinnerung | Lembrete | Напоминание |
| **Pin / Pinned** | 置顶 | 釘選 | ピン留め | 고정 | Fijar | Épingler | Anheften | Fixar | Закрепить |
| **Appearance** | 外观 | 外觀 | 外観 | 모양 | Apariencia | Apparence | Erscheinungsbild | Aparência | Внешний вид |
| **Language** | 语言 | 語言 | 言語 | 언어 | Idioma | Langue | Sprache | Idioma | Язык |
| **Follow System** | 跟随系统 | 跟隨系統 | システムに従う | 시스템 설정 따르기 | Seguir al sistema | Suivre le système | Systemstandard | Seguir o sistema | Как в системе |
| **Online / Offline** | 在线 / 离线 | 上線 / 離線 | オンライン / オフライン | 온라인 / 오프라인 | En línea / Sin conexión | En ligne / Hors ligne | Online / Offline | Online / Offline | В сети / Не в сети |
| **Settings** | 设置 | 設定 | 設定 | 설정 | Configuración | Paramètres | Einstellungen | Configurações | Настройки |

---

## 三、翻译与工程规范

1. **命名规范（Key Naming）**：
   - 使用语义化嵌套 key：`<namespace>:<domain>.<element>`（例如 `settings:language.title`、`chat:composer.placeholder`、`server:errors.AUTH_INVALID_OTP`）。
   - 严禁用文案原文当 key；严禁把多个无关页面复用同一个含糊 key（如把「关闭弹窗」和「关闭定时任务」混用一个 key，在德语/日语中词性不同）。
2. **禁止碎片拼接**：
   - 错：`t('total') + count + t('items')`
   - 对：`t('chat:search.resultCount', { count })` + ICU 复数 `{count, plural, =0 {No results} one {# result} other {# results}}`。
3. **日期、时间、数字格式化**：
   - 禁止写死 `'zh-CN'` 或 `'en-US'`；必须统一使用当前激活 `locale` 调用 `Intl.DateTimeFormat(locale, ...)` / `Intl.RelativeTimeFormat(locale, ...)`。
4. **语言选择器自称展示（Autonym）**：
   - 语言列表始终显示该语言的**原生自称**，避免用户误切到不懂的语言后找不到切回来的路：
     - `en` → `English`
     - `zh-CN` → `简体中文`
     - `zh-TW` → `繁體中文`
     - `ja` → `日本語`
     - `ko` → `한국어`
     - `es` → `Español`
     - `fr` → `Français`
     - `de` → `Deutsch`
     - `pt-BR` → `Português (Brasil)`
     - `ru` → `Русский`
5. **长文本控制**：
   - 按钮、Tab、导航项译文尽量精炼（尤其 `de`、`ru`、`fr`、`es`、`pt-BR`），避免无意义的礼貌长句撑破固定宽度容器。
