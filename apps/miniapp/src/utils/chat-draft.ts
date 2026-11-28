import { sessionVersion } from '@/utils/token';

/** 对话页输入框里的草稿是否属于 store 当前的会话。新页面实例的输入框恒为空，不属于上一个会话，不能替它写回服务端。 */
export function ownsDraft(owner: string | null | undefined, currentId: string | null): boolean {
  return !!currentId && owner === currentId;
}

const PENDING_KEY = 'luma_draft:pending-turn';

/** 发送前暂存：这一轮若因登录过期没发出去，重新登录后回到同一个会话还能找回。带 luma_draft: 前缀，主动退出时随其它草稿一起清掉。 */
export function stashPendingTurn(text: string, conversationId: string | null): void {
  try { uni.setStorageSync(PENDING_KEY, { conversationId, text }); } catch { /* 存不下来时，输入框里的文字仍在。 */ }
}

/** 取回属于该会话的暂存文字并清除；属于别的会话的原样留着。还没创建的新会话（没有 id）的文字，下次进入对话页时恢复。 */
export function takePendingTurn(conversationId: string | null): string {
  try {
    const saved = uni.getStorageSync(PENDING_KEY) as { conversationId: string | null; text?: unknown } | undefined;
    if (!saved || typeof saved.text !== 'string' || (saved.conversationId && saved.conversationId !== conversationId)) return '';
    uni.removeStorageSync(PENDING_KEY);
    return saved.text;
  } catch { return ''; }
}

/** 本轮已被服务端接收或已结束：登录态没变就清掉暂存。登录过期时会话版本已变，暂存保留待恢复。 */
export function settlePendingTurn(sentSession: number): void {
  if (sentSession !== sessionVersion()) return;
  try { uni.removeStorageSync(PENDING_KEY); } catch { /* 忽略 */ }
}
