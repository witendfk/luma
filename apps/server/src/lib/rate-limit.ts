import { ErrorCode } from '@luma/shared';
import { ApiError } from './errors';

/**
 * 进程内限流（固定窗口计数）。单实例部署够用；多实例时各算各的，额度近似翻倍。
 * 计数放在内存里，进程重启即清零。
 */

interface Bucket {
  windowStart: number;
  windowMs: number;
  count: number;
}

export interface RateLimiter {
  /** 记一次请求：窗口内未超限返回 true，超限返回 false 且不再计数 */
  hit(key: string, opts: { points: number; windowMs: number }): boolean;
  /** 当前保留的条目数 */
  readonly size: number;
}

/** 过期条目最晚再留一个清理间隔；硬上限防止短时间大量不同 key 把表撑大 */
const SWEEP_INTERVAL_MS = 30_000;
const MAX_BUCKETS = 10_000;

/** 时间由调用方注入，便于单测；不传则用系统时间 */
export function createRateLimiter(now: () => number = Date.now): RateLimiter {
  const buckets = new Map<string, Bucket>();
  let sweptAt = now();

  /** 清掉窗口已过期的条目；清理后仍到硬上限时淘汰最早开窗的活跃条目（对被淘汰者放宽，不拒绝新请求） */
  function sweep(time: number, force: boolean): void {
    if (!force && time - sweptAt < SWEEP_INTERVAL_MS) return;
    sweptAt = time;
    for (const [key, bucket] of buckets) if (time - bucket.windowStart >= bucket.windowMs) buckets.delete(key);
    while (buckets.size >= MAX_BUCKETS) buckets.delete(buckets.keys().next().value as string);
  }

  return {
    get size() {
      return buckets.size;
    },
    hit(key, { points, windowMs }) {
      const time = now();
      sweep(time, buckets.size >= MAX_BUCKETS);
      let bucket = buckets.get(key);
      if (!bucket || time - bucket.windowStart >= windowMs) {
        // 重新开窗的条目挪到队尾，硬上限淘汰时先丢最旧的
        if (bucket) buckets.delete(key);
        bucket = { windowStart: time, windowMs, count: 0 };
        buckets.set(key, bucket);
      }
      if (bucket.count >= points) return false;
      bucket.count += 1;
      return true;
    },
  };
}

const limiter = createRateLimiter();

/**
 * 路由里直接调用，超限抛 429（RATE_LIMITED，可重试）。
 * key 带上用途前缀，例如 `login:<ip>`、`turns:<userId>`，不同接口互不占用额度。
 */
export function rateLimit(key: string, opts: { points: number; windowMs: number }): void {
  if (!limiter.hit(key, opts)) {
    throw new ApiError(ErrorCode.RATE_LIMITED, '操作过于频繁，请稍后再试', 429, true);
  }
}

/** 客户端 IP：取 x-forwarded-for 的第一个值；反向代理没透传时落到固定桶（此时所有人共用额度） */
export function clientIp(req: Request): string {
  return req.headers.get('x-forwarded-for')?.split(',')[0]?.trim().slice(0, 64) || 'unknown';
}
