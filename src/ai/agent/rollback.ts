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
export function parseUndoCommand(text: string): ParsedUndoCommand | null {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const match = /^(?:\[(?:undo|rollback|撤销)\]|(?:undo|rollback))\s*(?:#?([Dd][0-9A-Za-z-]+))?(?:\s+([\s\S]+))?$/i.exec(raw);
  if (!match) return null;
  return {
    decisionId: match[1] ? match[1].toUpperCase() : '',
    reason: String(match[2] || '').trim(),
  };
}

/**
 * 解析群内管理员手动撤回指令：
 * 支持引用目标消息后回复 `[recall] [理由]` / `[撤回] [理由]`，或直接 `[recall] <messageId> [理由]`。
 */
export function parseRecallCommand(text: string): ParsedRecallCommand | null {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const match = /^(?:\[(?:recall|撤回)\]|recall)(?:\s+#?(\d{5,}))?(?:\s+([\s\S]+))?$/i.exec(raw);
  if (!match) return null;
  return {
    messageId: match[1] ? String(match[1]).trim() : '',
    reason: String(match[2] || '').trim(),
  };
}

/**
 * 根据历史决策规划可逆回滚动作。
 * 撤回消息在 QQ 协议中不可逆，仅标记 revoked 并提示。
 */
export function planRollbackActions(decision: {
  action: string;
  status: string;
  deleted?: boolean;
  dry_run?: boolean;
  ticket_id?: string;
}): RollbackPlan {
  const status = String(decision.status || '').toLowerCase();
  if (status === 'revoked') {
    return {
      canRollback: false,
      alreadyRevoked: true,
      unmuteUser: false,
      removeBlacklist: false,
      cancelKickTicket: false,
      irreversibleDeleteNote: false,
    };
  }
  const action = String(decision.action || '').toLowerCase();
  const isDryRun = Boolean(decision.dry_run || status === 'dry_run');
  return {
    canRollback: true,
    alreadyRevoked: false,
    unmuteUser: !isDryRun && action === 'mute',
    removeBlacklist: !isDryRun && action === 'blacklist_add',
    cancelKickTicket: !isDryRun && action === 'propose_kick' && status === 'pending_approval' && Boolean(decision.ticket_id),
    irreversibleDeleteNote: !isDryRun && Boolean(decision.deleted || action === 'delete'),
  };
}
