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
  return value.code?.startsWith('PROTOCOL')
    ? { ...error, message: '这次教学状态没有保存成功，请点击“重新生成这次回复”再试。' }
    : error;
}
