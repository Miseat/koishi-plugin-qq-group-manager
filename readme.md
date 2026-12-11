# @nestim/koishi-plugin-qq-group-manager

[![npm version](https://img.shields.io/npm/v/%40nestim%2Fkoishi-plugin-qq-group-manager?style=flat-square)](https://www.npmjs.com/package/@nestim/koishi-plugin-qq-group-manager)
[![license](https://img.shields.io/npm/l/%40nestim%2Fkoishi-plugin-qq-group-manager?style=flat-square)](./LICENSE)

**QQGM 生态的主插件**：Koishi 的 QQ 群管理 + AI 群聊内核（OneBot / NapCat / LLOneBot）。

方括号指令 + 分级配置，覆盖群管动作、消息管控、自动处罚、记忆库、黑名单、入群审核、
复读、AI 群聊回复、识图、联网搜索与定时提醒。默认不需要数据库，状态以 Markdown/JSON
落在 Koishi 数据目录，可直接在控制台「探索器 Explorer」查看和手改；需要时也可以切到
统一 SQLite。

---

## QQGM 生态

主插件是这套东西的核心，其余插件都通过它暴露的 `qqgmSdk` / `qqgmAiHooks` 扩展点挂上来，
可以自由组合，只装需要的。

| 插件 | 作用 | 链接 |
| --- | --- | --- |
| **`@nestim/koishi-plugin-qq-group-manager`** | **本包 / 主插件**：群管、消息管控、自动处罚、黑名单、入群审核、记忆库、AI 回复、识图、联网搜索、定时提醒 | [npm](https://www.npmjs.com/package/@nestim/koishi-plugin-qq-group-manager) · [GitHub](https://github.com/Miseat/koishi-plugin-qq-group-manager) |
| `@nestim/koishi-plugin-qqgm-chat-style` | 聊天风格：一个主风格决定人设，多个追加风格按独立概率加味，黑话池只负责听懂 | [npm](https://www.npmjs.com/package/@nestim/koishi-plugin-qqgm-chat-style) · [GitHub](https://github.com/Miseat/koishi-plugin-qqgm-chat-style) |
| `@nestim/koishi-plugin-qqgm-meme` | 表情包：AI 用 `[表情: 情绪]` 表达想发哪类图，按概率从本地图库抽图补在文字后 | [npm](https://www.npmjs.com/package/@nestim/koishi-plugin-qqgm-meme) · [GitHub](https://github.com/Miseat/koishi-plugin-qqgm-meme) |
| `@nestim/koishi-plugin-qqgm-private` | 私聊：AI 自动回复 + 定时主动私发，共用主插件的人设与风格 | [npm](https://www.npmjs.com/package/@nestim/koishi-plugin-qqgm-private) · [GitHub](https://github.com/Miseat/koishi-plugin-qqgm-private) |
| `@nestim/koishi-plugin-qqgm-sqlite` | 统一数据库（原 `qqgm-memory` 改名）：记忆库 / 黑名单 / 违禁词 / 强关键词 / 白名单，含 `memdb` 命令 | [npm](https://www.npmjs.com/package/@nestim/koishi-plugin-qqgm-sqlite) · [GitHub](https://github.com/Miseat/koishi-plugin-qqgm-sqlite) |
| `@nestim/koishi-plugin-qqgm-monitor` | 监控：Token/成本、延迟分位、失败率、余额、单消息 span | [npm](https://www.npmjs.com/package/@nestim/koishi-plugin-qqgm-monitor) · [GitHub](https://github.com/Miseat/koishi-plugin-qqgm-monitor) |
| `@nestim/koishi-plugin-qqgm-webui` | 图形化管理台：Bot 状态、插件、监控、记忆库、主插件/附属配置、实时日志 | [npm](https://www.npmjs.com/package/@nestim/koishi-plugin-qqgm-webui) · [GitHub](https://github.com/Miseat/koishi-plugin-qqgm-webui) |

配套的聊天风格 skill（可直接放进 `data/chat-styles/`）：

- [northern-netizen-chat](https://github.com/Miseat/northern-netizen-chat) —— 中文北方网友，短句、带刺、归因降维
- [naruto-mobile-chat](https://github.com/Miseat/naruto-mobile-chat) —— 火影忍者手游圈口癖，适合当追加风格

定时提醒（`[提醒] 明天 8 点 开会`）内建在主插件里，不需要额外安装。

## 安装

```sh
npm i @nestim/koishi-plugin-qq-group-manager
```

或在 Koishi 控制台「插件市场」搜索 `qq-group-manager` 安装。

依赖 `koishi >= 4.18.7`，需要 OneBot 实现（NapCat / LLOneBot 等）提供
`setGroupBan` / `setGroupKick` / `getGroupMemberInfo` 等接口。

## 快速开始

1. 启用主插件，填好模型地址与 `aiApiKey`；
2. 打开 `enableAiReply`，并用 `groupRules` 给需要 AI 的群单独开开关
   （`aiReplyRequireGroupRule` 默认 `true`，避免一开全群都回）；
3. 在群里发送 `[bot]` 查看指令菜单；
4. 需要风格 / 表情 / 私聊 / 数据库 / 监控 / 管理台时，再按上面的生态表安装对应附属插件。

## 核心能力

| 分组 | 能力 |
| --- | --- |
| **群管动作** | 禁言 / 解除禁言 / 踢人（可拒绝其再次加群）；时长支持 `10`、`10m`、`1h`、`1d`、`1w`，上限 30 天 |
| **权限校验** | 账号白名单 + 群主 / 群管理员；可要求 bot 为群主或管理员才放行管理动作 |
| **消息管控** | 第一层规则粗筛：违禁词整条消息评分制（顺序模糊匹配 + 置信度衰减 + 可配权重）、强关键词、卡片/合并转发拦截，自动撤回并提示 |
| **AI 自动管控** | 第二层大模型语境/语义审查 + Tool Calling：规则粗筛未命中的普通成员消息直接交由大模型结合上下文与违禁词/白名单语义判断，自主调用警告、撤回、禁言（硬上限裁剪）或发起踢人审批（永不直接踢人）；支持分群开关、演练模式与独立管控模型 |
| **管理员对话工具** | 群主 / 管理员 / 插件主人在群聊中对话时，自动挂载 `find_group_member`、`mute_member`、`unmute_member`、`delete_message`、`propose_kick` 受控工具（普通成员绝不挂载），支持跨协议 `1404` 自动降级 |
| **强关键词** | `strongKeywords` 命中即触发，且无视白名单豁免；判定顺序：强关键词 → 白名单 → 普通违禁词 |
| **按群覆盖** | `groupRules` 可为每个群单独设定违禁词、强关键词、白名单关键词与各类开关，未配置则跟随全局 |
| **自动处罚** | 统计窗口内累计违规达到阈值后自动禁言 / 自动踢人，阈值、时长、窗口均可配 |
| **黑名单** | 按群独立存储；入群自动比对并踢出，可选踢人时自动记录。默认落 `banMember_<群号>.md`，统一库模式下写入 SQLite |
| **入群审核** | 新申请推送到群内，管理员用 `approve` / `reject` 放行或拒绝；待审单落盘，重启不丢 |
| **记忆库** | `[memory]` 保存 / 列出 / 查询 / 删除；按私聊/群聊分文件；AI 回复时检索并引用相关记忆 |
| **AI 群聊回复** | 三道闸门（阈值 / 概率 / 冷却）+ 模型自行 `<pass/>` 决定是否接话；群名片、引用、@ 目标、自己历史发言都进上下文；多人格、点名后话题跟随、温度与输出上限 |
| **AI 识图** | 图片下载转 data URL 后送入模型，兼容 CQ 码 / HTML `<img>` / 元素三种形态与表情包 |
| **AI 联网搜索与读页** | 原生 Tool Calling 有界工具循环：`web_search`（DeepSeek / Bing / DuckDuckGo 零额外 Key 多源降级）与 `read_webpage`（GitHub/npm/B站/Wikipedia API + 抗反爬提取），由大模型自主提炼关键词并多轮检索 |
| **复读与互动** | 连续相同消息达阈值复读；复读事件进入 AI 上下文；口球与违规禁言惩罚可开关 |
| **定时提醒** | `[提醒] 明天 8 点 开会`，内建，不依赖附属插件 |

## 指令

所有指令都是 `[前缀] 参数`，目标既可以是 QQ 号，也可以是 `@某人`。
单独发送 `[bot]` 查看菜单。

| 指令 | 说明 |
| --- | --- |
| `[mute] QQ 时长 [原因]` | 禁言。时长 `10` / `10m` / `1h` / `1d` / `1w`，上限 30 天 |
| `[unmute] QQ [原因]` | 解除禁言 |
| `[kick] QQ [原因]` | 移出群聊（可拒绝其再次加群请求，并记入黑名单） |
| `[memory] 内容` | 保存一条记忆 |
| `[memory] list` | 列出最近 10 条记忆 |
| `[memory] search 关键词` | 查询记忆（`query` / `find` 同义） |
| `[memory] delete 关键词` | 删除含该关键词的记忆（`del` 同义） |
| `[memory] summarize` | 立即触发一次归纳（`归纳` / `总结` 同义） |
| `[memory] organize` | 立即整理自动记忆（`整理` 同义） |
| `[ban] QQ [原因]` | 加入本群黑名单 |
| `[unban] QQ [原因]` | 移出本群黑名单 |
| `[banlist]` | 列出本群黑名单 |
| `[提醒] 时间 内容` | 定时提醒 |
| `[custom]` | 列出自定义指令 |
| `[bot]` | 查看指令菜单 |
| `[Version]` | 查看插件信息 |

**入群审核**：新申请会在群里收到带 6 位编号的提示，管理员直接发文本处理：

- 放行：`approve [编号] [理由]`
- 拒绝：`reject [编号] [理由]`

编号可省略，省略时取当前群最近一条待审申请。

## 存储后端

主插件有两种存储模式，由 `databaseBackend` 控制：

| 模式 | 说明 |
| --- | --- |
| `builtin`（默认） | 记忆按 `memoryBackend` 使用 MD / SQLite；黑名单写 `banMember_<群号>.md`；词库写在主插件配置里 |
| `qqgm-sqlite` | 安装并启用 `qqgm-sqlite` 后，记忆、黑名单、违禁词/强关键词/白名单统一写入同一个 SQLite；未检测到插件时自动回退 `builtin` 并只提示一次 |

切到统一库后，`[ban]` / `[unban]` / `[banlist]`、`[memory]` 与 AI 读写流程都不变，只是底层换成数据库。
词库仍然在主插件 / WebUI 里编辑，启动时同步进统一库，保留「群规则存在则不继承全局违禁词、
强关键词为空回退全局」的语义。

数据文件（`builtin` 模式，均在 Koishi 数据目录）：

| 文件 | 内容 |
| --- | --- |
| `Memory_<群号>_群聊.md` | 该群的记忆，条目之间以 `---` 分隔 |
| `Memory_<QQ号>_私聊.md` | 与该用户的私聊记忆 |
| `banMember_<群号>.md` | 各群黑名单 |
| `JoinRequests.md` | 待审入群申请，重启自动恢复、过期自动清理 |
| `qqgm-ai-state.json` | AI 上下文与未归纳消息的持久化快照（只存文本） |

## 常用配置

配置页按 `基础设置` · `消息管控` · `自动管控` · `记忆库` · `黑名单` · `数据库` ·
`娱乐设置` · `群聊互动` · `自定义命令` · `AI 回复` · `权限设置` · `日志设置` 分组。

| 配置 | 默认 | 说明 |
| --- | --- | --- |
| `command` | `[bot]` | 菜单入口前缀 |
| `allowedUserIds` | `[]` | 可直接使用管理指令的账号白名单 |
| `bannedWords` | `[]` | 违禁词；支持 `关键词\|分值` 自定义权重 |
| `bannedWordScoreThreshold` | `70` | 违禁词评分触发阈值（强关键词共用） |
| `strongKeywords` | `[]` | 强关键词；命中即触发且无视白名单豁免 |
| `groupRules` | `[]` | 按群覆盖策略 |
| `databaseBackend` | `builtin` | `builtin` 内置存储 / `qqgm-sqlite` 统一库 |
| `memoryBackend` | `md` | 内置模式下的记忆后端：`md` / `sqlite`；统一库时忽略 |
| `memoryAutoLearn` | `false` | AI 自动归纳记忆（内建） |
| `memoryLearnIdleHours` | `8` | 空闲兜底小时数；期间没有新消息则不触发 |
| `memoryLearnDailyLimit` | `30` | 每作用域每天最多归纳次数 |
| `enableJoinRequestReview` | `true` | 是否发起入群审核 |
| `enableAiReply` | `false` | AI 回复总开关（建议配合 `aiReplyRequireGroupRule` 逐群开启） |
| `aiReplyRequireGroupRule` | `true` | 仅对已在 `groupRules` 中单独配置的群启用 AI 回复 |
| `aiContextWindow` | `30` | 进入提示词的消息条数（建议 20~40） |
| `aiWebSearchMode` | `auto` | 联网搜索：`auto` / `always` / `off` |
| `enableAiModeration` | `false` | 启用 AI 自动群消息管控（全局开关，可被 `groupRules` 覆盖） |
| `aiModerationModel` | `""` | AI 管控专用模型（留空沿用 `aiModel`，可配更便宜快速的模型） |
| `aiModerationMaxMuteMinutes` | `60` | AI 单次自动禁言时长硬上限（分钟） |
| `aiModerationAllowKickPropose` | `true` | 是否允许 AI 发起踢人审批单（需管理员审批才会踢人） |
| `dryRun` | `false` | 演练模式（影子模式）：仅判定与记录监控，不实际撤回/禁言/踢人 |

## AI 自动群消息管控

采用「**第一层规则粗筛 + 第二层大模型语义审查与工具调用**」双层架构：

1. **第一层（规则粗筛）**：违禁词评分、强关键词、卡片与合并转发拦截，秒杀最明显的字面违规，不额外消耗模型额度；
2. **第二层（大模型语义审查 + Tool Calling）**：规则粗筛放过的普通成员消息（仅跳过空消息与极短无意义语气词），不再依赖内置词典正则门控，直接交由大模型结合最近上下文、群违禁词/强关键词与白名单做语义判断，自主调用受控工具：
   - `no_action`：正常聊天、善意玩笑或白名单正当场景，直接放行；
   - `warn_member`：轻微违规，口头警告并累计违规次数；
   - `delete_message`：撤回违规消息；
   - `mute_member`：禁言指定分钟数（受 `aiModerationMaxMuteMinutes` 硬上限裁剪）；
   - `propose_kick`：严重违规时发起 `#Kxxx` 踢人审批单，**AI 永不直接踢人**，需群主/管理员/插件主人通过 `[approve] #Kxxx` / `[reject] #Kxxx` 或直接引用审批消息回复「同意/拒绝」确认，超时自动失效。
3. **权限免疫与演练**：Bot 自身、插件主人、群主与管理员绝对免疫；支持全局与分群 `dryRun` 演练模式（仅记录监控、不实际执行），所有处置与审批结果通过 `moderation.action` / `moderation.approval` 事件同步到 `qqgm-monitor` 与 `qqgm-webui`。

## AI 回复与识图

- **接口**：`openai-compatible`（Chat Completions）与 `gemini`（原生 `generateContent`）。
- **触发**：先过三道闸门——消息阈值、随机概率、冷却；命中智能体自称或直接 `@bot` 时越过闸门。
- **接话决策**：默认 `aiReplyDecision: single`，模型自行输出 `<pass/>` 表示不接话，避免「判定该回、生成却回了」。
- **上下文**：按时间顺序注入群名片、引用原文、图片/卡片占位与 bot 自己的历史发言；只回应当前消息。
- **记忆**：只注入与当前消息有词面交集的记忆，允许模型忽略。
- **识图**：图片并发下载转 data URL，受 `aiImageBudgetMs` 总预算约束；不支持图片的模型自动降级为纯文本。
- **联网搜索**：`auto` 时只对明确问题/时效内容触发，复用 DeepSeek Search API；失败自动回退。
- **扩展点**：`ctx.root.get('qqgmSdk')` 或旧的 `qqgmAiHooks` / `qqgmAiRuntime`，附属插件据此接入。

## 外部插件接口：SDK v1

主插件在 `ctx.root` 挂一个进程级稳定的 SDK 门面，附属插件不用碰主插件内部：

```ts
const sdk = ctx.root.get('qqgmSdk')
if (!sdk) return

const off1 = sdk.hooks.registerPromptSection(() => '说话短一点，别用“首先/其次”这类词')
const off2 = sdk.hooks.registerOutputFilter((text) => text.replace(/首先/g, ''))
const off3 = sdk.events.on('ai.request.end', (call) => {
  console.log(call.kind, call.modelMs, call.status, call.usage)
})
const store = sdk.storage.namespace('my-plugin')
store.set('last', Date.now())

ctx.on('dispose', () => { off1(); off2(); off3() })
```

可用事件：

| 事件 | 关键字段 |
| --- | --- |
| `message.received` | `traceId, groupId, userId, messageId, at` |
| `ai.request.start` | `traceId, kind, groupId, model, at` |
| `ai.request.end` | `traceId, kind, modelMs, usage, finishReason, status, errorKind, retries` |
| `ai.reply.rendered` | `traceId, chars, renderedMs` |
| `ai.reply.sent` | `traceId, ok, sendMs, e2eMs` |
| `memory.committed` | `scopeKind, scopeId, category, chars, removed` |

- `kind`：`reply` / `idle` / `private` / `memory`。
- 失败调用也会发 `ai.request.end`，`status=error`，`errorKind=auth|rate_limit|http_4xx|http_5xx|timeout|empty|exception`。
- `sdk.hooks.version` 为 `4`。
- `sdk.chat(request)` / `sdk.images(session)` 复用主插件的模型调用与图片解析链路。

WebUI 也提供页面注册契约（`ctx.root.get('qqgmWebui')`），附属插件只需声明筛选器、统计卡、
表格和取数函数，由 WebUI 统一渲染，不需要写前端。

## 权限模型

群管指令（`[mute]` `[unmute]` `[kick]` `[ban]` `[unban]` `[banlist]`）采用两步鉴权：

1. **操作者身份**：`allowedUserIds` 命中即通过；否则要求是群主（`allowGroupOwner`）或群管理员（`allowGroupAdmin`）。
2. **执行能力**：`requireBotOwnerForAdmin` 开启时，要求 bot 在该群是群主或管理员。

两步都通过才放行。白名单目标默认受禁言保护，`allowAdminBypassWhitelistMute` 决定群主/管理员能否绕过。
鉴权细节与指令执行结果只写日志，不回显到群聊。

## 开发

```sh
git clone https://github.com/Miseat/koishi-plugin-qq-group-manager.git
cd koishi-plugin-qq-group-manager
npm install
npm test        # 244+ 用例
npm run build   # TypeScript → lib/
```

源码在 `src/`，构建产物 `lib/` 随包发布。改源码后不要手改 `lib/`，以构建结果为准。

## License

MIT

---

- 🐛 Issues：<https://github.com/Miseat/koishi-plugin-qq-group-manager/issues>
- 📦 npm：<https://www.npmjs.com/package/@nestim/koishi-plugin-qq-group-manager>
- 📝 更新日志：[CHANGELOG.md](https://github.com/Miseat/koishi-plugin-qq-group-manager/blob/master/CHANGELOG.md)
