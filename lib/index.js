"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.Config = exports.name = void 0;
exports.apply = apply;
const koishi_1 = require("koishi");
const service_1 = require("./service");
exports.name = 'nestim-qq-group-manager';
exports.Config = koishi_1.Schema.intersect([
    koishi_1.Schema.object({
        command: koishi_1.Schema.string().default('[bot]').description('菜单指令：单独发送该前缀即返回命令菜单（菜单内容仅英文与数字）。'),
        cmdMute: koishi_1.Schema.string().default('[mute]').description('禁言指令前缀，用法：[mute] qq|@某人 duration [reason]。时长必填，原因选填。'),
        cmdUnmute: koishi_1.Schema.string().default('[unmute]').description('解除禁言指令前缀，用法：[unmute] qq|@某人 [reason]。'),
        cmdKick: koishi_1.Schema.string().default('[kick]').description('踢人指令前缀，用法：[kick] qq|@某人 [reason]。'),
        cmdMemory: koishi_1.Schema.string().default('[memory]').description('记忆指令前缀，用法：[memory] content 保存 / [memory] list 列出 / [memory] search keyword 查询 / [memory] delete keyword 删除。'),
        cmdBan: koishi_1.Schema.string().default('[ban]').description('拉黑指令前缀，用法：[ban] qq|@某人 [reason]。'),
        cmdUnban: koishi_1.Schema.string().default('[unban]').description('解除拉黑指令前缀，用法：[unban] qq|@某人 [reason]。'),
        cmdBanList: koishi_1.Schema.string().default('[banlist]').description('黑名单查询指令前缀，单独发送即列出本群黑名单。'),
        cmdCustom: koishi_1.Schema.string().default('[custom]').description('自定义指令集前缀，用法：[custom]。未配置自定义指令时提示「目前还没有指令」。'),
        cmdVersion: koishi_1.Schema.string().default('[Version]').description('插件信息指令前缀，用法：[Version]。返回当前版本、作者、GitHub 与 npm 地址。'),
        platformFilter: koishi_1.Schema.array(String).default(['onebot']).description('允许启用管理功能的平台列表。'),
        dryRun: koishi_1.Schema.boolean().default(false).description('演练模式：仅输出计划动作，不执行群管理操作。'),
    }).description('基础设置'),
    koishi_1.Schema.object({
        bannedWords: koishi_1.Schema.array(String).role('table').default([]).description('违禁词列表。支持顺序模糊匹配（如“领红包”可命中“领xxx元红包”）。可用“关键词|分值”自定义权重，分值越高越容易单独触发。'),
        bannedWordScoreThreshold: koishi_1.Schema.natural().min(1).max(100).default(70).description('违禁词评分触发阈值：整条消息累计得分达到该值才触发管控（默认 70）。'),
        strongKeywords: koishi_1.Schema.array(String).role('table').default([]).description('强关键词列表：命中即可触发管控，且【无视白名单豁免】。用于「有没有美女」这类与招新无关的骚扰/找对象话术——即使消息里带了「宣传部」等白名单词也照样命中，堵住「附一个白名单词即可绕过管控」的漏洞。支持“关键词|分值”语法，与违禁词共用同一评分阈值。'),
        blockCardMessage: koishi_1.Schema.boolean().default(true).description('是否禁止卡片消息（json/xml）。'),
        blockForwardMessage: koishi_1.Schema.boolean().default(true).description('是否禁止合并转发消息（forward）。'),
        autoDeleteViolation: koishi_1.Schema.boolean().default(true).description('违规消息是否自动撤回。'),
        sendViolationNotice: koishi_1.Schema.boolean().default(true).description('处理违规消息后是否在群内发送提示。'),
        groupRules: koishi_1.Schema.array(koishi_1.Schema.object({
            guildId: koishi_1.Schema.string().required().description('群号。'),
            ai: koishi_1.Schema.object({
                enableAiReply: koishi_1.Schema.boolean().description('该群是否启用 AI 回复（留空则跟随全局设置）。'),
                aiMessageThreshold: koishi_1.Schema.natural().description('该群触发的消息数阈值（留空跟随全局 aiMessageThreshold）。'),
                aiRandomReplyProbability: koishi_1.Schema.percent().description('该群随机触发概率（0~1，控制台按百分比显示；留空跟随全局）。'),
                aiPseudoRandom: koishi_1.Schema.boolean().description('该群是否启用伪随机（连续未命中逐步提高概率；留空跟随全局）。'),
                aiPseudoRandomStep: koishi_1.Schema.number().min(0).max(1).step(0.001).description('该群伪随机每次未命中增加的概率（留空跟随全局）。'),
                aiMinReplyIntervalSeconds: koishi_1.Schema.natural().description('该群模型调用冷却（秒；留空跟随全局 aiMinReplyIntervalSeconds）。'),
                aiCooldownNotice: koishi_1.Schema.boolean().description('该群被 @ 但处于冷却时是否提示还剩多久（留空跟随全局）。'),
            }).description('AI 回复策略'),
            words: koishi_1.Schema.object({
                bannedWords: koishi_1.Schema.array(String).role('table').default([]).description('该群专属违禁词列表（同样支持“关键词|分值”与顺序模糊匹配）。'),
                strongKeywords: koishi_1.Schema.array(String).role('table').description('该群强关键词（留空则跟随全局设置）。命中后无视白名单豁免，用于堵住「附一个白名单词即可绕过管控」的漏洞。'),
                whitelistKeywords: koishi_1.Schema.array(String).role('table').default([]).description('该群违禁词白名单：消息只要命中其中任意一个关键词，就整条跳过违禁词评分（用于校学生会招新等允许的宣传场景）。'),
                whitelistOnlyOwners: koishi_1.Schema.boolean().default(false).description('白名单是否仅对群主/管理员生效。关闭时所有群成员命中白名单均可豁免。'),
            }).description('违禁词三重闸门'),
            moderation: koishi_1.Schema.object({
                blockCardMessage: koishi_1.Schema.boolean().default(true).description('该群是否禁止卡片消息（json/xml）。'),
                blockForwardMessage: koishi_1.Schema.boolean().default(true).description('该群是否禁止合并转发消息（forward）。'),
                autoDeleteViolation: koishi_1.Schema.boolean().default(true).description('该群违规消息是否自动撤回。'),
                sendViolationNotice: koishi_1.Schema.boolean().default(true).description('该群违规后是否发送群内提示。'),
                autoMuteEnabled: koishi_1.Schema.boolean().description('该群是否启用自动禁言（留空则跟随全局设置）。'),
                autoMuteThreshold: koishi_1.Schema.natural().description('该群触发自动禁言的违规次数（留空则跟随全局设置）。'),
                autoMuteMinutes: koishi_1.Schema.natural().description('该群自动禁言的时长（分钟，留空则跟随全局设置）。'),
                autoKickEnabled: koishi_1.Schema.boolean().description('该群是否启用自动踢人（留空则跟随全局设置）。'),
                autoKickThreshold: koishi_1.Schema.natural().description('该群触发自动踢人的违规次数（留空则跟随全局设置）。'),
                autoViolationWindowMinutes: koishi_1.Schema.natural().description('该群违规计数统计窗口（分钟，留空则跟随全局设置）。'),
                enableJoinRequestReview: koishi_1.Schema.boolean().description('该群是否启用入群审核（留空则跟随全局设置）。'),
                blacklistEnabled: koishi_1.Schema.boolean().description('该群是否启用黑名单（留空则跟随全局 enableBlacklist；即使全局关闭，此处设为 true 也能单独启用）。'),
            }).description('消息管控'),
            // 以下为 1.7.4 及以前的扁平字段，保留用于兼容历史配置，不在界面显示
            enableAiReply: koishi_1.Schema.boolean().hidden(),
            aiMessageThreshold: koishi_1.Schema.natural().hidden(),
            aiRandomReplyProbability: koishi_1.Schema.percent().hidden(),
            aiPseudoRandom: koishi_1.Schema.boolean().hidden(),
            aiPseudoRandomStep: koishi_1.Schema.number().min(0).max(1).step(0.001).hidden(),
            aiMinReplyIntervalSeconds: koishi_1.Schema.natural().hidden(),
            aiCooldownNotice: koishi_1.Schema.boolean().hidden(),
            bannedWords: koishi_1.Schema.array(String).role('table').hidden(),
            whitelistKeywords: koishi_1.Schema.array(String).role('table').hidden(),
            strongKeywords: koishi_1.Schema.array(String).role('table').hidden(),
            whitelistOnlyOwners: koishi_1.Schema.boolean().hidden(),
            blockCardMessage: koishi_1.Schema.boolean().hidden(),
            blockForwardMessage: koishi_1.Schema.boolean().hidden(),
            autoDeleteViolation: koishi_1.Schema.boolean().hidden(),
            sendViolationNotice: koishi_1.Schema.boolean().hidden(),
            autoMuteEnabled: koishi_1.Schema.boolean().hidden(),
            autoMuteThreshold: koishi_1.Schema.natural().hidden(),
            autoMuteMinutes: koishi_1.Schema.natural().hidden(),
            autoKickEnabled: koishi_1.Schema.boolean().hidden(),
            autoKickThreshold: koishi_1.Schema.natural().hidden(),
            autoViolationWindowMinutes: koishi_1.Schema.natural().hidden(),
            enableJoinRequestReview: koishi_1.Schema.boolean().hidden(),
            blacklistEnabled: koishi_1.Schema.boolean().hidden(),
        })).role('table').default([]).description('按群覆盖策略（AI 回复、违禁词、消息管控各自独立；未命中群号时使用全局默认）。'),
    }).description('消息管控'),
    koishi_1.Schema.object({
        enableAutoMute: koishi_1.Schema.boolean().default(false).description('启用自动禁言：成员在统计窗口内累计违规达到阈值后自动禁言。'),
        autoMuteViolationThreshold: koishi_1.Schema.natural().default(3).description('触发自动禁言所需的累计违规次数。'),
        autoMuteMinutes: koishi_1.Schema.natural().default(10).description('自动禁言的时长（分钟）。'),
        enableAutoKick: koishi_1.Schema.boolean().default(false).description('启用自动踢人：成员在统计窗口内累计违规达到阈值后自动移出群聊。'),
        autoKickViolationThreshold: koishi_1.Schema.natural().default(5).description('触发自动踢人所需的累计违规次数。'),
        autoViolationWindowMinutes: koishi_1.Schema.natural().default(60).description('违规计数统计窗口（分钟）：窗口内连续违规才累计，超时未违规则重新计数。'),
    }).description('自动管控'),
    koishi_1.Schema.object({
        enableMemory: koishi_1.Schema.boolean().default(true).description('启用记忆库：群内发送 [memory] 内容 保存，[memory] search 关键词 查询、[memory] delete 关键词 删除，AI 回复可引用。'),
        memoryBackend: koishi_1.Schema.union([
            koishi_1.Schema.const('md').description('传统 MD 文件（默认，兼容现有 Memory_*.md）'),
            koishi_1.Schema.const('sqlite').description('SQLite（需要 qqgm-memory 管理/迁移；切换前请备份）'),
        ]).default('md').description('记忆存储后端。默认 md；切到 sqlite 后由 qqgm-memory 管理。databaseBackend=qqgm-sqlite 时此项忽略。'),
        memoryDbFile: koishi_1.Schema.string().default('data/qqgm-memory.sqlite').description('SQLite 记忆库文件（相对 Koishi 数据目录）。'),
        memoryFileName: koishi_1.Schema.string().default('Memory.md').description('记忆库基础文件名（保存在 Koishi 数据目录）。按作用域分文件时用它作为前缀，例如 Memory.md → Memory_123456_群聊.md。'),
        memoryPerScope: koishi_1.Schema.boolean().default(true).description('按私聊/群聊分开存储：群聊写 Memory_<群号>_群聊.md，私聊写 Memory_<QQ号>_私聊.md。关闭则所有会话共用单文件（旧行为）。'),
        memoryInAi: koishi_1.Schema.boolean().default(true).description('AI 回复/识图时是否参考记忆库内容（只读当前会话对应的文件）。'),
        memoryAutoLearn: koishi_1.Schema.boolean().default(false).description('自动归纳：上下文挤满后，把被挤出的消息总结成记忆。归纳逻辑已内置在主插件，不再需要额外插件。'),
        memoryAutoLearnGroups: koishi_1.Schema.array(String).role('table').default([]).description('自动归纳生效的群号/QQ号白名单；留空表示全部生效。'),
        memoryLearnIdleHours: koishi_1.Schema.natural().min(1).max(72).default(8).description('空闲兜底：距最后一条消息超过这么多小时且期间有新消息，就归纳一次。一直没新消息则不触发。'),
        memoryLearnThresholdScale: koishi_1.Schema.number().min(1).max(10).step(0.5).default(1).description('归纳阈值 = aiContextWindow × 该倍数。填 1 表示攒满一个上下文窗口就归纳。'),
        memoryLearnMaxChars: koishi_1.Schema.natural().min(40).max(300).default(150).description('单条自动记忆的字数上限。'),
        memoryLearnPushBack: koishi_1.Schema.boolean().default(true).description('归纳后把结果回推到原会话：私聊发私聊、群聊发对应群。'),
        memoryLearnDuplicateThreshold: koishi_1.Schema.number().min(0.3).max(0.95).step(0.05).default(0.55).description('与已有记忆相似度超过该值就跳过，避免同一件事反复记。'),
        memoryLearnDailyLimit: koishi_1.Schema.natural().min(1).max(200).default(30).description('每个作用域每天最多归纳几次，防止刷模型额度。'),
        memoryLearnConsolidate: koishi_1.Schema.boolean().default(true).description('自动归纳压缩：每累计 N 条就合并成一条更短的记忆，避免记忆越堆越长、反复占用提示词。'),
        memoryLearnConsolidateEvery: koishi_1.Schema.natural().min(2).max(20).default(5).description('每多少条自动记忆压缩一次（默认 5）。'),
        memoryLearnMaxEntries: koishi_1.Schema.natural().min(1).max(100).default(15).description('自动归纳记忆的条数上限（不含手动 [memory] 保存的内容）；超过后会强制压缩。'),
        memoryLearnConsolidateMaxChars: koishi_1.Schema.natural().min(40).max(300).default(90).description('压缩后单条记忆的字数上限。'),
        memoryLearnModel: koishi_1.Schema.string().default('').description('自动归纳/压缩使用的模型（留空沿用 aiModel）。可用更便宜的模型降低开销。'),
    }).description('记忆库'),
    koishi_1.Schema.object({
        enableBlacklist: koishi_1.Schema.boolean().default(true).description('全局黑名单系统开关。单个群未单独设置时跟随此值；单个群设置后以该群为准（全局关着也能为某群单独开启）。'),
        blacklistFileName: koishi_1.Schema.string().default('banMember.md').description('黑名单文件名（保存在 Koishi 数据目录，可用控制台左侧「探索器 Explorer」查看/编辑）。'),
        banCommand: koishi_1.Schema.string().default('[ban]').description('（兼容字段）黑名单指令前缀，等同 cmdBan。'),
        banKickOnJoin: koishi_1.Schema.boolean().default(true).description('有人入群时是否自动比对黑名单，命中则立即踢出并提示。'),
        banRecordOnKick: koishi_1.Schema.boolean().default(true).description('有人被移出群聊时是否自动把被踢者加入黑名单。只处理明确判定为「被踢」的事件（subtype=passive/kick），主动退群（leave/quit）与 subtype 缺失一律不记录；bot 自己永不记入。设为 false 则关闭该自动拉黑，只保留手动 [ban]。'),
    }).description('黑名单'),
    koishi_1.Schema.object({
        databaseBackend: koishi_1.Schema.union([
            koishi_1.Schema.const('builtin').description('内置：记忆按 memoryBackend，黑名单用 banMember_*.md，词库用本页配置'),
            koishi_1.Schema.const('qqgm-sqlite').description('统一数据库：需先安装并启用 qqgm-sqlite 插件；记忆/黑名单/词库写入同一个 SQLite'),
        ]).default('builtin').description('存储后端。切到 qqgm-sqlite 后，记忆库、黑名单、违禁词/强关键词/白名单词统一走 qqgm-sqlite；未检测到该插件时自动回退内置存储。'),
    }).description('数据库'),
    koishi_1.Schema.object({
        enableSelfGag: koishi_1.Schema.boolean().default(true).description('启用口球娱乐：普通成员对自己使用 mute/gag 时随机 1~60 分钟禁言。'),
        enableUnauthorizedMutePunish: koishi_1.Schema.boolean().default(true).description('启用违规惩罚：普通成员反复尝试禁言他人时禁言本人。'),
        unauthorizedMuteAttemptThreshold: koishi_1.Schema.natural().default(2).description('触发惩罚所需的违规禁言次数。'),
        unauthorizedMuteWindowMinutes: koishi_1.Schema.natural().default(10).description('违规计数统计窗口（分钟）。'),
        unauthorizedMutePunishMinMinutes: koishi_1.Schema.natural().default(1).description('惩罚禁言最小分钟数。'),
        unauthorizedMutePunishMaxMinutes: koishi_1.Schema.natural().default(10).description('惩罚禁言最大分钟数。'),
    }).description('娱乐设置'),
    koishi_1.Schema.object({
        enableRepeater: koishi_1.Schema.boolean().default(false).description('启用群聊复读：连续相同消息达到阈值时 bot 复读一次。'),
        repeaterThreshold: koishi_1.Schema.natural().default(3).description('触发复读所需连续相同消息次数。'),
        repeaterCooldownSeconds: koishi_1.Schema.natural().default(90).description('同一内容再次允许复读的冷却时间（秒）。'),
        repeaterEnableGetMsgRefetch: koishi_1.Schema.boolean().default(true).description('复读图片缺少可发送引用时，是否通过 get_msg 回查原消息提取图片引用。'),
        enableJoinRequestReview: koishi_1.Schema.boolean().default(true).description('收到新的入群申请时，自动在群内发起管理员审核。'),
        joinRequestReviewTtlMinutes: koishi_1.Schema.natural().default(30).description('入群申请审核编号的有效期（分钟）。'),
        pendingJoinFileName: koishi_1.Schema.string().default('JoinRequests.md').description('待审入群申请的落盘文件名（保存在 Koishi 数据目录）。插件会把待审单写入该文件，重启后自动恢复，超过有效期或已处理的会被清理。'),
    }).description('群聊互动'),
    koishi_1.Schema.object({
        customCommands: koishi_1.Schema.array(koishi_1.Schema.object({
            trigger: koishi_1.Schema.string().required().description('触发词，需用方括号包裹，如 [hello]。只有整条消息与之完全相同（忽略首尾空白）才会触发。无任何自定义指令时，[custom] 会提示「目前还没有指令」。'),
            replies: koishi_1.Schema.array(String).role('table').default([]).description('回复内容，可配置多条。每条支持 {user} 发送者昵称、{at} @发送者、{group} 群号。'),
            enabled: koishi_1.Schema.boolean().default(true).description('是否启用该命令。'),
            groups: koishi_1.Schema.array(String).role('table').default([]).description('限定生效的群号；留空表示所有群生效。'),
            randomReply: koishi_1.Schema.boolean().default(false).description('配置多条回复时：开启则随机选一条，关闭则按顺序轮换。'),
            quote: koishi_1.Schema.boolean().default(false).description('回复时是否引用触发的那条消息。'),
            cooldownSeconds: koishi_1.Schema.natural().default(0).description('同一群内该命令的冷却时间（秒，0 表示不限制）。'),
            logHit: koishi_1.Schema.boolean().default(true).description('命中时是否写入日志。'),
        })).role('table').default([]).description('自定义命令：检测到指定命令后输出预设消息（触发后不再走 AI 回复）。'),
    }).description('自定义命令'),
    koishi_1.Schema.object({
        enableAiReply: koishi_1.Schema.boolean().default(false).description('全局 AI 回复开关（当 aiReplyRequireGroupRule 关闭时，未单独配置的群会回落到此值）。'),
        aiReplyRequireGroupRule: koishi_1.Schema.boolean().default(true).description('AI 回复是否要求该群已单独配置：开启后，未出现在 groupRules 里的群一律不启用 AI 回复（推荐）。'),
        aiProvider: koishi_1.Schema.union([
            koishi_1.Schema.const('openai-compatible').description('OpenAI 兼容接口（OpenAI/火山引擎/Codex API/Auth 等）'),
            koishi_1.Schema.const('gemini').description('Gemini 原生接口（Google Generative Language API）'),
        ]).role('radio').default('openai-compatible').description('AI 服务提供方式。'),
        aiApiKey: koishi_1.Schema.string().role('secret').default('').description('AI 接口密钥（API Key）。'),
        aiBaseUrl: koishi_1.Schema.string().default('https://api.openai.com/v1').description('接口基础地址（OpenAI 兼容模式需以 /v1 结尾；Gemini 模式可留默认）。'),
        aiModel: koishi_1.Schema.string().default('gpt-4o-mini').description('模型名称，如 gpt-4o-mini / doubao-1.5-lite / gemini-2.0-flash。'),
        aiAgentName: koishi_1.Schema.string().default('bot').description('默认智能体自称（可在配置页修改）。'),
        aiCooldownNotice: koishi_1.Schema.boolean().default(true).description('被 @ 但处于模型调用冷却时，是否在群里提示还剩多久（纯本地消息，不调用模型）。'),
        aiCooldownNoticeText: koishi_1.Schema.string().default('还在冷却，{seconds} 秒后再叫我。').description('冷却提示文案，可用 {seconds} 与 {minutes} 占位。'),
        aiCooldownNoticeIntervalSeconds: koishi_1.Schema.natural().min(0).max(600).default(20).description('同一群两次冷却提示的最小间隔（秒），防止连续 @ 刷屏；0 = 不限制。'),
        aiIdleTopicMinutes: koishi_1.Schema.natural().min(0).max(1440).default(120).description('群内无消息多少分钟后主动抛话题；0=关闭。'),
        aiIdleTopicMinHour: koishi_1.Schema.natural().min(0).max(23).default(9).description('主动话题允许的最早小时（0-23）。'),
        aiIdleTopicMaxHour: koishi_1.Schema.natural().min(0).max(24).default(23).description('主动话题允许的最晚小时（不含）。'),
        aiIdleTopicCooldownMinutes: koishi_1.Schema.natural().min(1).max(1440).default(60).description('两次主动话题之间的最小间隔（分钟）。'),
        aiIdleTopicWebSearch: koishi_1.Schema.boolean().default(true).description('主动话题前先搜一次（优先用最近聊天内容做 query，没有上下文就搜当天热点）；搜不到或无关会自动忽略。'),
        aiSystemPrompt: koishi_1.Schema.string().role('textarea').default('你是群聊中的友好机器人，请简洁、自然、符合中文互联网语境地回复。').description('默认系统提示词。'),
        aiActivePersona: koishi_1.Schema.string().default('').description('启用的人格 ID（为空时使用默认自称与默认提示词）。'),
        aiPersonas: koishi_1.Schema.array(koishi_1.Schema.object({
            id: koishi_1.Schema.string().required().description('人格 ID（唯一）。'),
            selfName: koishi_1.Schema.string().default('').description('该人格的自称（留空则使用默认自称）。'),
            prompt: koishi_1.Schema.string().role('textarea').default('').description('该人格系统提示词（留空则使用默认提示词）。'),
        })).role('table').default([]).description('可保存多个人格配置，按 aiActivePersona 切换。'),
        aiReplyMode: koishi_1.Schema.union([
            koishi_1.Schema.const('threshold').description('只看消息数：累计达到阈值才触发（不看概率）'),
            koishi_1.Schema.const('random').description('只看概率：每条消息掷一次骰（不看消息数）'),
            koishi_1.Schema.const('hybrid').description('两者都要满足：先累计到阈值，再按概率掷中'),
        ]).role('radio').default('hybrid').description('AI 触发策略：threshold 只看消息数、random 只看概率、hybrid 两者都要满足。@点名与点名后跟随会越过这些闸门。是否真正接话由模型在回复时用 <pass/> 自行决定。'),
        aiMessageThreshold: koishi_1.Schema.natural().default(16).description('阈值触发所需累计消息数。threshold / hybrid 模式下未达此数一律不触发；计数器在模型给出回复或主动放弃后清零。'),
        aiRandomReplyProbability: koishi_1.Schema.percent().default(0.08).description('随机触发概率（每条消息掷一次骰）。random / hybrid 模式下未掷中直接跳过，不会调用 AI 接口。填 0 等同于关闭随机触发。'),
        aiPseudoRandom: koishi_1.Schema.boolean().default(true).description('伪随机：随机触发没命中时，下一次概率按步长累加（命中后归零），加到 1 时必定回复，避免真随机长期不触发。'),
        aiPseudoRandomStep: koishi_1.Schema.number().min(0).max(1).step(0.001).default(0.01).description('伪随机每次未命中增加的概率（默认 0.01 = 1%）。只在真正掷骰且未命中时累加，冷却/阈值跳过不算。'),
        aiMinReplyIntervalSeconds: koishi_1.Schema.natural().default(45).description('同一群两次真正调用模型的最短间隔（秒）。'),
        aiContextWindow: koishi_1.Schema.natural().default(30).description('参与推理的最近消息条数（建议 20~40；太小会导致模型看不到前文）。'),
        persistAiState: koishi_1.Schema.boolean().default(true).description('重启插件后恢复最近上下文、未归纳的消息桶、计数与冷却（保存到 data/qqgm-ai-state.json，只存文本、不存图片）。关闭则每次重启都从头开始。'),
        aiContextMaxChars: koishi_1.Schema.natural().min(0).max(20000).default(0).description('历史上下文的字数上限：超过后从最旧的消息开始丢（至少保留最近 4 条）。0 = 不限。想省 token 可设 2500~3500。'),
        aiStyleMaxChars: koishi_1.Schema.natural().min(0).max(20000).default(0).description('外部插件注入的「说话风格」段每条最多保留多少字。0 = 不限。风格 skill 很长时可设 1200~1800 显著省 token。'),
        aiTemperature: koishi_1.Schema.number().min(0).max(2).step(0.1).default(0.8).description('生成温度（0~2）。群聊接话建议 0.7~0.9，过高会跑题、复述、发散。'),
        aiMaxOutputTokens: koishi_1.Schema.natural().min(100).max(131072).default(1500).description('思考 + 回答的总 token 上限（API 的 max_tokens，不是只限制正文）。思考模式开启时思维链也计入这里：设得太小，预算会被思考吃掉、正文被截断；设得太大则单次成本上限更高。群聊接话建议 1000~2000。'),
        aiMaxReplyChars: koishi_1.Schema.natural().min(20).max(500).default(120).description('单条回复的最大字符数，超出会在句末截断。'),
        aiQuoteReplyMode: koishi_1.Schema.union([
            koishi_1.Schema.const('random').description('随机决定'),
            koishi_1.Schema.const('always').description('总是引用'),
            koishi_1.Schema.const('never').description('从不引用'),
        ]).role('radio').default('random').description('AI 回复是否引用触发它的那条消息。'),
        aiQuoteReplyProbability: koishi_1.Schema.number().min(0).max(1).step(0.05).default(0.5).hidden().description('引用概率（仅 random 模式生效）。'),
        aiReadForwardMessage: koishi_1.Schema.boolean().default(true).description('读取合并转发聊天记录的内容，作为上下文的一部分。'),
        aiForwardMaxNodes: koishi_1.Schema.natural().min(1).max(50).default(20).description('单条合并转发最多读取多少条子消息。'),
        aiEnableImageRecognition: koishi_1.Schema.boolean().default(true).description('是否启用图片识别（支持时将图片一并发送给模型；不支持的模型会自动降级为纯文本）。'),
        aiImageMaxCount: koishi_1.Schema.natural().default(2).description('每次最多发送给模型的图片数量。'),
        aiImageBudgetMs: koishi_1.Schema.natural().min(500).max(20000).default(6000).description('图片下载/转换的总时间预算（毫秒）。超时直接跳过图片，避免拖慢回复。'),
        aiWebSearchEnabled: koishi_1.Schema.boolean().default(true).description('启用联网搜索：使用当前 API Key 调用 DeepSeek Search API；API 不支持时自动回退为普通回复。'),
        aiWebSearchMode: koishi_1.Schema.union([
            koishi_1.Schema.const('auto').description('自动：只搜明确的问题/时效性内容'),
            koishi_1.Schema.const('always').description('每次都搜'),
            koishi_1.Schema.const('off').description('关闭'),
        ]).role('radio').default('auto').description('联网搜索触发方式。'),
        aiWebSearchMaxResults: koishi_1.Schema.natural().min(1).max(10).default(5).description('每次联网搜索取几条结果。'),
        aiWebSearchTimeoutMs: koishi_1.Schema.natural().min(500).max(15000).default(4000).description('搜索请求超时（毫秒）。'),
        aiWebSearchMaxPerHour: koishi_1.Schema.natural().min(0).max(100).default(10).description('每个群每小时最多搜索次数；0=不限。命中缓存不占次数。'),
        aiWebSearchCacheMinutes: koishi_1.Schema.natural().min(0).max(1440).default(10).description('相同 query 的结果缓存分钟数；0=不缓存。'),
        aiPageReadEnabled: koishi_1.Schema.boolean().default(true).description('用户明确给出链接，或明确要求“仔细查/进去看”时，读取网页正文（GitHub issue/PR/仓库走 API，npm 包走 registry，其它网页走 DeepSeek Fetch）。关闭后只做摘要搜索。'),
        aiPageReadMaxPages: koishi_1.Schema.natural().min(1).max(5).default(2).description('一次明确要求最多读取几个页面。'),
        aiPageReadMaxChars: koishi_1.Schema.natural().min(1000).max(20000).default(6000).description('读取网页时注入提示词的正文总字数上限。'),
        aiPageReadTimeoutMs: koishi_1.Schema.natural().min(2000).max(30000).default(8000).description('单个页面读取超时（毫秒）。'),
        aiGitHubToken: koishi_1.Schema.string().role('secret').default('').description('可选：GitHub Token，用于提高 issue/仓库 API 的调用限额；留空则匿名访问。'),
        aiRequestTimeoutSeconds: koishi_1.Schema.natural().min(5).max(120).default(20).description('单次模型请求超时（秒）。'),
        aiDebugPrompt: koishi_1.Schema.boolean().default(false).description('调试：把最终系统提示词与用户提示词写入日志（排查"答非所问"时打开，平时关闭）。'),
        aiEnableDirectMentionTrigger: koishi_1.Schema.boolean().default(true).description('消息命中智能体名字时是否忽略阈值直接触发回复。'),
        aiEnableFollowupAfterMention: koishi_1.Schema.boolean().default(true).description('点名触发后，是否跟随该用户一段时间继续对话。'),
        aiFollowupWindowSeconds: koishi_1.Schema.natural().default(120).description('点名后跟随该用户的持续时间（秒）。'),
        aiFollowupMaxTurns: koishi_1.Schema.natural().default(3).description('一次点名会话最多继续回复轮数。'),
    }).description('AI 回复'),
    koishi_1.Schema.object({
        allowedUserIds: koishi_1.Schema.array(String).role('table').default([]).description('允许直接使用群管理命令的账号 ID 白名单。命中即通过，不再校验群内角色。'),
        allowGroupOwner: koishi_1.Schema.boolean().default(true).description('是否允许群主使用管理命令。'),
        allowGroupAdmin: koishi_1.Schema.boolean().default(true).description('是否允许群管理员使用管理命令。'),
        requireBotOwnerForAdmin: koishi_1.Schema.boolean().default(true).description('是否要求 bot 在当前群具备群主或管理员身份才放行群管指令（默认开启）。这是「执行能力」校验，与操作者身份无关；关闭后跳过该步。'),
        allowAdminBypassWhitelistMute: koishi_1.Schema.boolean().default(true).description('白名单目标禁言保护开关：开启后允许群主/管理员对其执行禁言。'),
    }).description('权限设置'),
    koishi_1.Schema.object({
        logCommandResult: koishi_1.Schema.boolean().default(true).description('记录所有群管指令的执行结果到日志。'),
        logAuthCheck: koishi_1.Schema.boolean().default(true).description('记录白名单/群主/管理员鉴权过程到日志。'),
    }).description('日志设置'),
]);
function apply(ctx, config) {
    const service = new service_1.QQGroupManagerService(ctx, config);
    // 所有插件加载完再探测统一数据库，避免 qqgm-sqlite 晚于主插件挂载
    ctx.on('ready', () => {
        service.initDatabase();
    });
    const dispose = ctx.permissions.define('qqgm-admin', {
        check: async (_data, session) => {
            const result = await service.canUseAdminCommand(session);
            return result.ok;
        },
    });
    ctx.on('dispose', () => {
        dispose();
    });
    // 卸载/重启时先把待审入群申请刷盘，避免内存单丢失
    ctx.on('dispose', () => {
        service.flushPendingJoinRequests();
    });
}
