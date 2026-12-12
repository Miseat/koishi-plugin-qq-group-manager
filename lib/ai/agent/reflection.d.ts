/**
 * Agent 异步误判反思模块（纯 TypeScript，零 Koishi 依赖）。
 *
 * 当一条 AI 管控决策被管理员撤销（revoked）或踢人提议被驳回（rejected）时，
 * 异步总结一条精炼的“防误伤边界/群内黑话经验”，供写回记忆库（可随时软失效）。
 * 内置每群每小时限流，避免连续撤销时放大 token 消耗。
 */
import type { ToolChatCaller } from '../tools/types';
export interface ReflectionInput {
    decisionId: string;
    groupId: string;
    userName: string;
    action: string;
    snippet: string;
    originalReason: string;
    revokeReason: string;
    model?: string;
}
export interface ReflectionResult {
    ok: boolean;
    shouldRemember: boolean;
    category: string;
    note: string;
    error?: string;
}
export declare class ReflectionRateLimiter {
    private readonly maxPerHour;
    private readonly buckets;
    constructor(maxPerHour?: number);
    allow(groupId: string, now?: number): boolean;
}
export declare function reflectOnRevokedDecision(caller: ToolChatCaller, input: ReflectionInput): Promise<ReflectionResult>;
export interface DialogueReflectionSignal {
    trigger: 'user_correction' | 'pass_followup';
    userText: string;
    previousBotReply?: string;
    missedText?: string;
}
/**
 * 低成本对话反思触发检测（零模型调用，不做每轮自检）：
 * - 仅在明确纠正信号或 <pass/> 后 60s 内同用户追问时触发；
 * - 正常闲聊、纯表情、无人反驳的回答一律不触发。
 */
export declare function detectDialogueReflectionSignal(params: {
    text: string;
    userId: string;
    mention?: boolean;
    followup?: boolean;
    quotedBotReply?: string;
    lastBotReply?: string;
    lastPass?: {
        userId: string;
        text: string;
        at: number;
    } | null;
    now?: number;
}): DialogueReflectionSignal | null;
export interface DialogueReflectionInput {
    groupId: string;
    signal: DialogueReflectionSignal;
    model?: string;
}
export declare function reflectOnDialogue(caller: ToolChatCaller, input: DialogueReflectionInput): Promise<ReflectionResult>;
