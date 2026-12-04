import assert from 'node:assert/strict';
import test from 'node:test';
import { ErrorCode } from '@luma/shared';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { ApiError, toApiError } from '../src/lib/errors';
import { json, withRoute } from '../src/lib/http';
import { replaceMethod } from './helpers/mock';

// lib/http 经由鉴权引入数据库客户端；这里不连库，只给个占位
process.env.DATABASE_URL = 'postgresql://review:review@localhost:5432/review';

const url = 'http://localhost/api/conversations/c1/turns';
const post = (body: string | null, headers: Record<string, string> = {}) =>
  new Request(url, { method: 'POST', ...(body === null ? {} : { body }), headers });

test('请求体不是合法 JSON 时返回 400，而不是 500', async () => {
  for (const body of ['{"text": ', 'not json', '']) {
    const req = post(body, { 'content-type': 'application/json' });
    const res = await withRoute(req, async () => json(await req.json()));
    assert.equal(res.status, 400, JSON.stringify(body));
    const { error } = await res.json();
    assert.equal(error.code, ErrorCode.INVALID_FORMAT);
    assert.equal(error.message, '请求体不是合法的 JSON');
    assert.equal(typeof error.requestId, 'string');
  }
  // 路由自己吞掉解析错误的做法保持不变（如 POST /conversations 把空请求体当成空对象）
  const req = post('not json');
  const res = await withRoute(req, async () => json(await req.json().catch(() => ({}))));
  assert.deepEqual(await res.json(), { ok: true, data: {} });
});

test('请求体超过上限时返回 413 且不进入处理函数；调用处可以放宽上限', async () => {
  let entered = 0;
  const handler = async () => { entered += 1; return json({}); };
  const oversized = post('x', { 'content-length': String(1024 * 1024 + 1) });
  const res = await withRoute(oversized, handler);
  assert.equal(res.status, 413);
  const { error } = await res.json();
  assert.equal(error.code, ErrorCode.INVALID_FORMAT);
  assert.equal(error.message, '请求体过大（上限 1 MB）');
  assert.equal(entered, 0);

  // 默认上限以内的请求正常处理
  assert.equal((await withRoute(post('x', { 'content-length': String(1024 * 1024) }), handler)).status, 200);
  // 上传文件路由的用法：放宽到 8MB 加表单开销
  const upload = post('x', { 'content-length': String(8 * 1024 * 1024) });
  assert.equal((await withRoute(upload, handler, { maxBodyBytes: 8 * 1024 * 1024 + 64 * 1024 })).status, 200);
  assert.equal(entered, 2);
});

test('未处理错误返回 500：响应体不含堆栈和原始消息，服务端日志带 requestId 和路由', async (t) => {
  const lines: unknown[][] = [];
  replaceMethod(t, console, 'error', (...args: unknown[]) => { lines.push(args); });
  replaceMethod(t, console, 'warn', (...args: unknown[]) => { lines.push(args); });
  const req = new Request(`${url}?token=should-not-log`, { method: 'POST', headers: { 'x-request-id': 'req_http_1' }, body: '{}' });
  const res = await withRoute(req, async () => { throw new Error('内部细节 token=should-not-return'); });
  assert.equal(res.status, 500);
  const text = await res.text();
  const { error } = JSON.parse(text);
  assert.deepEqual(Object.keys(error).sort(), ['code', 'message', 'requestId', 'retryable']);
  assert.equal(error.code, ErrorCode.INTERNAL);
  assert.equal(error.message, '服务内部错误');
  assert.equal(error.retryable, false);
  assert.equal(error.requestId, 'req_http_1');
  for (const leak of ['内部细节', 'should-not-return', 'should-not-log', '    at ', 'Error:']) {
    assert.equal(text.includes(leak), false, `响应体不应包含 ${leak}`);
  }
  // 日志带 requestId 与路由；只记路径不记查询串，原始错误只留在服务端
  assert.equal(lines.length, 1);
  assert.equal(lines[0][0], '[api] req_http_1 POST /api/conversations/c1/turns 500 INTERNAL 未处理错误');
  assert.equal(String(lines[0][0]).includes('should-not-log'), false);
  assert.ok(lines[0][1] instanceof Error);
});

test('参数校验和业务错误按各自状态码返回，日志各留一行摘要且不含入参', async (t) => {
  const lines: unknown[] = [];
  replaceMethod(t, console, 'warn', (...args: unknown[]) => { lines.push(args[0]); });
  const req = post('{"action":"client-typed-value"}');
  const invalid = await withRoute(req, async () => json(z.object({ action: z.enum(['cancel', 'retry']) }).parse(await req.json())));
  assert.equal(invalid.status, 400);
  // 校验详情回给客户端，但不进日志（zod 的 message 会带客户端传入的值）
  assert.match((await invalid.json()).error.message, /^参数校验失败：action: .*client-typed-value/);

  const busy = await withRoute(post(null), async () => { throw new ApiError(ErrorCode.CONVERSATION_BUSY, '忙', 409, true); });
  assert.equal(busy.status, 409);
  assert.equal((await busy.json()).error.retryable, true);

  assert.equal(lines.length, 2);
  assert.match(String(lines[0]), /^\[api\] [0-9a-f-]{36} POST \/api\/conversations\/c1\/turns 400 INVALID_FORMAT$/);
  assert.match(String(lines[1]), /^\[api\] [0-9a-f-]{36} POST \/api\/conversations\/c1\/turns 409 CONVERSATION_BUSY$/);
  assert.equal(lines.some((line) => String(line).includes('client-typed-value')), false);
});

test('客户端带的 x-request-id 只在短且安全时采用，其余换成新生成的并回在响应头里', async () => {
  const trusted = new Request(url, { method: 'POST', headers: { 'x-request-id': 'req_abc-1.2:3' }, body: '{}' });
  const res = await withRoute(trusted, async ({ requestId }) => json({ requestId }));
  assert.equal(res.headers.get('x-request-id'), 'req_abc-1.2:3');
  assert.deepEqual(await res.json(), { ok: true, data: { requestId: 'req_abc-1.2:3' } });

  for (const unsafe of ['x'.repeat(65), 'has space', 'quote"value']) {
    const req = new Request(url, { method: 'POST', headers: { 'x-request-id': unsafe }, body: '{}' });
    const res = await withRoute(req, async ({ requestId }) => json({ requestId }));
    const echoed = (await res.json()).data.requestId;
    assert.match(echoed, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    assert.equal(res.headers.get('x-request-id'), echoed);
  }
});

test('Prisma 里能确定由入参引起的错误转成 4xx，其余保持 500', async (t) => {
  const version = Prisma.prismaVersion.client;
  const known = (code: string) => new Prisma.PrismaClientKnownRequestError('Prisma 内部消息', { code, clientVersion: version });

  // 操作依赖的记录不存在 → 404；查询参数非法 → 400。对外不带 Prisma 的原始消息
  const missing = toApiError(known('P2025'));
  assert.equal(missing.status, 404);
  assert.equal(missing.code, ErrorCode.NOT_FOUND);
  assert.equal((missing.cause as Prisma.PrismaClientKnownRequestError).code, 'P2025');
  const invalid = toApiError(new Prisma.PrismaClientValidationError('Invalid value for argument `take`: client-typed-value', { clientVersion: version }));
  assert.equal(invalid.status, 400);
  assert.equal(invalid.code, ErrorCode.INVALID_FORMAT);
  assert.equal(invalid.message, '请求参数不合法');

  // 分不清是入参还是服务端问题的一律 500：唯一约束、外键、连接池、未知错误，以及只是同名的普通错误
  const sameName = Object.assign(new Error('x'), { name: 'PrismaClientValidationError', code: 'P2025' });
  for (const err of [known('P2002'), known('P2003'), known('P2024'), new Prisma.PrismaClientUnknownRequestError('x', { clientVersion: version }), sameName, new Error('x'), 'text', null]) {
    const apiErr = toApiError(err);
    assert.equal(apiErr.status, 500, String(err));
    assert.equal(apiErr.code, ErrorCode.INTERNAL);
    assert.equal(apiErr.message, '服务内部错误');
  }
  const busy = new ApiError(ErrorCode.CONVERSATION_BUSY, '忙', 409, true);
  assert.equal(toApiError(busy), busy);

  // 经路由返回时日志标明来源，便于区分业务上的“不存在”
  const lines: unknown[] = [];
  replaceMethod(t, console, 'warn', (...args: unknown[]) => { lines.push(args[0]); });
  const res = await withRoute(post('{}'), async () => { throw known('P2025'); });
  assert.equal(res.status, 404);
  assert.equal((await res.json()).error.code, ErrorCode.NOT_FOUND);
  assert.equal(lines.some((line) => / 404 NOT_FOUND \(P2025\)$/.test(String(line))), true);
});


test('无Content-Length的实际大JSON读取也受上限保护，不能先完整读完再校验', async () => {
  const req = post(JSON.stringify({ text: 'x'.repeat(1024 * 1024) }), { 'content-type': 'application/json' });
  assert.equal(req.headers.get('content-length'), null);
  const res = await withRoute(req, async () => json(await req.json()));
  assert.equal(res.status, 413);
  const small = post('{"text":"继续"}');
  assert.equal((await withRoute(small, async () => json(await small.json()))).status, 200);
});
