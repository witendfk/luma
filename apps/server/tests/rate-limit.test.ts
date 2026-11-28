import assert from 'node:assert/strict';
import test from 'node:test';
import { ErrorCode } from '@luma/shared';
import { ApiError } from '../src/lib/errors';
import { clientIp, createRateLimiter, rateLimit } from '../src/lib/rate-limit';

const minute = { points: 3, windowMs: 60_000 };

test('窗口内放行，超过额度后拒绝且不再计数；窗口过期后恢复', () => {
  let now = 1_000;
  const limiter = createRateLimiter(() => now);
  assert.deepEqual([1, 2, 3].map(() => limiter.hit('turns:u1', minute)), [true, true, true]);
  // 超限的请求只返回 false，不计数：窗口不会因为持续请求而越拖越长
  now += 59_999;
  assert.deepEqual([1, 2, 3].map(() => limiter.hit('turns:u1', minute)), [false, false, false]);
  now += 1;
  assert.equal(limiter.hit('turns:u1', minute), true);
});

test('不同 key 互不影响', () => {
  const limiter = createRateLimiter(() => 0);
  for (let i = 0; i < 3; i += 1) limiter.hit('turns:u1', minute);
  assert.equal(limiter.hit('turns:u1', minute), false);
  assert.equal(limiter.hit('turns:u2', minute), true);
  assert.equal(limiter.hit('retry:u1', minute), true);
});

test('过期条目会被清理，表不会只增不减', () => {
  let now = 0;
  const limiter = createRateLimiter(() => now);
  for (let i = 0; i < 100; i += 1) limiter.hit(`login:10.0.${Math.floor(i / 256)}.${i % 256}`, minute);
  assert.equal(limiter.size, 100);
  // 窗口（60 秒）已过，并且过了下一个清理间隔（30 秒）
  now += 90_000;
  limiter.hit('turns:u1', minute);
  assert.equal(limiter.size, 1);
});

test('短时间涌入大量不同 key 时按硬上限淘汰最旧的条目，而不是继续增长', () => {
  const limiter = createRateLimiter(() => 0);
  for (let i = 0; i < 10_050; i += 1) limiter.hit(`login:${i}`, minute);
  assert.equal(limiter.size, 10_000);
  // 被淘汰的最早条目重新获得额度；淘汰是放宽而不是拒绝
  assert.equal(limiter.hit('login:0', minute), true);
  assert.equal(limiter.size, 10_000);
});

test('rateLimit 超限抛 429 RATE_LIMITED，标记可重试', () => {
  // 进程内共享同一个限流器，用不会撞车的 key
  const key = `test:${Date.now()}:${Math.random()}`;
  const limit = { points: 10, windowMs: 60_000 };
  for (let i = 0; i < 10; i += 1) rateLimit(key, limit);
  assert.throws(() => rateLimit(key, limit), (err: unknown) =>
    err instanceof ApiError && err.code === ErrorCode.RATE_LIMITED && err.status === 429 &&
    err.retryable === true && err.message === '操作过于频繁，请稍后再试');
});

test('客户端 IP 取 x-forwarded-for 的第一个值，没有该头时落到固定桶', () => {
  assert.equal(clientIp(new Request('http://x/', { headers: { 'x-forwarded-for': ' 203.0.113.7, 10.0.0.1' } })), '203.0.113.7');
  assert.equal(clientIp(new Request('http://x/', { headers: { 'x-forwarded-for': '   ' } })), 'unknown');
  assert.equal(clientIp(new Request('http://x/')), 'unknown');
  assert.equal(clientIp(new Request('http://x/', { headers: { 'x-forwarded-for': 'a'.repeat(500) } })).length, 64);
});
