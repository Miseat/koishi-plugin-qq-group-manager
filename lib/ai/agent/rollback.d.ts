/**
 * Agent 决策回滚解析与动作规划（纯 TypeScript，零 Koishi 依赖）。
 */
export interface ParsedUndoCommand {
    decisionId: string;
    reason: string;
}
export interface ParsedRecallCommand {
    messageId: string;
    reason: string;
}
export interface RollbackPlan {
    canRollback: boolean;
    alreadyRevoked: boolean;
    unmuteUser: boolean;
    removeBlacklist: boolean;
    cancelKickTicket: boolean;
    irreversibleDeleteNote: boolean;
}
/**
 * 解析群内管理员撤销指令：
 * 支持 `[undo] #D261211-A1B2C3 误伤了` / `undo D261211-A1B2C3` / `[undo] 误伤`（省略编号则撤销本群最近一条可回滚决策）。
 */
export declare function parseUndoCommand(text: string): ParsedUndoCommand | null;
/**
 * 解析群内管理员手动撤回指令：
 * 支持引用目标消息后回复 `[recall] [理由]` / `[撤回] [理由]`，或直接 `[recall] <messageId> [理由]`。
 */
export declare function parseRecallCommand(text: string): ParsedRecallCommand | null;
/**
 * 根据历史决策规划可逆回滚动作。
 * 撤回消息在 QQ 协议中不可逆，仅标记 revoked 并提示。
 */
export declare function planRollbackActions(decision: {
    action: string;
    status: string;
    deleted?: boolean;
    dry_run?: boolean;
    ticket_id?: string;
}): RollbackPlan;
