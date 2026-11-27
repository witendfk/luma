import { createOpenAI } from '@ai-sdk/openai';
import { experimental_generateImage } from 'ai';
import { ErrorCode } from '@luma/shared';
import { env } from './env';
import { ApiError } from './errors';
import { accountJobModel, type JobModelTrace } from './model-accounting';
import { estimateTokens } from './token-budget';
import { imageModelConfig } from './model-image-config';
import { generateCompatibleImage, imageApiStyle, imageProviderFailure } from './image-transport';

export async function generateTeachingImage(input: { prompt: string; trace: JobModelTrace; signal: AbortSignal }): Promise<Uint8Array> {
  const e = env(), started = Date.now();
  // Validate before reserving a paid call. Image configuration never changes getModel().
  const config = imageModelConfig(e);
  const callId = await accountJobModel(input.trace, 'image', { inputTokens: estimateTokens(input.prompt) + 512, outputTokens: e.MODEL_OUTPUT_TOKENS });
  let error: string | undefined;
  try {
    const signal = AbortSignal.any([input.signal, AbortSignal.timeout(e.IMAGE_REQUEST_MS)]);
    const style = imageApiStyle(config.modelId, config.baseURL, e.LUMA_IMAGE_API_STYLE);
    if (style !== 'openai_images') return await generateCompatibleImage(config, style, input.prompt, signal);
    const openai = createOpenAI({ apiKey: config.apiKey, ...(config.baseURL ? { baseURL: config.baseURL } : {}) });
    const result = await experimental_generateImage({ model: openai.imageModel(config.modelId),
      prompt: input.prompt, n: 1, size: '1024x1024', maxRetries: 0,
      providerOptions: { openai: { quality: 'low' } },
      abortSignal: signal,
    });
    return result.image.uint8Array;
  } catch (err) {
    const status = (err as { statusCode?: number }).statusCode;
    const diagnostic = imageProviderFailure(status ?? 0, ((err as { responseBody?: string }).responseBody ?? '').slice(0,16384));
    const reason = (err as { reason?: string }).reason ?? diagnostic.reason;
    let providerCode = (err as { providerCode?: string }).providerCode ?? '';
    try { providerCode ||= JSON.parse((err as { responseBody?: string }).responseBody ?? '{}').error?.code ?? ''; } catch { /* Never expose raw provider responses. */ }
    const unavailable = status === 404 || providerCode === 'model_not_found' || reason === 'MODEL_NOT_FOUND';
    const name = (err as { name?: string }).name ?? '';
    const timeout = input.signal.aborted || /Timeout|Abort/.test(name);
    error = reason && reason !== 'UNCLASSIFIED' ? `IMAGE_${status ?? 'UNAVAILABLE'}_${reason}` : status === 401 || status === 403 ? 'IMAGE_AUTH' : unavailable ? 'IMAGE_MODEL_UNAVAILABLE' : `IMAGE_${status ?? (timeout ? 'TIMEOUT' : 'UNAVAILABLE')}${reason && reason !== 'UNCLASSIFIED' ? `_${reason}` : ''}`;
    throw new ApiError(ErrorCode.MODEL_UNAVAILABLE,
      reason === 'NO_CHANNEL' ? '图片服务当前没有可用的生图通道，原讲解保留' : reason === 'QUOTA' ? '图片服务额度不足，请检查服务账户' : reason === 'PROTOCOL' ? '图片服务不支持当前请求协议，请检查图片接口配置' : unavailable ? '图片模型或接口不可用，请检查图片服务配置' : status === 401 || status === 403 ? '图片服务鉴权失败，请检查图片服务配置' : timeout ? '总结图卡生成超时，可稍后重试' : status ? '图片服务暂未完成请求，原讲解保留' : '图片服务未返回可用图片，请检查接口格式后重试', 502, reason === 'NO_CHANNEL' || reason === 'QUOTA' || reason === 'PROTOCOL' || (!unavailable && (!status || status >= 429)));
  } finally {
    // Image usage is not exposed by this SDK version: unknown, never a fabricated zero-cost call.
    await accountJobModel(input.trace, 'image', { callId, durationMs: Date.now() - started, model: e.LUMA_IMAGE_MODEL_ID, error });
  }
}
