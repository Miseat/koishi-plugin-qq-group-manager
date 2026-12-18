# @nestim/koishi-plugin-qq-group-manager

[![npm version](https://img.shields.io/npm/v/%40nestim%2Fkoishi-plugin-qq-group-manager?style=flat-square)](https://www.npmjs.com/package/@nestim/koishi-plugin-qq-group-manager)
[![license](https://img.shields.io/npm/l/%40nestim%2Fkoishi-plugin-qq-group-manager?style=flat-square)](./LICENSE)

**QQGM（Chat & Manage AI Bot）生态的主插件**：Koishi 的 QQ AI 群聊 + 受限自主群管 Agent 内核（OneBot / NeroNet / NapCat / LLOneBot）。

集成了拟人化 AI 群聊（DeepSeek / Gemini 原生与 OpenAI 兼容、KV Cache 前缀缓存优化、联网搜索与网页精读、识图、QQ 卡片/转发解析）、受限自主群管 Agent 闭环（规则粗筛 + AI 微攒批语义审查、决策持久化、衰减风险回灌、`[undo]` / `[recall]` 回滚、异步误判反思）、Agentic Memory（按需检索 + 独立记忆归纳/整理接口）、网络重试与 IPv4 兜底、群娱乐互动/扩展群管双入口及定时提醒。默认零数据库开箱即用，也可接入 `qqgm-sqlite` 统一 SQLite 与 `qqgm-webui` 图形化管理台。

---

## QQGM 生态

主插件是整个生态的核心，其余附属插件通过 `qqgmSdk` / `qqgmAiHooks` 扩展点挂载，按需组合安装：

| 插件 | 作用 | 链接 |
| --- | --- | --- |
| **`@nestim/koishi-plugin-qq-group-manager`** | **本包 / 主插件**：群管、双层管控、Agent 闭环、记忆库、黑名单、入群审核、AI 回复、联网搜索与读页、识图、定时提醒 | [npm](https://www.npmjs.com/package/@nestim/koishi-plugin-qq-group-manager) · [GitHub](https://github.com/Miseat/koishi-plugin-qq-group-manager) |
| `@nestim/koishi-plugin-qqgm-chat-style` | 聊天风格：主风格决定人设，多个追加风格按概率加味，黑话池只负责听懂 | [npm](https://www.npmjs.com/package/@nestim/koishi-plugin-qqgm-chat-style) · [GitHub](https://github.com/Miseat/koishi-plugin-qqgm-chat-style) |
| `@nestim/koishi-plugin-qqgm-meme` | 表情包：AI 用 `[表情: 情绪]` 表达配图意图，按概率从本地图库抽图追加 | [npm](https://www.npmjs.com/package/@nestim/koishi-plugin-qqgm-meme) · [GitHub](https://github.com/Miseat/koishi-plugin-qqgm-meme) |
| `@nestim/koishi-plugin-qqgm-private` | 私聊：AI 自动回复 + 定时主动私发，复用主插件模型、人设、风格与会话渲染 | [npm](https://www.npmjs.com/package/@nestim/koishi-plugin-qqgm-private) · [GitHub](https://github.com/Miseat/koishi-plugin-qqgm-private) |
| `@nestim/koishi-plugin-qqgm-sqlite` | 统一数据库（原 `qqgm-memory`）：记忆库 / 黑名单 / 违禁词 / 反思 / Agent 决策持久化（完整 2.0 能力需 `>= 1.2.0`） | [npm](https://www.npmjs.com/package/@nestim/koishi-plugin-qqgm-sqlite) · [GitHub](https://github.com/Miseat/koishi-plugin-qqgm-sqlite) |
| `@nestim/koishi-plugin-qqgm-monitor` | 监控：Token/成本、延迟分位、失败率与重试统计、余额、单消息 Trace | [npm](https://www.npmjs.com/package/@nestim/koishi-plugin-qqgm-monitor) · [GitHub](https://github.com/Miseat/koishi-plugin-qqgm-monitor) |
| `@nestim/koishi-plugin-qqgm-webui` | 图形化管理台：Bot 状态、插件、监控、分群配置、记忆库、实时日志 | [npm](https://www.npmjs.com/package/@nestim/koishi-plugin-qqgm-webui) · [GitHub](https://github.com/Miseat/koishi-plugin-qqgm-webui) |

配套聊天风格 skill（放入 `data/chat-styles/`）：

- [northern-netizen-chat](https://github.com/Miseat/northern-netizen-chat) —— 中文北方网友，短句、带刺、归因降维
- [naruto-mobile-chat](https://github.com/Miseat/naruto-mobile-chat) —— 火影忍者手游圈口癖，适合作追加风格

---

## 安装与快速开始

```sh
npm i @nestim/koishi-plugin-qq-group-manager
```

或在 Koishi 控制台「插件市场」搜索 `qq-group-manager` 安装。依赖 `koishi >= 4.18.7`，需要 OneBot 实现（NeroNet / NapCat / LLOneBot 等）。

1. 启用主插件，配置 `aiProvider`、`aiBaseUrl`、`aiApiKey` 与 `aiModel`；
2. 打开全局 `enableAiReply`（或只在 `groupRules` 为特定群开启 `enableAiReply`；分群明确设置时覆盖全局）；
3. 在群里发送 `[bot]` 查看完整指令菜单；
4. 权限说明（NeroNet / OneBot 扩展接口）：
   - 设置群专属头衔（`[title]` / `manage_group_extra`）需机器人为**群主**；
   - 发群公告（`[notice]` / `send_group_notice`）需协议端开启对应权限（NeroNet 需开启 `group-notice` 权限组）。

---

## 核心能力（v2.0+）

| 模块 | 能力说明 |
| --- | --- |
| **受限自主 Agent 闭环** | 感知 → 记忆 → 决策 → 行动 → 反思 → 写回：决策落盘持久化（未装 `qqgm-sqlite` 时自动降级 `data/qqgm-agent-store.json`）；30 天半衰期衰减风险回灌；`[undo]` / `[recall]` 可回滚撤销；异步误判反思与对话反思（可一键撤销/恢复）；`action-guard` 防“嘴上声称执行却未调工具”拦截 |
| **Agentic Memory & 独立记忆 API** | 常驻提示词仅注入高价值薄底色（群规/反思/置顶），把 `search_memory` / `search_history` / `get_user_risk_summary` 交给模型按需检索；支持自动归纳（挤出上下文 + 空闲兜底）、分类合并压缩，并支持配置独立的记忆归纳/整理服务商、地址、Key 与模型（`memoryLearnProvider` / `memoryLearnBaseUrl` / `memoryLearnApiKey` / `memoryLearnModel`） |
| **KV Cache 优化与预算保护** | `aiContextChunked` 双水位块级裁剪 + 稳定 `seq` 索引；静态 `system` 前缀跨群跨轮共享、按意图分层挂载工具以保第 0 字节 KV Cache；跨轮工作记忆隔离（防 Prompt Injection）；`aiDailyGroupTokenLimit` 单群日预算硬上限自动降级 |
| **双层消息管控** | 第一层：违禁词评分制（顺序模糊匹配 + 权重）、强关键词（无视白名单）、卡片/合并转发拦截；第二层：AI 语义审查 + Tool Calling（`no_action` / `warn_member` / `delete_message` / `mute_member` / `propose_kick`），支持**按群微攒批**、误判反思/黑话按需注入、`aiBackgroundDisableThinking` 抑制思考链与 `#Kxxx` 踢人审批 |
| **AI 工具双入口与真 `@` 渲染** | 普通对话挂载只读与互动工具（`web_search` / `read_webpage` / `search_memory` / `search_history` / `get_user_risk_summary` / `query_group_info` / `find_group_member` / `react_message` / `poke_member` / `send_like` / `send_message`）；群主/管理员/主人命中管控/记忆维护意图时额外挂载 `mute_member` / `unmute_member` / `delete_message` / `propose_kick` / `send_group_notice` / `manage_group_extra` / `summarize_memory` / `organize_memory`；支持 `<at qq="..."/>` 与 `<at all/>` 真艾特渲染（非管理员自动剥离 `@all`）与 `1404` 跨协议降级 |
| **富媒体与消息解析** | 通用 QQ 卡片/小程序解析（JSON/XML/`share`）、引用消息回查（`get_msg`）、合并转发读取、并发图片下载转 data URL（不支持识图自动降级纯文本） |
| **网络韧性与自动兜底（v2.0.1+）** | `ChatProvider` 对底层瞬断（`fetch failed` / `ETIMEDOUT` / `ECONNRESET` / `502` / `503` / `504`）自动退避重试（4xx/500/超时不重试），无环境代理时自动切 `node:https` 强制 IPv4 兜底，并将真实重试次数计入监控 |
| **黑名单 / 入群审核 / 复读 / 提醒** | 按群独立黑名单（入群自动比对踢出、可选踢出拉黑）；入群申请带 6 位编号落盘推送，支持 `approve` / `reject` 审批；连续相同消息复读；`[提醒]` 内建定时提醒 |

---

## 指令清单

所有指令默认为 `[前缀] 参数`，支持 QQ 号或 `@某人`；发送 `[bot]` 查看精简菜单。

### 1. 群管与风控

| 指令 | 说明 |
| --- | --- |
| `[mute] QQ/@ 时长 [原因]` | 禁言。时长支持 `10` / `10m` / `1h` / `1d` / `1w`，上限 30 天 |
| `[unmute] QQ/@ [原因]` | 解除禁言 |
| `[kick] QQ/@ [原因]` | 移出群聊（可拒绝其再次加群并记入黑名单） |
| `[ban] QQ/@ [原因]` | 加入本群黑名单 |
| `[unban] QQ/@ [原因]` | 移出本群黑名单 |
| `[banlist]` | 列出本群黑名单（支持 `list` / `add QQ` / `delete QQ`） |
| `[undo] [#决策ID] [理由]` | 一键撤销历史 Agent 决策（如解禁；省略编号撤销本群最近一条）并触发异步误判反思 |
| `[recall] [消息ID] [理由]` | 管理员手动撤回（支持引用目标消息发 `[recall]`），并作为人工漏放样本记录进风控闭环 |
| `[approve] [#Kxxx] [理由]` | 同意入群申请（6 位编号可省）或 AI 发起的 `#Kxxx` 踢人审批（也支持直接引用审批消息回复「同意」） |
| `[reject] [#Kxxx] [理由]` | 拒绝入群申请或 `#Kxxx` 踢人审批（也支持直接引用审批消息回复「拒绝」） |

### 2. 扩展群管与群信息查询

| 指令 | 说明 |
| --- | --- |
| `[wholeban] on \| off` | 开启/关闭全员禁言 |
| `[notice] 正文 \| list` | 发布群公告或查看历史群公告 |
| `[essence] add \| del` | 设为/移出群精华（需先引用目标消息） |
| `[card] QQ/@ [新群名片]` | 修改成员群名片（留空则清空名片） |
| `[groupname] 新群名` | 修改群名称 |
| `[title] QQ/@ 头衔` | 设置成员专属头衔（需机器人为群主） |
| `[member] 关键词` | 按昵称 / 群名片 / QQ 号模糊查询群成员 |
| `[groupinfo] info\|notice\|essence\|shut\|honor` | 查询群概况、群公告、精华消息、禁言榜或群荣誉（龙王等） |

### 3. 群娱乐互动

> 受「娱乐设置」`enableFunInteractionTools` 开关与 `funInteractionCooldownSeconds` 冷却约束；既可发指令触发，也可直接让 AI 在聊天中自主调用。

| 指令 | 说明 |
| --- | --- |
| `[react] emoji` | 对引用的消息贴表情（如 `[react] 赞` / `爱心` / `笑哭` / `狗头` / 表情 ID） |
| `[poke] QQ/@` | 戳一戳指定群友 |
| `[like] QQ/@ [次数]` | 给指定群友资料卡点赞 |

### 4. 记忆库与常用功能

| 指令 | 说明 |
| --- | --- |
| `[memory] 内容` | 手动保存一条记忆 |
| `[memory] list` | 列出最近 10 条记忆 |
| `[memory] search 关键词` | 查询记忆（`query` / `find` 同义） |
| `[memory] delete 关键词` | 删除含该关键词的记忆（`del` 同义） |
| `[memory] summarize` | 立即触发一次记忆归纳（`归纳` / `总结` 同义） |
| `[memory] organize` | 立即整理压缩本群自动记忆（`整理` 同义，不动手动记忆） |
| `[提醒] 时间 内容` | 定时提醒（如 `[提醒] 明天 8 点 开会`） |
| `[custom]` | 列出自定义指令 |
| `[bot]` | 查看指令菜单 |
| `[Version]` | 查看插件版本、仓库与包地址 |

---

## 存储后端

由 `databaseBackend` 控制：

| 模式 | 说明 |
| --- | --- |
| `builtin`（默认） | 记忆按 `memoryBackend` 使用 `Memory_*.md` 或 `SQLite`；黑名单写 `banMember_<群号>.md`；Agent 决策落 `data/qqgm-agent-store.json` |
| `qqgm-sqlite` | 启用 `@nestim/koishi-plugin-qqgm-sqlite`（建议 `>= 1.2.0`）后，记忆、黑名单、词库与 Agent 决策统一写入 SQLite；未检测到时自动回退 `builtin` |

---

## 常用配置说明

配置页按 `基础设置` · `消息管控` · `记忆库` · `黑名单` · `数据库` · `娱乐设置` · `群聊互动` · `自定义命令` · `AI 回复` · `权限设置` · `日志设置` 分组。以下列出常用及 2.0 新增关键项：

| 配置 | 默认 | 说明 |
| --- | --- | --- |
| `dryRun` | `false` | 演练模式：仅判定并记入监控，不实际执行禁言/撤回/踢人 |
| `groupRules` | `[]` | 按群覆盖策略（AI 开关/阈值/概率/日预算、违禁词、白名单、强关键词、自动管控、AI 管控、入群审核、黑名单） |
| `enableAiModeration` | `false` | 启用 AI 语义管控（第二层审查 + Tool Calling） |
| `aiModerationModel` | `""` | AI 管控专用模型（留空沿用 `aiModel`） |
| `aiModerationBatchWindowMs` | `6000` | 普通纯文本群聊微攒批窗口（ms；满 5 条或到期合并 1 次调用，0=关闭） |
| `aiBackgroundDisableThinking` | `true` | 后台轻量任务（管控/归纳/反思）关闭推理长思考链以省 token |
| `databaseBackend` | `builtin` | `builtin` 内置存储 / `qqgm-sqlite` 统一库 |
| `memoryAutoLearn` | `false` | 自动归纳被挤出上下文的聊天内容 |
| `memoryLearnModel` | `""` | 自动归纳/整理专用模型（留空沿用 `aiModel`） |
| `memoryLearnProvider` | `inherit` | 自动归纳/整理接口类型（`inherit` 沿用 `aiProvider`，可选 `openai-compatible` / `gemini`） |
| `memoryLearnBaseUrl` | `""` | 自动归纳/整理专用接口地址（留空沿用 `aiBaseUrl`） |
| `memoryLearnApiKey` | `""` | 自动归纳/整理专用 API Key（留空沿用 `aiApiKey`） |
| `enableFunInteractionTools` | `true` | 启用贴表情/戳一戳/点赞（AI 与指令双入口） |
| `funInteractionCooldownSeconds` | `15` | 群娱乐互动冷却（秒） |
| `enableAiReply` | `false` | AI 回复全局开关（单个群未在 `groupRules` 设置时跟随此值） |
| `aiProvider` | `openai-compatible` | `openai-compatible` 或 `gemini`（原生接口） |
| `aiContextWindow` | `30` | 参与推理的最近消息条数 |
| `aiAgenticMemoryEnabled` | `true` | 启用 Agentic Memory（按需检索记忆/历史/风险画像） |
| `aiContextChunked` | `true` | 启用双水位块级裁剪与 KV Cache 前缀保护 |
| `aiDailyGroupTokenLimit` | `0` | 单群每日 Token 硬上限（0=不限，超额后降级） |
| `aiWebSearchMode` | `auto` | 联网搜索：`auto` / `always` / `off` |

---

## 外部插件接口：SDK v1

主插件在 `ctx.root` 挂载进程级稳定的 `qqgmSdk` 门面（`version = '1.0.0'`，支持重载不丢监听器）：

```ts
const sdk = ctx.root.get('qqgmSdk')
if (!sdk) return

const off1 = sdk.hooks.registerPromptSection(() => '说话简短直接')
const off2 = sdk.hooks.registerOutputFilter((text) => text.replace(/首先/g, ''))
const off3 = sdk.events.on('ai.request.end', (call) => {
  console.log(call.kind, call.modelMs, call.status, call.retries, call.usage)
})

ctx.on('dispose', () => { off1(); off2(); off3() })
```

主要能力与事件：
- `sdk.hooks`（`version = 4`）：提示词片段、人设覆盖、输出过滤器、`afterReply`、上下文挤出钩子；
- `sdk.chat(request)` / `sdk.images(session)` / `sdk.renderSession(session)`：复用模型调用、图片解析、卡片/引用/合并转发渲染；
- `sdk.rollbackDecision(...)` / `sdk.recallMessage(...)` / `sdk.agentStore`：供 WebUI 与外部插件调用决策回滚与消息撤回；
- `sdk.events`：
  - `message.received`、`ai.request.start`、`ai.request.end`（含 `retries` 与归一化 `errorKind`）、`ai.reply.rendered`、`ai.reply.sent`、`memory.committed`
  - `moderation.action`、`moderation.approval`（供 `qqgm-monitor` 与 `qqgm-webui` 审计展示）。

---

## 权限模型

群管指令（`[mute]` / `[unmute]` / `[kick]` / `[ban]` / `[unban]` / `[banlist]` / `[undo]` / `[recall]` / 扩展群管）采用两步鉴权：

1. **操作者身份**：命中 `allowedUserIds` 直接放行；否则要求是群主（`allowGroupOwner`）或群管理员（`allowGroupAdmin`）；
2. **执行能力**：`requireBotOwnerForAdmin` 开启时要求 bot 在本群具备群主或管理员身份。

---

## 开发

```sh
git clone https://github.com/Miseat/koishi-plugin-qq-group-manager.git
cd koishi-plugin-qq-group-manager
npm install
npm run build   # TypeScript → lib/（测试加载 lib/，改源码后先 build）
npm test        # 320+ 用例
```

源码在 `src/`，构建产物 `lib/` 随包发布。改源码后请通过 `npm run build` 生成 `lib/`，不要手改 `lib/`。

## License

MIT

---

- 🐛 Issues：<https://github.com/Miseat/koishi-plugin-qq-group-manager/issues>
- 📦 npm：<https://www.npmjs.com/package/@nestim/koishi-plugin-qq-group-manager>
- 📝 更新日志：[CHANGELOG.md](https://github.com/Miseat/koishi-plugin-qq-group-manager/blob/master/CHANGELOG.md)
