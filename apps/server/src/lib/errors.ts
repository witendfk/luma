import { Prisma } from '@prisma/client';
import { ErrorCode } from '@luma/shared';

/**
 * 业务错误：route 层统一捕获并转为 §10 的错误响应（code/message/retryable/requestId）。
 */
export class ApiError extends Error {
  constructor(
    public readonly code: ErrorCode,
    message: string,
    public readonly status = 400,
    public readonly retryable = false,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export const unauthenticated = (message = '未登录或登录态已过期') =>
  new ApiError(ErrorCode.UNAUTHENTICATED, message, 401);

export const forbidden = (message = '无权访问该资源') =>
  new ApiError(ErrorCode.FORBIDDEN, message, 403);

export const notFound = (what: string) =>
  new ApiError(ErrorCode.NOT_FOUND, `${what}不存在`, 404);

/** 同一会话同时只允许一轮生成（设计文档 §4.3） */
export const conversationBusy = () =>
  new ApiError(ErrorCode.CONVERSATION_BUSY, '当前对话正在生成回复，请稍候', 409, true);

/** 来源已更新：客户端需刷新后重试（设计文档 §10 expectedRevision） */
export const revisionConflict = (message = '题目内容已更新，请刷新后重试') =>
  new ApiError(ErrorCode.REVISION_CONFLICT, message, 409);

export const invalidFormat = (message: string) =>
  new ApiError(ErrorCode.INVALID_FORMAT, message, 400);

export const notImplemented = (what: string) =>
  new ApiError(ErrorCode.NOT_IMPLEMENTED, `${what}尚未实现（脚手架阶段）`, 501);

/**
 * 能确定由客户端参数引起的 Prisma 错误，对外转成 4xx 而不是 500：
 * - P2025：操作依赖的记录不存在 → 404；
 * - 查询参数非法（未校验的入参进了 where/take 等）→ 400。
 * 连接、唯一/外键约束、事务等其余错误分不清是入参还是服务端问题，保持 500。
 * Prisma 的消息可能带入参：不对外返回，只在服务端日志里留错误码。
 */
function fromPrismaError(err: unknown): ApiError | null {
  if (err instanceof Prisma.PrismaClientValidationError) return invalidFormat('请求参数不合法');
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2025') return notFound('记录');
  return null;
}

export function toApiError(err: unknown): ApiError {
  if (err instanceof ApiError) return err;
  // 原始错误挂在 cause 上，供服务端日志识别来源；响应体只带 code/message/retryable
  const mapped = fromPrismaError(err);
  if (mapped) return Object.assign(mapped, { cause: err });
  return new ApiError(ErrorCode.INTERNAL, '服务内部错误', 500);
}

/** Also applied when reading historical failed runs; internal correction details stay server-side. */
export function publicRunError<T>(error: T): T {
  if (!error || typeof error !== 'object') return error;
  const value = error as { code?: string; message?: string };
  const message = studentFailureMessage(value.code, value.message);
  return { ...error, message };
}

export function studentFailureMessage(code?: string, message?: string): string {
  if (code === 'MODEL_QUOTA') return quotaStudentMessage(message);
  if (code === 'MATH_REVIEW') return '这次回复暂时没有完成，题目和作答都已保留；可以重新生成这次回复，或继续提问。';
  if (code?.startsWith('PROTOCOL')) return '这次回复没有整理完整，已有对话已保留；可以继续提问，或点击重新生成。';
  if (code === 'LIMIT' && !/模型|服务端|复核|配置|协议|执行进程/.test(message ?? '')) return message || '本轮已停止';
  if (/^(MODEL|IMAGE|NO_PROGRESS|RUN_INTERRUPTED|GENERATION_INTERRUPTED|INTERNAL)/.test(code ?? '') || /模型|服务端|复核|配置|协议|执行进程/.test(message ?? '')) {
    return '这次内容暂时没有完成，已有对话已保留；可以继续提问，或稍后点击重试。';
  }
  return message || '这次内容暂时没有完成，已有记录已保留。';
}

/** Only known quota codes classify a durable refusal. Provider text never passes through. */
export function modelQuotaFailure(error: unknown): ApiError | null {
  const failure = error as { statusCode?: number; responseBody?: string };
  if (![402, 429].includes(failure?.statusCode ?? 0)) return null;
  let code = '', message = '';
  try { const body = JSON.parse(failure.responseBody ?? '{}')?.error; code = String(body?.code ?? ''); message = typeof body?.message === 'string' ? body.message : ''; } catch { return null; }
  if (!/^(?:1113|1308|1309|1310|insufficient_quota|quota_exceeded|usage_limit_reached|credit_balance_too_low|insufficient_balance)$/i.test(code)) return null;
  // Accept only an explicit calendar time, not arbitrary upstream prose/URLs/IDs.
  const reset = /(?:将在|将于|重置时间[：:]?|reset(?:s)?(?: at)?[：:]?)\s*[`「]?\s*(\d{4}[-/]\d{2}[-/]\d{2}[ T]\d{2}:\d{2}(?::\d{2})?(?:\s*(?:Z|UTC|[+-]\d{2}:\d{2}|北京时间))?)/iu.exec(message)?.[1];
  const resetText = reset ? `预计恢复时间：${reset}。` : '';
  const reason = code === '1309' ? '当前服务订阅已到期，暂时无法生成新内容。'
    : code === '1113' || /balance|credit/i.test(code) ? '当前可用额度不足，暂时无法生成新内容。' : '当前可用额度已用完，暂时无法生成新内容。';
  return new ApiError(ErrorCode.MODEL_QUOTA, `${reason}${resetText}题目、作答和已有内容都已保留，可以继续查看；请在额度恢复后再试。`, 429, false);
}

function quotaStudentMessage(message?: string): string {
  const reason = message?.startsWith('当前服务订阅已到期') ? '当前服务订阅已到期，暂时无法生成新内容。'
    : message?.startsWith('当前可用额度不足') ? '当前可用额度不足，暂时无法生成新内容。' : '当前可用额度已用完，暂时无法生成新内容。';
  const reset = /预计恢复时间：(\d{4}[-/]\d{2}[-/]\d{2}[ T]\d{2}:\d{2}(?::\d{2})?(?:\s*(?:Z|UTC|[+-]\d{2}:\d{2}|北京时间))?)。/u.exec(message ?? '')?.[1];
  return `${reason}${reset ? `预计恢复时间：${reset}。` : ''}题目、作答和已有内容都已保留，可以继续查看；请在额度恢复后再试。`;
}

/** A definite temporary upstream response; a timeout/unknown result is deliberately NOT in this class. */
export class TemporaryModelError extends ApiError {
  constructor() { super(ErrorCode.MODEL_UNAVAILABLE, '这次内容暂时没有完成，已有对话已保留。', 502, true); }
}
export function isTemporaryModelFailure(error: unknown): boolean {
  if (modelQuotaFailure(error)) return false;
  const value = error as { statusCode?: number; responseBody?: string };
  if (![429, 502, 504].includes(value?.statusCode ?? 0)) return false;
  let code = '';
  try { code = String(JSON.parse(value.responseBody ?? '{}')?.error?.code ?? ''); } catch { /* classification only */ }
  return !/quota|credit|balance|model_not_found|no_channel|auth|permission/i.test(code);
}
