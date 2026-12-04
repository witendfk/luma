import { randomUUID } from 'node:crypto';
import { ErrorCode, type ErrorEnvelope } from '@luma/shared';
import { ZodError } from 'zod';
import { verifyToken } from './auth';
import { ApiError, invalidFormat, toApiError, unauthenticated } from './errors';

/**
 * 路由层封装：统一成功/失败响应形状、requestId 透传、请求体上限与鉴权。
 * 业务逻辑写在 services/，route 保持薄。
 */

export function json(data: unknown, init?: ResponseInit): Response {
  return Response.json({ ok: true, data }, init);
}

/** 默认请求体上限；流式上传等路由通过 withRoute 的 maxBodyBytes 放宽 */
const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;

/** 客户端可自带 x-request-id 便于对账。它会进服务端日志，只接受短且安全的字符 */
const SAFE_REQUEST_ID = /^[A-Za-z0-9._:-]{1,64}$/;

export interface RouteOptions {
  /** 请求体上限（字节，按 content-length 头判断），超限返回 413 */
  maxBodyBytes?: number;
}

export async function withRoute(
  req: Request,
  fn: (ctx: { requestId: string }) => Promise<Response>,
  { maxBodyBytes = DEFAULT_MAX_BODY_BYTES }: RouteOptions = {},
): Promise<Response> {
  const header = req.headers.get('x-request-id');
  const requestId = header && SAFE_REQUEST_ID.test(header) ? header : randomUUID();
  const route = `${req.method} ${new URL(req.url).pathname}`;
  const errorBody = (code: ErrorCode, message: string, retryable: boolean): ErrorEnvelope => ({
    code, message, retryable, requestId,
  });
  try {
    // 只看 content-length：不等待、不读取请求体；没有该头的分块请求由各路由自己的流式校验兜底
    if (Number(req.headers.get('content-length')) > maxBodyBytes) {
      throw new ApiError(ErrorCode.INVALID_FORMAT, `请求体过大（上限 ${Math.floor(maxBodyBytes / 1024 / 1024)} MB）`, 413);
    }
    // 请求体 JSON 解析失败统一转 400。只包 req.json 这一处：路由照常调用、不用各自 catch，
    // 也不会把业务里解析模型输出等处的 JSON.parse 错误误判成客户端问题
    req.json = async () => {
      const reader = req.body?.getReader();
      const chunks: Uint8Array[] = []; let bytes = 0;
      if (reader) {
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            bytes += value.byteLength;
            if (bytes > maxBodyBytes) {
              await reader.cancel().catch(() => {});
              throw new ApiError(ErrorCode.INVALID_FORMAT, '请求体过大，请缩小内容后再试', 413);
            }
            chunks.push(value);
          }
        } finally { reader.releaseLock(); }
      }
      const data = new Uint8Array(bytes); let offset = 0;
      for (const chunk of chunks) { data.set(chunk, offset); offset += chunk.byteLength; }
      try { return JSON.parse(new TextDecoder().decode(data)); }
      catch { throw invalidFormat('请求体不是合法的 JSON'); }
    };
    const res = await fn({ requestId });
    res.headers.set('x-request-id', requestId);
    return res;
  } catch (err) {
    if (err instanceof ZodError) {
      const detail = err.issues
        .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
        .join('; ');
      // 校验详情只回给客户端，不写日志（zod 的 message 会带客户端传入的值）
      console.warn(`[api] ${requestId} ${route} 400 INVALID_FORMAT`);
      return Response.json({ ok: false, error: errorBody(ErrorCode.INVALID_FORMAT, `参数校验失败：${detail}`, false) }, { status: 400 });
    }

    const apiErr = toApiError(err);
    // 每条错误响应在服务端留一行带 requestId 和路由的日志，客户端报错时可据此检索；不记请求体和凭据
    const origin = apiErr.cause as { code?: string; name?: string } | undefined;
    const source = origin && typeof origin === 'object' ? origin.code ?? origin.name : undefined;
    const line = `[api] ${requestId} ${route} ${apiErr.status} ${apiErr.code}${source ? ` (${source})` : ''}`;
    if (apiErr.code === ErrorCode.INTERNAL) console.error(`${line} 未处理错误`, err);
    else console.warn(line);
    return Response.json({ ok: false, error: errorBody(apiErr.code, apiErr.message, apiErr.retryable) }, { status: apiErr.status });
  }
}

/** 从 Authorization: Bearer 解析并校验登录态；所有受保护接口的入口（设计文档 §11） */
export async function requireUser(req: Request): Promise<{ userId: string }> {
  const header = req.headers.get('authorization') ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!token) throw unauthenticated('缺少登录凭据');
  const userId = await verifyToken(token);
  if (!userId) throw unauthenticated();
  return { userId };
}

export function bearerToken(req: Request): string {
  const header = req.headers.get('authorization') ?? '';
  return header.startsWith('Bearer ') ? header.slice(7) : '';
}
