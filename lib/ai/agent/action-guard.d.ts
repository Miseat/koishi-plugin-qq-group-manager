/**
 * 防“嘴上执行”护栏（纯 TypeScript，零 Koishi 依赖）。
 *
 * 防止管理员对话里大模型嘴上声称“已撤回 / 连 nmsl 一块儿清了 / 已禁言”，
 * 但实际上根本没调用 `delete_message` / `mute_member` / `unmute_member` / `propose_kick`。
 */
import type { ToolTraceEntry } from '../tools/types';
export interface UnverifiedClaimResult {
    claimed: boolean;
    actionKind: 'none' | 'delete' | 'mute' | 'unmute' | 'kick' | 'memory' | 'notice' | 'extra_admin' | 'fun';
}
export declare function detectUnverifiedActionClaim(replyText: string, traces?: ToolTraceEntry[]): UnverifiedClaimResult;
