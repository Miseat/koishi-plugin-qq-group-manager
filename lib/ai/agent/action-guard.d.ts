/**
 * 防“嘴上执行”护栏（纯 TypeScript，零 Koishi 依赖）。
 *
 * 防止大模型嘴上声称“已记进记忆库 / 已整理记忆 / 已查了记录 / 已联网搜了 / 已撤回 / 已禁言”，
 * 但实际上根本没调用对应工具，或工具返回了 `{ ok: false }` 失败结果。
 */
import type { ToolTraceEntry } from '../tools/types';
export type ActionGuardKind = 'none' | 'delete' | 'mute' | 'unmute' | 'kick' | 'memory' | 'memory_save' | 'memory_maintain' | 'memory_read' | 'web' | 'notice' | 'extra_admin' | 'fun';
export interface UnverifiedClaimResult {
    claimed: boolean;
    actionKind: ActionGuardKind;
    requiredTools: string[];
}
/** 判断一条工具执行记录是否真正成功（拦截 ok=true 但业务 JSON 返回 { ok: false } 的情况） */
export declare function isToolTraceSucceeded(entry: ToolTraceEntry | null | undefined): boolean;
export declare function detectUnverifiedActionClaim(replyText: string, traces?: ToolTraceEntry[]): UnverifiedClaimResult;
