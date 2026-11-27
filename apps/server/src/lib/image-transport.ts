/** Gemini native/compatible image responses. No fallback requests: an incompatible route must not double-bill. */
export type ImageApiStyle = 'openai_images' | 'openai_chat' | 'google';
export function imageApiStyle(modelId: string, baseURL?: string, style = 'auto'): ImageApiStyle {
  if (style !== 'auto') return style as ImageApiStyle;
  if (baseURL && new URL(baseURL).hostname === 'generativelanguage.googleapis.com') return 'google';
  return /^gemini-/i.test(modelId) ? 'openai_chat' : 'openai_images';
}
const maxBytes = 12 * 1024 * 1024;
export function decodeImageData(value: string): Uint8Array {
  const match = /^data:image\/(?:png|jpeg|webp);base64,([A-Za-z0-9+/=\r\n]+)$/.exec(value);
  if (!match || match[1]!.length > Math.ceil(maxBytes * 4 / 3) + 100) throw new Error('IMAGE_INVALID_DATA');
  const bytes = Buffer.from(match[1]!, 'base64');
  if (!bytes.length || bytes.length > maxBytes) throw new Error('IMAGE_INVALID_DATA');
  return bytes;
}
export function imageFromResponse(data: any, style: ImageApiStyle): Uint8Array {
  if (style === 'google') {
    const candidate = data.candidates?.[0];
    if (candidate?.finishReason && candidate.finishReason !== 'STOP') throw new Error('IMAGE_INCOMPLETE');
    const part = candidate?.content?.parts?.find((p: any) => p.inlineData?.data);
    if (part) return decodeImageData(`data:${part.inlineData.mimeType};base64,${part.inlineData.data}`);
  } else {
    const choice = data.choices?.[0];
    if (choice?.finish_reason && choice.finish_reason !== 'stop') throw new Error('IMAGE_INCOMPLETE');
    const message = choice?.message;
    const image = message?.images?.[0]?.image_url?.url;
    if (typeof image === 'string') return decodeImageData(image);
    if (Array.isArray(message?.content)) {
      const image = message.content.find((p: any) => p.type === 'image_url')?.image_url?.url;
      if (typeof image === 'string') return decodeImageData(image);
    }
    // Some compatible gateways return a Markdown inline data image as the assistant's text.
    const text = typeof message?.content === 'string' ? message.content : '';
    const inline = text.match(/data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+/)?.[0];
    if (inline) return decodeImageData(inline);
  }
  throw new Error('IMAGE_MISSING_DATA');
}

/** Keep only a classified reason/code, never provider message text, URLs, credentials or request IDs. */
export function imageProviderFailure(statusCode: number, body: string) {
  let message = body, providerCode = '';
  try {
    const parsed = JSON.parse(body);
    message = String(parsed.error?.message ?? parsed.message ?? '');
    const code = String(parsed.error?.code ?? '');
    if (/^[A-Za-z0-9_-]{1,64}$/.test(code)) providerCode = code;
  } catch { /* HTML/plain-text proxy errors are classified without storing their contents. */ }
  const reason = /无可用渠道|无可用通道|no available channel|no available provider|no available upstream/i.test(message) ? 'NO_CHANNEL'
    : /model.{0,60}(not found|does not exist)|模型.{0,30}(不存在|不支持)|unknown model/i.test(message) ? 'MODEL_NOT_FOUND'
    : /余额不足|insufficient.{0,20}(quota|balance)|quota.{0,20}exceeded/i.test(message) ? 'QUOTA'
    : /不支持.{0,20}(接口|参数)|unsupported.{0,40}(endpoint|parameter|modalit)|invalid.{0,15}modalit/i.test(message) ? 'PROTOCOL'
    : /upstream|上游/i.test(message) ? 'UPSTREAM' : 'UNCLASSIFIED';
  return Object.assign(new Error('IMAGE_PROVIDER_ERROR'), { statusCode, providerCode, reason });
}

export async function generateCompatibleImage(config: { modelId: string; apiKey: string; baseURL?: string }, style: 'google' | 'openai_chat', prompt: string, signal: AbortSignal): Promise<Uint8Array> {
  const base = (config.baseURL ?? (style === 'google' ? 'https://generativelanguage.googleapis.com/v1beta' : 'https://api.openai.com/v1')).replace(/\/$/, '');
  const response = await fetch(style === 'google' ? `${base}/models/${encodeURIComponent(config.modelId)}:generateContent` : `${base}/chat/completions`, {
    method: 'POST', redirect: 'error', signal,
    headers: { 'Content-Type': 'application/json', ...(style === 'google' ? { 'x-goog-api-key': config.apiKey } : { Authorization: `Bearer ${config.apiKey}` }) },
    body: JSON.stringify(style === 'google'
      ? { contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { responseModalities: ['TEXT', 'IMAGE'] } }
      : { model: config.modelId, messages: [{ role: 'user', content: prompt }], modalities: ['text', 'image'], stream: false, n: 1 }),
  });
  if (!response.ok) {
    const reader = response.body?.getReader(); const chunks: Uint8Array[] = []; let length = 0;
    try {
      if (reader) for (;;) {
        const { done, value } = await reader.read(); if (done) break;
        const remaining = 16384 - length; chunks.push(value.subarray(0, remaining)); length += Math.min(remaining, value.length);
        if (length >= 16384) { await reader.cancel(); break; }
      }
    } finally { reader?.releaseLock(); }
    throw imageProviderFailure(response.status, Buffer.concat(chunks).toString('utf8'));
  }
  // Bound even chunked responses before JSON/base64 decoding; never follow a provider-supplied URL.
  const reader = response.body?.getReader();
  if (!reader) throw new Error('IMAGE_EMPTY_RESPONSE');
  const chunks: Uint8Array[] = []; let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read(); if (done) break;
      length += value.length;
      if (length > 18 * 1024 * 1024) { await reader.cancel(); throw new Error('IMAGE_RESPONSE_TOO_LARGE'); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  return imageFromResponse(JSON.parse(Buffer.concat(chunks).toString('utf8')), style);
}
