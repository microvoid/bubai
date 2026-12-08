# BubAI 移动端次级页面重简设计与工程契约（Mobile Secondary UI Redesign）

> **适用范围**：`apps/mobile` 全部 11 组次级页面与共享底座组件。
> **设计模式**：Impeccable **Operate + Distill**（Crafted Studio Precision — 冷静、高信息密度但呼吸感克制，对标 iOS 原生设置与 Linear 移动端的极简列表语言）。
> **核心原则**：一次只呈现当前任务必需信息；用对齐、留白与 hairline 分割线替代多层卡片与玻璃肥皂球；所有高/低频操作通过清晰层级与 120Hz `BuzzBottomSheet` 渐进披露。

---

## 1. 视觉系统与双主题 Token 映射

严禁引入 `packages/design-tokens` 之外的语义色值（终端 PTY 视口画布固定暗底 `#0D1016` 例外）。因 `darkColorScheme.surfaceContainerLowest`（`#080809`）深于页面底色 `surface`（`#0C0C0E`），为避免深色模式下分组卡片下陷成“黑洞”，`SecondarySurface` 提供统一语义映射 Hook `useSecondaryTokens()`，仅使用既有 token：

| 语义角色 | Light Mode Token & 值 | Dark Mode Token & 值 | 用途说明 |
|---|---|---|---|
| `pageBg` | `colors.surface` (`#FAFAFB`) | `colors.surface` (`#0C0C0E`) | 所有次级页面唯一根背景（废除 `settings.tsx` 的 `surfaceContainerHigh` 重灰底） |
| `cardBg` | `colors.surfaceContainerLowest` (`#FFFFFF`) | `colors.surfaceContainerLow` (`#141417`) | 分组列表卡片、快捷操作砖块（确保深浅双模式卡片均“微浮”于 `pageBg` 之上） |
| `rowPressedBg` | `colors.surfaceContainerLow` (`#F4F4F6`) | `colors.surfaceContainer` (`#1C1C20`) | 列表行、顶栏图标、次按钮按压反馈 |
| `sheetBg` | `colors.surface` (`#FAFAFB`) | `colors.surfaceContainerLow` (`#141417`) | `BuzzBottomSheet` 面板底色（替代灰脏的 `surfaceContainer`） |
| `sheetCardBg` | `colors.surfaceContainerLowest` (`#FFFFFF`) | `colors.surfaceContainer` (`#1C1C20`) | Sheet 内部次级分组卡片与预设列表 |
| `segmentTrackBg` | `colors.surfaceContainerLow` (`#F4F4F6`) | `colors.surfaceContainerLow` (`#141417`) | 分段控制器底槽背景 |
| `segmentActiveBg` | `colors.surfaceContainerLowest` (`#FFFFFF`) | `colors.surfaceContainerHigh` (`#242429`) | 分段控制器选中滑块（配 `outlineVariant` hairline） |
| `inputBg` | `colors.surfaceContainerLow` (`#F4F4F6`) | `colors.surfaceContainer` (`#1C1C20`) | 搜索框、表单输入框底色；聚焦边框 `colors.primary` (1.5px) |
| `cardBorder` / `divider` | `colors.outlineVariant` (`rgba(24,24,27,0.07)`) | `colors.outlineVariant` (`rgba(244,244,246,0.07)`) | 卡片外描边、`StyleSheet.hairlineWidth` 行分割线、顶栏底线 |
| `inkPrimary` | `colors.onSurface` (`#141417`) | `colors.onSurface` (`#F4F4F6`) | 标题、行主标签、正文、激活图标 |
| `inkSecondary` | `colors.onSurfaceVariant` (`#63636B`) | `colors.onSurfaceVariant` (`#9A9AA3`) | 副标题、分组标签、时间戳、弱化图标（右箭头额外 `opacity: 0.5`） |
| `primaryFill` / `primaryInk` | `colors.primary` (`#18181B`) / `colors.onPrimary` (`#FFFFFF`) | `colors.primary` (`#F4F4F5`) / `colors.onPrimary` (`#111113`) | 唯一主 CTA 按钮、选中下划线、未读圆点 |
| `dangerInk` / `dangerBg` | `colors.error` / `colors.errorContainer` | `colors.error` / `colors.errorContainer` | 危险操作文案/图标、错误横幅 |
| `statusOnline` | `colors.success` | `colors.success` | 在线圆点、实时连接、成功徽标 |

### 统一 3 级排版标尺（严格走 `buzzTypography`）

- **L1 页面/主标题**：顶栏标题 `buzzTypography.channelTitle` (`16/22, 600`)；Hero 名称 `buzzTypography.title` (`20/26, 600`)。
- **L2 列表行主文 / 分组标题**：行主标签 `buzzTypography.body` (`15/22, 500`) 或 `titleSmall` (`15/20, 600`)；分组标题 `buzzTypography.sectionLabel` (`12/16, 600, letterSpacing: 0.4`)。
- **L3 副文 / 元信息 / 数值**：行副标题与右值 `buzzTypography.bodySmall` (`13.5/19`) 或 `caption` (`12/16`)；时间、计数、Badge 强制 `tabular-nums`（`buzzTypography.timestamp` / `micro`）。CJK 正文严禁负 `letterSpacing`。

### 空间与圆角标尺（严格走 `buzzGrid` / `buzzRadii`）

- 页面水平边距：`16px`（`buzzGrid.xs`）；分组间垂直间距：`16px`；危险独立分组上方间距：`24px`（`buzzGrid.sm`）。
- 卡片圆角：`buzzRadii.md`（`12px`，取代臃肿的 `18px` 大圆角气泡）；输入框/按钮：`buzzRadii.sm`（`10px`）或 `buzzRadii.md`（`12px`）；Sheet：`buzzRadii.sheet`（`24px`）。
- 触控热区：**全部可交互元素最小 `44×44pt`**（含顶栏图标、右箭头菜单钮、删除钮、筛选项 `hitSlop`）。

---

## 2. 共享次级页组件底座（拟新建 `apps/mobile/src/components/SecondarySurface.tsx`）

所有次级页面必须基于该底座构建，**取消次级页内全部 `NavigationGlass` 肥皂球**（`NavigationGlass` 仅保留在主会话列表底栏与对话顶栏），所有导出组件均以 `React.memo` + `StyleSheet.create` 实现：

### 2.1 `useSecondaryTokens()`
基于 `useBuzzTheme()` 的 `useMemo` 返回上述双主题语义表，供底座与各页面复用。

### 2.2 `SecondaryHeader`
- **尺寸与结构**：固定 `height: 52`，`paddingHorizontal: 8`，`flexDirection: 'row'`，`alignItems: 'center'`，可选底部 `hairline` 边框（`showBorder`，默认 `false`，滚动或配置页可开启）。
- **左侧**：唯一返回/关闭钮（`44×44` `Pressable`，按压呈 `36×36` 圆形 `rowPressedBg` 柔光，无玻璃壳）。`variant: 'back' | 'close'`（`chevron-back` 22px / `close` 22px），支持 `leftTestID`（默认 `'workspace-back'`）与 `leftLabel`。
- **中部**：清晰标题（默认左对齐紧邻返回钮，`buzzTypography.channelTitle`，`numberOfLines={1}`，`accessibilityRole="header"`），可选 1 行副标题（`buzzTypography.caption`）或自定义 `titleSlot`（用于终端会话切换标题）。
- **右侧**：**最多 1 个操作**（`rightAction?: React.ReactNode` 或快捷 props：`actionIcon` / `actionLabel` / `onAction` / `actionTestID` / `actionDisabled`），固定 `>= 44pt` 触控热区。

### 2.3 `SecondarySection` & `SecondaryDivider`
- **分组容器**：可选顶部分组标签 `title`（`buzzTypography.sectionLabel`，`paddingHorizontal: 4, marginBottom: 6`）+ 可选右侧操作/计数，支持 `headerTestID` 与 `onHeaderPress`（满足 `channel-member-list` 等测试契约）。
- **卡片本体**：`backgroundColor: cardBg`（在 Sheet 内传 `inSheet` 切换为 `sheetCardBg`），`borderRadius: buzzRadii.md`（`12`），`borderWidth: StyleSheet.hairlineWidth`，`borderColor: cardBorder`，`overflow: 'hidden'`（严禁同层叠 iOS `shadow*`）。
- **分割线**：子项之间自动插入 `SecondaryDivider`（`height: StyleSheet.hairlineWidth`，`backgroundColor: divider`，默认 `marginLeft: 16`；带左侧图标/头像列表可传 `dividerInset={48 | 64}`）。
- **铁律**：**严禁 `SecondarySection` 嵌套 `SecondarySection`**，严禁卡片套卡片。

### 2.4 `SecondaryRow`
- **尺寸**：单行 `minHeight: 48`（触控区 `>= 44pt`），双行/带头像 `minHeight: 56`；`paddingHorizontal: 16`，`paddingVertical: 11`，`gap: 12`。
- **结构**：`[可选 leading (18px 裸图标或 BuzzAvatar，严禁灰底 iconBox)]` → `[flex:1 标题 + 可选 subtitle]` → `[可选 value 文本 / trailing (Switch / Badge / checkmark)]` → `[有 onPress 且 showChevron!==false 时显示 16px chevron-forward]`。
- **交互**：仅使用 `Pressable`（零 `TouchableOpacity`），按压态 `rowPressedBg`，禁用态 `opacity: 0.45`，危险态 `destructive` 仅着色文字与图标为 `colors.error`。透传 `testID`、`accessibilityLabel`、`accessibilityHint`、`accessibilityState`。

### 2.5 `SecondarySegmentedBar`
替代厚重玻璃肥皂胶囊，提供两种克制形态：
- **`variant="segmented"`**（2–4 个固定互斥选项，如外观模式、高级配置子页）：底槽 `height: 36`、`padding: 3`、`borderRadius: buzzRadii.sm`，选中块 `segmentActiveBg` + hairline 描边，外层保底 `44pt` 触控高度。
- **`variant="underline"`**（横向 Tab / 筛选栏，如智能体 4 Tab、搜索 4 筛选）：通栏底线 `outlineVariant`，每项 `minHeight: 44`，选中项 `inkPrimary` 600 字重 + 底部 `2px` `colors.primary` 指示条，支持 `tabular-nums` 轻计数与逐项 `testID`。

### 2.6 `SecondaryEmptyState` & `SecondarySheetHeader`
- **`SecondaryEmptyState`**：`paddingVertical: 48`，`44×44` 柔底圆图标（`rowPressedBg`）+ 1 行主文案 + 1–2 行克制引导 + 最多 1 个主/次操作按钮。
- **`SecondarySheetHeader`**：供 `BuzzBottomSheet` `header` 槽复用，单行紧凑 `height: 44`（替代原 `ProfileSurface`/`ChannelSettings` 浪费的 60px 空闭栏），左侧标题（+ 可选状态点），右侧最多 1 个动作（或 `44×44` 关闭钮 `testID="sheet-close"`），底部 hairline。

---

## 3. 全部 11 组次级页面重简契约

### 第 1 组：共享底座（`src/components/SecondarySurface.tsx` + `src/components/ProfileSurface.tsx` 清理）
- 新建 `SecondarySurface.tsx` 承载第 2 节全部 6 个原子组件。
- `ProfileSurface.tsx` 保留 `useCloseProfileScreen`；`ProfileSheet` 内部切换 `surfaceColor={sheetBg}` 并废除 `60px` 空 `sheetHeader` 与 `RoundClose` 玻璃球（改用 `SecondarySheetHeader` 或仅保留 drag handle）。

### 第 2 组：个人设置与状态（`app/settings.tsx` + `src/components/ProfileStatus.tsx`）
- **消除痛点**：去掉 `surfaceContainerHigh` 重灰底；砍掉居中 `128px` 半屏大头像；把夹在中间的「退出登录」移至最底部独立危险区；移除内嵌展开的 `<CommunityMembers />` 套娃；合并「Bubai 服务器」与「服务连接」两行。
- **重构结构**（根背景 `pageBg`，顶栏 `SecondaryHeader variant="close" title="设置" leftTestID="workspace-back"`）：
  1. **紧凑身份卡**（单张 `SecondarySection`）：顶部水平行 `52px BuzzAvatar`（点击更换头像，右下角极小相机徽标）+ 姓名（`17/22, 600`）& 邮箱 + 在线绿点；第二行内置 `<OwnProfileStatus />`（清爽行样式，保留 `testID="profile-status"`）。
  2. **账号资料**（`SecondarySection`，登录态）：`显示名称`（`testID="profile-display-name"`，点击唤起 `BuzzBottomSheet` 编辑，不再列表中途撑开表单）、`复制账号 ID`（`testID="profile-copy-id"`，右侧截断 ID + 复制图标）。
  3. **工作区与社区**（`SecondarySection`，登录态）：社区切换列表（当前项右侧 `checkmark`）、`创建社区`（唤起 `BuzzBottomSheet`）、**独立跳转行 `社区成员与邀请`**（`testID="community-members-toggle"`, `onPress => router.push('/(tabs)/members')`）、`CLI 设备授权`（`router.push('/device')`）。
  4. **偏好设置**（`SecondarySection`，保留 `onLayout` 支持 `?section=appearance` 滚动定位）：`推送通知`（`Switch`）+ `外观`（内嵌 `SecondarySegmentedBar variant="segmented"` 承接 `跟随系统 / 浅色 / 深色`，下方 7 枚 `26px` 强调色点配 `44×44` 热区）。
  5. **服务连接**（单行 `SecondarySection`）：主标题 `Bubai 服务器`，副标题 `serverUrl || '尚未配置'`，右侧单一 `BuzzBadge` 显示 `已连接 / 连接中 / 重新连接中 / 已断开`。
  6. **危险操作（最底部，顶部 24px 留白）**：独立 `SecondarySection` 仅含 `退出登录`（`destructive`, `icon="log-out-outline"`，点击直接执行退出以兼容 E2E 无多余确认阻断）。
- **`ProfileStatus.tsx`**：`StatusEditor` 改用 `SecondarySheetHeader` + `SecondarySection inSheet` 承载 5 条常用预设与清除按钮，全量改用 `StyleSheet.create` 与 `buzzTypography`，零 inline styles，保留全部 `profile-status-*` testID。

### 第 3 组：社区成员（`app/(tabs)/members.tsx` + `src/components/CommunityMembers.tsx`）
- **消除痛点**：彻底消灭 `members.tsx` 白卡套 `CommunityMembers` 灰卡；废除底部丑陋裸露邮箱输入框与灰块 `BuzzButton`；废除列表内嵌展开操作栏；引入 `FlatList` 虚拟化。
- **重构结构**：
  - 顶栏：`SecondaryHeader variant="close" title="社区成员" leftTestID="workspace-back"`，管理员（`canManage`）右侧显示唯一操作钮 `actionIcon="person-add-outline"`（`actionLabel="邀请成员"`，`actionTestID="members-invite-open"`）。
  - 主体：直接渲染虚拟化 `FlatList`（零外层 `ScrollView` 包裹！），`ListHeaderComponent` 为分组标头 `成员 · N`（`buzzTypography.sectionLabel`）与错误重试条；成员行使用 `React.memo` `CommunityMemberRow`（`36px BuzzAvatar` + 名称 + 角色副标题 + `ProfileStatusLabel`，保留 `accessible accessibilityLabel="{name} · {displayLabel(role)}"` 与管理按钮 `accessibilityLabel={'管理 ' + m.user.name}`，`44×44` 热区），行间 `64px` 左缩进 hairline。
  - `ListFooterComponent`：仅当 `canManage && pendingInvitations.length > 0` 时渲染 `SecondarySection title="待处理邀请 · N"`，每行显示邮箱 + 右侧轻红字「撤销」（`44pt` 热区）。
  - **成员管理 `BuzzBottomSheet`**：点击 `...` 唤起，展示成员简要头像/名 + 两行标准操作（`设为管理员` / `设为成员`、`移除成员` 危险色 → 触发原生确认 `Alert`）。
  - **邀请成员 `BuzzBottomSheet`**：点击右上角 `person-add-outline` 唤起（`keyboardAvoiding`），内含受邀人邮箱 `BuzzInput`（`placeholder="受邀人邮箱"`）+ 主按钮 `发送邀请`（`primaryFill`/`primaryInk`）。
  - 未登录/未选社区态改用 `SecondaryEmptyState`。

### 第 4 组：智能体列表（`app/(tabs)/agents.tsx`）
- **消除痛点**：去除 `RoundClose` 肥皂球；消除在线/离线混排无层次；补充轻量 runtime 标签；替换简陋空态。
- **重构结构**：
  - 顶栏：`SecondaryHeader variant="close" title="智能体" leftTestID="workspace-back"`。
  - 列表：`SectionList`（或带 section header item 的单 `FlatList`）拆为「在线 · N」与「离线 · M」两组（空组隐藏）；离线组行内容 `opacity: 0.72` 拉开视觉层次。
  - `AgentRow`（`React.memo`，保留 `testID={'agent-card-' + agent.id}`）：`40px BuzzAvatar (isAgent)` + 第一行「名称 (`titleSmall`) + 右侧轻量 `cliId` 等宽微标（已归档时显示 `已归档` `BuzzBadge`）」+ 第二行单行简介（`caption`）+ 右侧 `16px` 箭头；`68px` 左缩进 hairline 分割线。
  - 空态使用 `SecondaryEmptyState`；底部已归档折叠开关为 `44pt` 居中轻量文本按钮。

### 第 5 组：智能体详情与高级配置（`app/agent/[id].tsx` + `app/agent/manage/[id].tsx`）
- **消除痛点**：
  - `agent/[id]`：取消顶栏双玻璃球；Hero 从 3 按钮 + 路径胶囊收敛为 2 按钮；4 Tab 玻璃胶囊改下划线条；**概览 Tab 彻底取消满屏裸露大 `TextInput`**，改为只读摘要行 + 按需 `BuzzBottomSheet` 编辑；去掉重复的灰底 `rowIconBox`。
  - `agent/manage/[id]`：**彻底删除与 `agent/[id]` 重复的 `ManageHero` 及最近动态**，退化为纯粹的高级配置页；**清零全部 `TouchableOpacity` 与英文残余**（`No instruction set…` / `Botmux Sessions` / `Log · …`）。
- **`app/agent/[id].tsx` 重构结构**：
  - 顶栏：`SecondaryHeader variant="back" leftTestID="agent-profile-back" actionIcon="ellipsis-horizontal" actionTestID="agent-manage" actionLabel="更多操作"`（点按唤起 `BuzzBottomSheet` 菜单：高级配置 / 复制智能体 ID / 归档或恢复）。
  - 紧凑 Hero：`52px BuzzAvatar` + 名称（`buzzTypography.title`）+ 单行元信息（状态圆点 + `在线/离线` · `cliId` 轻标签）+ **最多 2 个核心操作按钮**（左主按钮 `发消息` `testID="agent-message"`；右次按钮：有活跃会话时 `终端`，无会话时 `高级配置`）。
  - 分段条：`SecondarySegmentedBar variant="underline"`（`概览` / `频道` / `定时任务` / `动态`，保留 `testID="agent-tab-overview|channels|schedules|activity"`）。
  - `OverviewTab`：
    - `SecondarySection title="简介与指令"`：两行只读摘要行（`简介` 最多 2 行、`系统指令` 最多 3 行，空显示「未设置，点按添加」），点击唤起 `BuzzBottomSheet`（`keyboardAvoiding`）编辑并保存。
    - `SecondarySection title="运行环境"`：3 行无 `iconBox` 只读行：`运行环境`（`cliId` + 在线状态）、`工作目录`（点按复制）、`智能体 ID`（**保留 `testID="agent-copy-id"`**，点按复制，保证精简 Hero 后 E2E 与用户一键复制依然首屏可达）。
  - `ChannelsTab` / `SchedulesTab` / `ActivityTab`：统一 `SecondarySection` + `SecondaryRow` + `SecondaryEmptyState`。
- **`app/agent/manage/[id].tsx` 重构结构**：
  - 顶栏：`SecondaryHeader variant="back" title="高级配置" subtitle={agent.name} actionIcon="pencil-outline" actionLabel="编辑资料"`。
  - 首屏直接接 `SecondarySegmentedBar variant="segmented"`（`基本配置` / `频道 N` / `终端会话 N`），**零重复 Hero**。
  - 基本配置：资料与指令摘要行（点击唤起编辑 Sheet）、运行环境与工作目录只读行、底部独立危险区 `归档智能体 / 恢复智能体`。
  - 频道：顶部 `添加到频道` 行（唤起 `BuzzBottomSheet` 频道选择器）+ 已加入频道列表（`#name` + `Switch` 自动响应 + `44×44` 移除钮）。
  - 终端会话：每会话精简为单行头部（名称 + 状态 `BuzzBadge`）+ 副标题（短 ID）+ 右侧「终端」主入口与 `...` 钮（唤起 `BuzzBottomSheet` 收纳「查看日志 / 重启 / 停止·继续」）。
  - 全部交互严格 `Pressable`，零 `TouchableOpacity`，全量中文文案。

### 第 6 组：智能体实时活动浮层（`app/agent/activity/[id].tsx`）
- **消除痛点**：砍掉 `height: 60` 的浪费关闭栏与 `RoundClose` 肥皂球，消除顶栏 + `ListHeaderComponent` 双重标题；去掉冗长提示语与每条事件的厚重独立圆角卡片。
- **重构结构**：
  - `BuzzBottomSheet`（`mode="embedded"`, `testID="agent-activity-sheet"`, `surfaceColor={sheetBg}`）。
  - 合并唯一 `44px` `SecondarySheetHeader`：左侧标题 `{agent?.name || '智能体活动'}` + 实时状态点胶囊（`绿点 + 实时/连接中/未连接`），右侧 `44×44` 关闭钮（保留 `testID="sheet-close"`），底部 hairline。
  - `FlatList` 直接渲染轻量时间线行（左侧 `6px` 节点圆点 + `2px` 竖线引导，右侧 `#channelName` + `tabular-nums` 时间 + 内容正文 / `AgentProgressCard`），行间 hairline 分隔；加载失败重试条置顶于 `ListHeaderComponent`；空态用 `SecondaryEmptyState`。

### 第 7 组：频道详情与面板群（`app/channel/details/[id].tsx` + `ChannelSettings.tsx` + `ChannelSchedulesSheet.tsx` + `ChannelCanvasEditor.tsx`）
- **消除痛点**：砍掉 5~6 张碎卡片与重复标星入口；彻底替换 `ChannelSettings.tsx` 底部手写无动画假弹窗为 120Hz Reanimated `BuzzBottomSheet`；消除 `ChannelSchedulesSheet` 与 `ChannelCanvasEditor` 的重灰底与 inline styles。
- **主页面重构结构**：
  - 顶栏：`SecondaryHeader variant="back" title={regular ? '频道详情' : '会话详情'} leftLabel="关闭频道详情"`。
  - 紧凑头部：`48px` 头像/符号块 + 频道/会话标题（`buzzTypography.title`）+ 1 行副标题（主题或人数）。
  - **3 枚等宽快捷图标钮**（垂直图标+标签，`height: 60`, `cardBg` + hairline, `borderRadius: buzzRadii.md`）：
    - 常规频道：`标星 / 取消标星`、`静音 / 取消静音`、`编辑`
    - 私聊 / 群私聊：`标星 / 取消标星`、`静音 / 取消静音`、`添加`
  - **严格重组为 3 清晰分组**：
    1. **成员**（常规频道 & 群私聊带可点击分组头 `testID="channel-member-list"` `"N 位成员"`）：`添加成员` + 最多 3 位成员行 + `查看全部 N 位成员`（1v1 私聊放 `智能体资料` + `成员`）。
    2. **频道设置与内容**：`移至分组`、`置顶会话 / 取消置顶会话`、`置顶消息`（计数）、`定时任务`（活跃数）、`回复方式`（常规频道）、`标为未读`、`复制频道 ID`（与复制名称合并至次级操作或保留清晰单行，消除两行连续复制噪声）。
    3. **管理与风险（底部独立分组）**：`隐藏`、`归档频道`（常规频道）、`删除频道`（常规频道，`destructive`）。
- **子面板升级为单一 120Hz `BuzzBottomSheet`**：
  - 删除 `styles.overlay` / 手写 `KeyboardAvoidingView` 假弹窗，改为单个受控 `<BuzzBottomSheet visible={panel !== null} onClose={closePanel} keyboardAvoiding={needsKeyboard} scrollOffsetRef={...} header={<SecondarySheetHeader ... />} />` 承载全部 9 个子面板（`edit / dmAdd / members / add / groups / replies / pins / schedules / person`），保留 Android 返回键与 `person -> members` 返回栈。
- **`ChannelSchedulesSheet.tsx`**：废除 `surfaceContainerHigh` 厚卡片，改为 `SecondarySection inSheet` 分组行（标题+`Switch`、结构化单行元信息、右下角轻操作钮「立即运行 / 删除」），空态用 `SecondaryEmptyState`。
- **`ChannelCanvasEditor.tsx`**：全量改用 `StyleSheet.create` + `buzzTypography` + `cardBg` + hairline，保留 `"添加画布"` / `"编辑画布"` / `"Markdown 画布"` / `"保存画布"` 文案与 `accessibilityLabel`。

### 第 8 组：动态中心、草稿与提醒（`app/(tabs)/activity.tsx` + `ActivityDrafts.tsx` + `ActivityReminders.tsx`）
- **消除痛点**：砍掉顶栏与筛选栏合计 **4 颗厚重 `NavigationGlass` 玻璃肥皂胶囊**；消除未读/已读卡片与平铺行混排参差感；清除 `ActivityDrafts.tsx` 与 `ActivityReminders.tsx` 的全部 inline styles。
- **重构结构**：
  - 顶栏：`SecondaryHeader variant="close" title="动态" leftTestID="workspace-back"`。
  - **横向轻筛选条**（`height: 44`, `paddingHorizontal: 16`, 底部 hairline `outlineVariant`）：
    - 左侧两个轻筛选钮（无玻璃球，扁平 `surfaceContainerLow` 胶囊 `height: 32` + `hitSlop` 保 44pt，选中态 `primaryFill`/`primaryInk`）：`testID="activity-filter-kind"`（带 `chevron-down`）与 `testID="activity-filter-sender"`（带 `chevron-down`）；
    - 右侧 `未读` 切换钮：`testID="activity-filter-unread"`（`tabular-nums` 未读数）。
  - **通栏清爽列表行**：取消未读项独立圆角边框卡片，所有 `ActivityItemRow` 统一通栏布局（`paddingHorizontal: 16, paddingVertical: 12`）+ `68px` 左缩进 hairline；未读项通过 `cardBg` 轻提亮 + 姓名 `600` 加粗 + 右侧 `6px` `colors.primary` 圆点表达层级，保留 `testID={'activity-row-' + item.messageId}` 及长按 `BuzzBottomSheet`（保留 `activity-toggle-read` / `activity-remind`）。
  - 待审批与终端会话页脚统一换用 `SecondarySection` + `SecondaryRow`（移除旧 `BuzzSectionGroup`）。
  - **`ActivityDrafts.tsx` & `ActivityReminders.tsx`**：全部样式迁入 `StyleSheet.create` + `buzzTypography`，拆出 `React.memo` 行组件，补齐按压反馈 `rowPressedBg`、44pt 删除热区与 `SecondaryEmptyState`，保留 `testID={'reminder-row-' + row.messageId}`。

### 第 9 组：全局搜索（`app/search.tsx`）
- **消除痛点**：去掉左侧独立 `NavigationGlass` 关闭肥皂球与 4 颗玻璃筛选肥皂胶囊；补齐结果行与历史行的 `buzzTypography` 与按压态。
- **重构结构**：
  - **原生搜索顶栏（52px）**：左侧占满搜索胶囊（`height: 40`, `borderRadius: buzzRadii.md`, `backgroundColor: inputBg`, hairline `outlineVariant`，内含 search 图标 + `TextInput testID="message-search-input"` + 清除钮），右侧直接放「取消」纯文字按钮（`minHeight: 44`, `paddingHorizontal: 8`, `buzzTypography.body`, `accessibilityLabel="关闭搜索"`）。
  - **筛选条**：`SecondarySegmentedBar variant="underline"`（`全部 / 消息 / 频道 / 人员`，严格保留 `testID="search-filter-all|messages|channels|people"`）。
  - **结果行与最近搜索行**：`SearchResultRow` 与 `RecentSearchRow` 严格走 `buzzTypography`（`titleSmall` / `caption` / `bodySmall`）+ `StyleSheet.create` + `Pressable` 按压态 `rowPressedBg` + `52px` 左缩进 hairline；频道状态标签换用 `BuzzBadge`；保留 `search-result-{id}` / `search-people-{id}` / `search-channels-{id}`；空态换用 `SecondaryEmptyState`。

### 第 10 组：远程终端（`app/terminal/[sessionId].tsx`）
- **消除痛点**：砍掉顶栏拥挤的 4 颗 `NavigationGlass` 玻璃气泡；把历史日志切换、重启、停止/继续、打开智能体资料、浏览器打开等低频操作收敛进 `BuzzBottomSheet`；会话切换由全屏 `BuzzPageModal` 降维为轻量 `BuzzBottomSheet`。
- **重构结构**：
  - **3 段式顶栏（`SecondaryHeader`，52px，零玻璃球）**：
    - 左：`44×44` 返回图标（`chevron-back`）。
    - 中：自定义紧凑 `titleSlot`（多会话时可点按唤起会话切换 Sheet）：主行 `{activeSession?.title || sessionId.slice(0, 8)}` + `chevron-down`（仅 `siblingSessions.length > 1` 显示），副行 `{agent?.name || '终端'}` + 语义状态圆点（`colors.success` / `colors.onSurfaceVariant`）。
    - 右：唯一 `44×44` 更多按钮（`ellipsis-horizontal`，`accessibilityLabel="终端操作"`），唤起 `BuzzBottomSheet` 操作表（切换历史日志/实时终端、重启会话、停止/继续会话、查看智能体资料、浏览器打开）。
  - **终端画布与底栏**：保留 `#0D1016` 暗色终端画布（防浅色模式刺眼），底部 28px 状态栏用语义色替代硬编码 `#22c55e`/`#6b7280`，并用 `displayLabel(sessionState)` 中文化；底部触控快捷键栏保持单行等宽轻按钮。
  - **会话切换 Sheet**：改用 `BuzzBottomSheet` + `SecondarySheetHeader` + 扁平 `SecondaryRow`（选中项右侧 `checkmark`）。

### 第 11 组：邀请接受与 CLI 设备授权（`app/invite/[id].tsx` + `app/device.tsx`）
- **`app/invite/[id].tsx`**：
  - **修复严重对比度 Bug**：加入成功态的 `进入社区` 主按钮（`testID="enter-community"`）必须改为 `backgroundColor: colors.primary` + `color: colors.onPrimary`（原 `surfaceContainerLow` 灰底黑字在浅灰面板上几乎不可见！）。
  - 精简垂直留白，统一使用 `BuzzBottomSheet`（`mode="embedded"`, `surfaceColor={sheetBg}`），保留 `testID="invite-sheet"` 与 `testID="invite-joined-sheet"`。
  - 邀请确认态：紧凑 `44px` 图标圆 + 标题（`加入这个社区？` / `社区邀请`）+ 单张 `SecondarySection inSheet` 信息卡（组织名、服务器 host、当前登录身份合并清晰展示，消除 4 段零散文案）+ 底部双按钮（左次按钮 `取消`，右主按钮 `加入` / `登录后查看邀请`，保留 `accessibilityLabel="接受邀请"`）+ 底部 `44pt` 文字按钮 `拒绝邀请`。
- **`app/device.tsx`**：
  - 顶栏：`SecondaryHeader variant="close" title="CLI 设备授权" leftTestID="workspace-back"`，去除 `RoundClose` 肥皂球与页面正文中重复的装饰方框/重复大标题。
  - 精简留白：简明 1 行说明文案（保留关键语义“输入你正在登录的 CLI 上显示的设备码”）+ 单张聚焦等宽设备码输入框（`minHeight: 52`, `fontSize: 19`, `letterSpacing: 1.5`, 居中/清晰焦点态）+ 底部全宽主按钮 `授权此设备`（`primaryFill`/`primaryInk`, `height: 48`）+ 清晰次按钮 `拒绝授权`（`dangerInk` + hairline, `height: 46`）；未登录态显示 `登录账号`。

---

## 4. 工程与性能红线（Hard Guardrails — 必须通过 `performance.test.ts`）

后续实现阶段必须 100% 满足以下红线，**违者不得合入**：

1. **渲染与样式铁律**
   - 全部共享组件、列表行、子面板组件强制 `React.memo` 包裹。
   - 全部静态样式必须定义在文件底部的 `StyleSheet.create`，**零内联样式对象**（动态主题色仅通过 `useMemo` 样式对象或精简数组 `[styles.x, dynamicStyle]` 传入，严禁在 `.map()`/`renderItem` 中创建新回调闭包或裸写大段 inline style）。
   - 列表项点击回调采用“子行接收 `item.id` + `useCallback` 稳定分发”模式，避免破坏 `React.memo`。
   - `overflow: 'hidden'` 与 iOS `shadow*` 严禁同时写在同一个 `View` 上。
2. **禁止 API 清单（静态单测强制扫描）**
   - 严禁调用 `useBubai()`（必须使用 `useBubaiAuth` / `useBubaiActions` / `useBubaiParticipant` / `useBubaiChannel` / `useBubaiSelector` 等细粒度切片 Hook）。
   - 严禁 `.runOnJS(true)`（手势 worklet 内按需调用 `runOnJS(fn)()`）。
   - 严禁 `useNativeDriver: false`。
   - 严禁 `TouchableOpacity`（全部替换为 `Pressable`）。
   - 严禁同步存储写热路径（禁止 `Storage.setItemSync`；统一走应用私有 `expo-sqlite/kv-store` 异步 `Storage.setItem` 或 `saveSnapshot` 异步防抖落盘，全端禁用操作系统钥匙串）。
3. **列表虚拟化与动画规范**
   - `members.tsx`、`agents.tsx`、`activity.tsx`、`agent/activity/[id].tsx`、`search.tsx` 必须使用 `FlatList` / `SectionList`，严禁在 `ScrollView` 内 `.map()` 渲染无界列表；统一配置 `keyExtractor`（模块级或 `useCallback`）、`initialNumToRender`、`maxToRenderPerBatch`、`windowSize`、`removeClippedSubviews={Platform.OS === 'android'}`。
   - 全部底部弹层统一走 120Hz Reanimated `BuzzBottomSheet`（遵循 `useReduceMotion()`），严禁手写无动画假遮罩。

---

## 5. `testID` 与 E2E 契约保留清单（零回归红线）

重构期间以下 `testID` 与 E2E 关键可访问性标签/文案 **必须原样保留**，不得改名或丢失：

| 页面 / 组件 | 必保 `testID` | 必保关键文案 / `accessibilityLabel`（供 Maestro E2E） |
|---|---|---|
| 顶栏通用（`settings` / `members` / `agents` / `activity` / `device`） | `workspace-back` | `返回` / `关闭` |
| `settings.tsx` | `profile-copy-id`, `profile-display-name`, `community-members-toggle`（独立跳转行复用） | `深色`, `跟随系统`, `退出登录`, `社区成员与邀请` |
| `ProfileStatus.tsx` | `profile-status`, `profile-status-save`, `profile-status-emoji`, `profile-status-text`, `profile-status-duration`, `profile-status-duration-*`, `profile-status-preset-*`, `profile-status-clear` | `设置状态`, `开会中` |
| `members.tsx` / `CommunityMembers.tsx` | 新增 `members-invite-open`（右上角邀请入口） | `社区成员`, `{name} · {role}` (`accessibilityLabel`), `管理 {name}`, `设为管理员`, `设为成员`, `移除成员`, `移除`, `受邀人邮箱`, `发送邀请` *(注：E2E `community-members.yaml` 需同步先点击 `members-invite-open`)* |
| `agents.tsx` | `agent-card-${agent.id}` | `智能体` |
| `agent/[id].tsx` | `agent-profile-back`, `agent-manage`, `agent-message`, `agent-copy-id`（置于概览运行环境 ID 行首屏可见）, `agent-tab-overview`, `agent-tab-channels`, `agent-tab-schedules`, `agent-tab-activity` | `发消息`, `复制智能体 ID` |
| `agent/activity/[id].tsx` | `agent-activity-sheet`, `sheet-close` | 实时状态文案 |
| `channel/details/[id].tsx` / `ChannelSettings.tsx` / `ChannelCanvasEditor.tsx` | `channel-member-list` | `静音`, `取消静音`, `置顶会话`, `取消置顶会话`, `编辑`, `搜索成员`, `添加画布`, `编辑画布`, `Markdown 画布`, `保存画布`, `关闭` |
| `activity.tsx` / `ActivityReminders.tsx` | `workspace-back`, `activity-row-${messageId}`, `activity-filter-kind`, `activity-filter-sender`, `activity-filter-unread`, `activity-toggle-read`, `activity-remind`, `reminder-row-${messageId}` | `提醒`, `删除草稿` |
| `search.tsx` | `message-search-input`, `search-filter-all`, `search-filter-messages`, `search-filter-channels`, `search-filter-people`, `search-people-${id}`, `search-channels-${id}`, `search-result-${id}` | `关闭搜索` |
| `invite/[id].tsx` | `invite-sheet`, `invite-joined-sheet`, `enter-community` | `社区邀请`, `接受邀请`, `登录后查看邀请`, `取消`, `拒绝邀请`, `拒绝此邀请？`, `拒绝`, `已加入 {name}`, `进入社区` |
| `device.tsx` | `workspace-back` | `CLI 设备授权`, `授权此设备`, `拒绝授权`, `设备已授权`, `已拒绝授权`, `登录账号`, 含「输入…CLI…显示的设备码」引导语 |

---

## 6. 建议实施批次与截图验收路径

待 iOS Build 25 Archive 完成后，按以下 3 批次实施并逐批跑 `bun test apps/mobile/src/store/performance.test.ts` 与 `tsc --noEmit`：

1. **Batch 1（底座 + 账户/目录）**：`SecondarySurface.tsx` → `settings.tsx` + `ProfileStatus.tsx` → `members.tsx` + `CommunityMembers.tsx` → `agents.tsx`。
2. **Batch 2（详情与重交互页）**：`agent/[id].tsx` + `agent/manage/[id].tsx` + `agent/activity/[id].tsx` → `channel/details/[id].tsx` + `ChannelSettings.tsx` + `ChannelSchedulesSheet.tsx` + `ChannelCanvasEditor.tsx`。
3. **Batch 3（信息流、搜索、终端与落地页）**：`activity.tsx` + `ActivityDrafts.tsx` + `ActivityReminders.tsx` → `search.tsx` → `terminal/[sessionId].tsx` → `invite/[id].tsx` + `device.tsx`。
4. **验收截图矩阵**：Light & Dark 双主题各覆盖关键次级页（设置、社区成员、智能体列表、智能体详情概览、高级配置、频道详情 + 底部 Sheet、动态、搜索、终端、邀请/设备授权），逐屏核验对比度、对齐、无卡片嵌套与 120Hz 手势流畅度。
