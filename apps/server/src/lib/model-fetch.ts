import { ProxyAgent } from 'undici';

// Only model traffic uses this dispatcher; local API/storage/database traffic is unaffected.
let cached: { url: string; agent: ProxyAgent; fetch: typeof globalThis.fetch } | undefined;

export interface ModelTransportObserver {
  requestStarted(): void;
  responseHeaders(): void;
  firstByte(): void;
}

/** Observe consumption without buffering/replaying SSE or replacing the caller's abort signal. */
export function observeModelFetch(fetch: typeof globalThis.fetch, observer: ModelTransportObserver): typeof globalThis.fetch {
  return async (input, init) => {
    observer.requestStarted();
    const response = await fetch(input, init);
    observer.responseHeaders();
    if (!response.body) return response;
    const reader = response.body.getReader();
    let observed = false;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) { controller.close(); return; }
          if (!observed && value.byteLength) { observed = true; observer.firstByte(); }
          controller.enqueue(value);
        } catch (error) { controller.error(error); }
      },
      cancel: (reason) => reader.cancel(reason),
    }, { highWaterMark: 0 });
    const observedResponse = new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
    for (const key of ['url', 'redirected', 'type'] as const) Object.defineProperty(observedResponse, key, { value: response[key] });
    return observedResponse;
  };
}

function withProviderStreamingOptions(input: RequestInfo | URL, init?: RequestInit): RequestInit | undefined {
  const url = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
  const body = init?.body;
  if (!/\/chat\/completions(?:\?|$)/.test(url) || typeof body !== 'string') return init;
  try {
    const payload = JSON.parse(body) as { model?: unknown; tools?: Array<{ function?: { name?: string } }>; tool_stream?: unknown };
    // Zhipu streams tool-call argument deltas only when explicitly requested.
    // The AI SDK already enables ordinary SSE streaming, but its OpenAI adapter
    // does not know this provider-specific option.
    if (typeof payload.model !== 'string' || !/^glm-/i.test(payload.model) || !Array.isArray(payload.tools)) return init;
    // Zhipu requires this provider-specific flag before function-call argument
    // deltas are emitted. Keep the model's own reasoning setting untouched so
    // enabling UI streaming cannot silently trade away answer quality.
    const noteOnly = payload.tools.length === 1 && payload.tools[0]?.function?.name === 'submitKnowledgeNote';
    return { ...init, body: JSON.stringify({ ...payload, tool_stream: true,
      ...(noteOnly ? { thinking: { type: 'disabled' }, tool_choice: { type: 'function', function: { name: 'submitKnowledgeNote' } } } : {}) }) };
  } catch {
    return init;
  }
}

export function modelFetch(proxyUrl?: string): typeof globalThis.fetch {
  if (!proxyUrl) return (input, init) => globalThis.fetch(input, withProviderStreamingOptions(input, init));
  if (cached?.url === proxyUrl) return cached.fetch;
  const previous = cached;
  const agent = new ProxyAgent(proxyUrl);
  const fetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, {
    ...withProviderStreamingOptions(input, init), dispatcher: agent,
  } as RequestInit);
  cached = { url: proxyUrl, agent, fetch };
  // Config is normally immutable per process; gracefully drain an old dispatcher if changed.
  if (previous) void previous.agent.close().catch(() => {});
  return fetch;
}
