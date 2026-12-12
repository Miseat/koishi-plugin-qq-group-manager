/**
 * AI 自动群消息管控引擎（纯 TypeScript，零 Koishi 依赖）。
 *
 * 定位：
 * - 在规则粗筛之后运行：规则已处理的消息绝不二次送审；
 * - 专门捕捉规则漏网的谐音词、变体、拆字、含义相近的广告/引流/骚扰/辱骂，以及夹带白名单词绕过的违规消息；
 * - 复用 `src/ai/tools/loop.ts` 的有界 Tool Calling，由大模型自主调用受控工具：
 *   `no_action` / `warn_member` / `delete_message` / `mute_member` / `propose_kick`；
 * - 踢人永远不直接执行，只通过 `propose_kick` 进入管理员/群主/插件主人审批闭环。
 */
import type { ToolChatCaller } from '../tools/types';
export type AiModerationMode = 'hybrid' | 'all';
export type ModerationActionKind = 'none' | 'warn' | 'delete' | 'mute' | 'propose_kick';
export interface AiModerationInput {
    groupId: string;
    userId: string;
    userName: string;
    messageId: string;
    text: string;
    bannedWords: string[];
    strongKeywords: string[];
    whitelistKeywords: string[];
    recentContext: string[];
    recentViolationCount: number;
    /** 由结果回灌生成的衰减风险摘要（只认 upheld，防确认偏差） */
    userRiskSummary?: string;
    /** 规则粗筛产生的低分疑似提示（如未达阈值但有部分命中，或因白名单放行） */
    ruleHint?: string;
    maxMuteMinutes: number;
    allowDelete: boolean;
    allowKickPropose: boolean;
    dryRun: boolean;
    temperature?: number;
    maxTokens?: number;
    model?: string;
    traceId?: string;
}
export interface AiModerationDecision {
    ok: boolean;
    handled: boolean;
    action: ModerationActionKind;
    deleteMessage: boolean;
    muteMinutes: number;
    reason: string;
    severity: 'low' | 'medium' | 'high';
    dryRun: boolean;
    error?: string;
}
/**
 * 规则粗筛未命中后的轻量入审判定：
 * 不做关键词字典拦截——仅过滤空消息与纯无意义短语气词，
 * 其余消息一律交由大模型结合语境与违禁词/白名单语义自行判断。
 */
export declare function shouldScreenWithAi(params: {
    text: string;
    mode?: AiModerationMode;
    hasRulePartialHit?: boolean;
    whitelistBypassed?: boolean;
    hasLinkOrCard?: boolean;
}): {
    screen: boolean;
    reason: string;
};
export declare function evaluateModerationWithAi(caller: ToolChatCaller, input: AiModerationInput): Promise<AiModerationDecision>;
