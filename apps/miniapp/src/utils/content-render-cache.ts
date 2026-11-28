import type { ContentBlock, TeachingReply } from '@luma/shared';
import { request } from '@/utils/request';
import { onSessionCleared } from '@/utils/token';

export interface RenderedContent { blocks: ContentBlock[]; failed: boolean }

/** 条数上限不大：值里可能带较大的 base64 图片，只留住当前一屏（最新一页消息及其图解）的排版结果。 */
export const RENDER_CACHE_LIMIT = 60;

// Map 按插入顺序迭代：刚用过的挪到末尾，超出上限时淘汰最久没用的。
const cache = new Map<string, RenderedContent>();
const pending = new Map<string, Promise<RenderedContent>>();
let generation = 0;

export function contentRenderKey(text: string, content?: TeachingReply): string {
  return `${text}\n${JSON.stringify(content ?? null)}`;
}

/** 同步读取已缓存的排版结果；没有就返回 undefined，由调用方决定是否发请求。 */
export function readContentRender(key: string): RenderedContent | undefined {
  const hit = cache.get(key);
  if (hit) { cache.delete(key); cache.set(key, hit); }
  return hit;
}

/** 排版结果缓存：同一内容只请求一次，并发请求合并；请求失败或排版失败都不缓存。 */
export function renderContent(key: string, text: string, content?: TeachingReply): Promise<RenderedContent> {
  const hit = readContentRender(key);
  if (hit) return Promise.resolve(hit);
  const flying = pending.get(key);
  if (flying) return flying;
  const started = generation;
  const task = (async () => {
    try {
      const result = await request<{ blocks: ContentBlock[]; failed?: boolean }>({ method: 'POST', path: '/api/content/render', data: { text, content } });
      const rendered = { blocks: result.blocks, failed: !!result.failed };
      // 排版失败不缓存：重试或下次刷新仍会重新请求，服务恢复后自动排好。
      if (started === generation && !rendered.failed) { cache.set(key, rendered); trim(); }
      return rendered;
    } finally {
      if (started === generation) pending.delete(key);
    }
  })();
  pending.set(key, task);
  return task;
}

function trim(): void {
  while (cache.size > RENDER_CACHE_LIMIT) cache.delete(cache.keys().next().value as string);
}

/** 换账号或退出时清空；清空之后才返回的旧请求结果不再写入。 */
export function clearContentRenderCache(): void {
  generation += 1;
  cache.clear();
  pending.clear();
}
onSessionCleared(clearContentRenderCache);
