const KEY = 'luma_token';
const USER_KEY = 'luma_user';
/** 会话被清理的原因：主动退出或换账号是 logout，登录过期是 expired。监听器据此决定要不要动本地草稿。 */
export type SessionEndReason = 'logout' | 'expired';
const clearListeners = new Set<(reason: SessionEndReason) => void>();
let version = 0;

export const sessionVersion = (): number => version;

export function onSessionCleared(listener: (reason: SessionEndReason) => void): () => void {
  clearListeners.add(listener);
  return () => { clearListeners.delete(listener); };
}

/** 应用会话凭据的受控本地存储（设计文档 §11：不放 URL，过期后重新微信登录） */

export function getToken(): string | null {
  try {
    return (uni.getStorageSync(KEY) as string) || null;
  } catch {
    return null;
  }
}

/** 上次登录的账号 id：只用来判断重新登录的是不是同一个账号。 */
function getUserId(): string | null {
  try {
    return (uni.getStorageSync(USER_KEY) as string) || null;
  } catch {
    return null;
  }
}

export function setToken(token: string, userId?: string): void {
  // 同一账号重新登录（userId 相同）保留未同步的草稿；换了账号，或拿不到 userId 时，仍按原来的方式清掉。
  if (getToken() !== token) clearSession(userId !== undefined && userId === getUserId());
  uni.setStorageSync(KEY, token);
  if (userId !== undefined) uni.setStorageSync(USER_KEY, userId);
}

/** reason 为 expired（登录过期）时保留本地草稿并回登录页；不传等同 logout，清掉草稿。 */
export function clearToken(reason: 'logout' | 'expired' = 'logout'): void {
  clearSession(reason === 'expired', reason === 'expired');
}

function clearSession(keepDrafts: boolean, expired = false): void {
  const hadToken = getToken() !== null;
  version += 1;
  try {
    uni.removeStorageSync(KEY);
    if (!keepDrafts) {
      for (const key of uni.getStorageInfoSync().keys) {
        if (key.startsWith('luma_draft:') || key.startsWith('luma_ui_draft:')) uni.removeStorageSync(key);
      }
      uni.removeStorageSync(USER_KEY);
    }
  } catch {
    // 本地存储失败也必须清空内存、终止旧账号请求。
  }
  const reason: SessionEndReason = expired ? 'expired' : 'logout';
  for (const listener of clearListeners) {
    try { listener(reason); } catch (err) { console.error('[session] 清理失败', err); }
  }
  // 并发的多个 401 里，只有真正清掉凭据的那一次提示并回登录页。
  if (expired && hadToken) expireSession();
}

/** 登录过期的统一出口：提示一次并回登录页，不停在内容已被清空的页面上。 */
function expireSession(): void {
  // 提示或跳转失败（如页面栈尚未就绪）不应反过来阻断登录态清理。
  try { uni.showToast({ title: '登录已过期，请重新登录', icon: 'none' }); } catch { /* 忽略 */ }
  try { uni.reLaunch({ url: '/pages/login/index' }); } catch { /* 忽略 */ }
}
