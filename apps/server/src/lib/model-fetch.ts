import { ProxyAgent } from 'undici';

// Only model traffic uses this dispatcher; local API/storage/database traffic is unaffected.
let cached: { url: string; agent: ProxyAgent; fetch: typeof globalThis.fetch } | undefined;

export function modelFetch(proxyUrl?: string): typeof globalThis.fetch {
  if (!proxyUrl) return globalThis.fetch;
  if (cached?.url === proxyUrl) return cached.fetch;
  const previous = cached;
  const agent = new ProxyAgent(proxyUrl);
  const fetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, {
    ...init, dispatcher: agent,
  } as RequestInit);
  cached = { url: proxyUrl, agent, fetch };
  // Config is normally immutable per process; gracefully drain an old dispatcher if changed.
  if (previous) void previous.agent.close().catch(() => {});
  return fetch;
}
