import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { ErrorCode } from '@luma/shared';
import { db } from './db';
import { env } from './env';
import { ApiError, invalidFormat } from './errors';

/**
 * 登录与会话凭据（FR-01 / 设计文档 §11）。
 * 库里只存凭据摘要；token 原文仅返回一次给小程序，请求头 Bearer 携带。
 */

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

/** 登录接口同步等微信返回：超时后按“服务暂不可用”处理，不让请求长时间挂着 */
const WECHAT_TIMEOUT_MS = 8000;

interface WechatCodeSession {
  openid?: string;
  session_key?: string;
  unionid?: string;
  errcode?: number;
  errmsg?: string;
}

export interface LoginResult {
  userId: string;
  token: string;
  expiresAt: Date;
}

export async function wechatLogin(code: string): Promise<LoginResult> {
  const openid = await resolveOpenid(code);
  const user = await db.user.upsert({ where: { openid }, update: {}, create: { openid } });
  const session = await issueSession(user.id);
  await pruneSessions(user.id);
  return session;
}

/** 登录凭据行只增不删：登录时顺手清掉该用户已撤销、已过期的行；清理失败不影响本次登录 */
async function pruneSessions(userId: string): Promise<void> {
  try {
    await db.authSession.deleteMany({
      where: { userId, OR: [{ revokedAt: { not: null } }, { expiresAt: { lte: new Date() } }] },
    });
  } catch {
    console.warn('[auth] 清理已失效的登录凭据失败');
  }
}

async function resolveOpenid(code: string): Promise<string> {
  const e = env();

  // 开发模式：跳过微信校验，便于本机联调；不得用于交付环境（设计文档 §6）
  if (e.LUMA_DEV_FAKE_LOGIN) {
    if (e.NODE_ENV !== 'development' || !/^dev:[A-Za-z0-9_-]{1,64}$/.test(code)) {
      throw invalidFormat('开发登录凭证必须为 dev:<1 至 64 位字母、数字、下划线或短横线>');
    }
    // 与真实微信身份隔离，避免开发输入碰撞到真实账号。
    return code;
  }

  if (!e.WECHAT_APPID || !e.WECHAT_APP_SECRET) {
    throw new ApiError(ErrorCode.INTERNAL, '微信登录未配置（WECHAT_APPID / WECHAT_APP_SECRET）', 500);
  }

  const url = new URL('https://api.weixin.qq.com/sns/jscode2session');
  url.searchParams.set('appid', e.WECHAT_APPID);
  url.searchParams.set('secret', e.WECHAT_APP_SECRET);
  url.searchParams.set('js_code', code);
  url.searchParams.set('grant_type', 'authorization_code');

  // 超时和网络错误都按“微信登录服务暂不可用”处理：是上游的问题，不代表学生的登录态失效
  let resp: Response;
  try {
    resp = await fetch(url, { signal: AbortSignal.timeout(WECHAT_TIMEOUT_MS) });
  } catch (err) {
    // 不打印 err 对象，只留错误名和网络错误码：请求地址里带 AppSecret
    const failure = err as { name?: string; cause?: { code?: string } };
    console.warn('[auth] 请求微信登录服务失败', { name: failure?.name, code: failure?.cause?.code });
    throw new ApiError(ErrorCode.MODEL_UNAVAILABLE, '微信登录服务暂不可用', 502, true);
  }
  if (!resp.ok) {
    console.warn('[auth] 微信登录服务返回异常状态', { status: resp.status });
    throw new ApiError(ErrorCode.MODEL_UNAVAILABLE, '微信登录服务暂不可用', 502, true);
  }

  const data = (await resp.json()) as WechatCodeSession;
  if (!data.openid) {
    // 微信给的 errcode/errmsg 只写服务端日志（不含 AppSecret），对外用固定文案
    console.warn('[auth] 微信登录失败', { errcode: Number(data.errcode), errmsg: String(data.errmsg ?? '').slice(0, 200) });
    throw new ApiError(ErrorCode.UNAUTHENTICATED, '微信登录失败，请重新登录', 401);
  }
  // AppSecret 与 session_key 不下发、不落库（设计文档 §11）
  return data.openid;
}

export async function issueSession(userId: string): Promise<LoginResult> {
  const token = `lum_${randomBytes(32).toString('base64url')}`;
  const expiresAt = new Date(Date.now() + env().SESSION_TTL_DAYS * 24 * 3600 * 1000);
  await db.authSession.create({
    data: { userId, tokenHash: sha256(token), expiresAt },
  });
  return { userId, token, expiresAt };
}

export async function verifyToken(token: string): Promise<string | null> {
  const session = await db.authSession.findUnique({ where: { tokenHash: sha256(token) } });
  if (!session || session.revokedAt || session.expiresAt <= new Date()) return null;
  return session.userId;
}

export async function revokeToken(token: string): Promise<void> {
  await db.authSession.updateMany({
    where: { tokenHash: sha256(token) },
    data: { revokedAt: new Date() },
  });
}

export async function getMe(userId: string) {
  return db.user.findUnique({
    where: { id: userId },
    select: { id: true, nickname: true, avatarUrl: true, createdAt: true },
  });
}


/** A separate browser identity for each issued access code; never accepts a WeChat openid. */
export async function webLogin(code: string): Promise<LoginResult> {
  const codes = (env().LUMA_WEB_ACCESS_CODES ?? '').split(',').map(value => value.trim()).filter(Boolean);
  if (!codes.length) throw new ApiError(ErrorCode.MODEL_UNAVAILABLE, '浏览器体验入口暂未开放，请联系演示者', 503, false);
  const supplied = Buffer.from(sha256(code.trim()), 'hex');
  const matched = codes.find(value => timingSafeEqual(supplied, Buffer.from(sha256(value), 'hex')));
  if (!matched) throw new ApiError(ErrorCode.UNAUTHENTICATED, '体验码不正确，请重新输入', 401, false);
  const openid = `web:${sha256(matched)}`;
  const user = await db.user.upsert({ where: { openid }, update: {}, create: { openid } });
  const session = await issueSession(user.id);
  await pruneSessions(user.id);
  return session;
}
