import { ErrorCode } from '@luma/shared';
import type { Env } from './env';
import { ApiError } from './errors';

/** Server-owned image route. A separate endpoint must never receive the teaching API key implicitly. */
export function imageModelConfig(config: Env): { modelId: string; apiKey: string; baseURL?: string } {
  if (config.LUMA_IMAGE_BASE_URL && !config.LUMA_IMAGE_API_KEY) {
    throw new ApiError(ErrorCode.MODEL_UNAVAILABLE, '请为独立图片服务配置 LUMA_IMAGE_API_KEY', 503, false);
  }
  const apiKey = config.LUMA_IMAGE_API_KEY ?? config.OPENAI_API_KEY;
  if (!apiKey) throw new ApiError(ErrorCode.MODEL_UNAVAILABLE, '图片服务尚未配置 API 密钥', 503, false);
  const baseURL = config.LUMA_IMAGE_BASE_URL ?? config.OPENAI_BASE_URL;
  return { modelId: config.LUMA_IMAGE_MODEL_ID, apiKey, ...(baseURL ? { baseURL } : {}) };
}
