import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { ErrorCode } from '@luma/shared';
import { parseEnv } from '../src/lib/env';
import { replaceMethod } from './helpers/mock';

const database = 'postgresql://review:review@localhost:5432/review';

test('示例中的空可选配置可用于启动，非法非空 URL 仍被拒绝', () => {
  const parsed = parseEnv({ DATABASE_URL: database, OPENAI_BASE_URL: '', COS_BUCKET: '  ' });
  assert.equal(parsed.OPENAI_BASE_URL, undefined);
  assert.equal(parsed.COS_BUCKET, undefined);
  assert.equal(parsed.CONTEXT_INPUT_TOKENS, 300000);
  assert.equal(parsed.LONG_TASK_CONTEXT_INPUT_TOKENS, 1000000);
  assert.equal(parsed.MAX_RUN_TOKENS, 0);
  assert.equal(parsed.MODEL_CONTEXT_TOKENS, undefined);
  assert.equal(parseEnv({ DATABASE_URL: database, MAX_RUN_TOKENS: 900000 }).MAX_RUN_TOKENS, 900000);
  assert.equal(parseEnv({ DATABASE_URL: database, MODEL_CONTEXT_TOKENS: 64000 }).MODEL_CONTEXT_TOKENS, 64000);
  assert.throws(() => parseEnv({ DATABASE_URL: database, OPENAI_BASE_URL: 'not a url' }), /OPENAI_BASE_URL/);
});

test('生产和测试环境拒绝假登录，开发环境仍可显式启用', () => {
  for (const NODE_ENV of ['production', 'test']) {
    assert.throws(() => parseEnv({ DATABASE_URL: database, NODE_ENV, LUMA_DEV_FAKE_LOGIN: 'true' }), /LUMA_DEV_FAKE_LOGIN/);
  }
  assert.equal(parseEnv({ DATABASE_URL: database, NODE_ENV: 'development', LUMA_DEV_FAKE_LOGIN: '1' }).LUMA_DEV_FAKE_LOGIN, true);
});

test('开发与生产服务拒绝模型mock，只有隔离测试进程可启用', () => {
  for (const NODE_ENV of ['development', 'production']) {
    assert.throws(() => parseEnv({ DATABASE_URL: database, NODE_ENV, LUMA_MOCK_AGENT: 'true' }), /LUMA_MOCK_AGENT/);
  }
  assert.equal(parseEnv({ DATABASE_URL: database, NODE_ENV: 'test', LUMA_MOCK_AGENT: 'true' }).LUMA_MOCK_AGENT, true);
});

test('独立 worker 使用 Next.js 环境文件优先级，不依赖当前目录', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'luma-env-test-'));
  try {
    fs.writeFileSync(path.join(dir, '.env'), 'LUMA_ENV_PROBE=base\n');
    fs.writeFileSync(path.join(dir, '.env.development.local'), 'LUMA_ENV_PROBE=development-local\n');
    const entry = path.resolve(__dirname, '../src/worker/load-env.ts');
    const script = `require(${JSON.stringify(entry)}).loadWorkerEnv(${JSON.stringify(dir)}); console.log(process.env.LUMA_ENV_PROBE)`;
    const result = execFileSync(process.execPath, ['--require', require.resolve('tsx/cjs'), '-e', script], {
      cwd: os.tmpdir(), env: { PATH: process.env.PATH, NODE_ENV: 'development' }, encoding: 'utf8',
    });
    assert.match(result, /development-local/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('假登录拒绝普通 code 和空身份，不将不同微信用户归到统一账号', async (t) => {
  Object.assign(process.env, { NODE_ENV: 'development' });
  process.env.DATABASE_URL = database;
  process.env.LUMA_DEV_FAKE_LOGIN = 'true';
  delete process.env.OPENAI_BASE_URL;
  const { db } = await import('../src/lib/db');
  const { wechatLogin } = await import('../src/lib/auth');
  const identities: string[] = [];
  replaceMethod(t, db.user, 'upsert', async ({ where }: any) => {
    identities.push(where.openid);
    return { id: where.openid };
  });
  replaceMethod(t, db.authSession, 'create', async () => ({}));
  // 登录成功后会清理该用户的失效凭据；这里不连库，只记下调用参数
  const pruned: any[] = [];
  replaceMethod(t, db.authSession, 'deleteMany', async ({ where }: any) => { pruned.push(where); return { count: 0 }; });
  for (const code of ['actual-wechat-code', 'dev:', 'dev:   ']) {
    await assert.rejects(wechatLogin(code), /开发登录凭证/);
  }
  await wechatLogin('dev:teacher-A');
  await wechatLogin('dev:teacher-B');
  assert.deepEqual(identities, ['dev:teacher-A', 'dev:teacher-B']);
  // 只在登录成功后清理，且只清该用户已撤销、已过期的行
  assert.deepEqual(pruned.map((where) => where.userId), ['dev:teacher-A', 'dev:teacher-B']);
  assert.deepEqual(pruned[0].OR, [{ revokedAt: { not: null } }, { expiresAt: { lte: pruned[0].OR[1].expiresAt.lte } }]);
  assert.ok(pruned[0].OR[1].expiresAt.lte instanceof Date);
});

test('真实微信登录：超时或异常状态返回可重试的 502 且不清登录态，errmsg 只进服务端日志', () => {
  // env() 的解析结果按进程缓存，上一个用例已按假登录缓存；真实微信分支放到子进程里验证
  const script = `
    (async () => {
      const { db } = require(${JSON.stringify(path.resolve(__dirname, '../src/lib/db'))});
      const { wechatLogin } = require(${JSON.stringify(path.resolve(__dirname, '../src/lib/auth'))});
      db.user.upsert = async ({ where }) => ({ id: 'user-' + where.openid });
      db.authSession.create = async () => ({});
      const pruned = [];
      db.authSession.deleteMany = async ({ where }) => { pruned.push(where); return { count: 0 }; };
      const warnings = [];
      console.warn = (...args) => warnings.push(args.map((value) => JSON.stringify(value)));
      let reply = 'timeout';
      const replies = {
        timeout: () => new Promise((_, reject) => reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))),
        status: () => new Response('upstream down', { status: 502 }),
        errmsg: () => Response.json({ errcode: 40029, errmsg: 'invalid code, rid: abc' }),
        ok: () => Response.json({ openid: 'o-real', session_key: 'session-key-value' }),
      };
      const calls = [];
      globalThis.fetch = async (url, init) => {
        // 请求地址里带 AppSecret：测试输出里只留参数名
        calls.push({ query: [...url.searchParams.keys()], hasSignal: init?.signal instanceof AbortSignal });
        return replies[reply]();
      };
      const attempt = async (code) => {
        try { return { ok: true, value: await wechatLogin(code) }; }
        catch (err) { return { ok: false, code: err.code, status: err.status, message: err.message, retryable: err.retryable }; }
      };
      const result = {};
      for (const mode of ['timeout', 'status', 'errmsg', 'ok']) { reply = mode; result[mode] = await attempt('code-' + mode); }
      console.log('__RESULT__' + JSON.stringify({ result, warnings, pruned, calls }));
    })().catch((err) => { console.error(err); process.exit(1); });
  `;
  const output = execFileSync(process.execPath, ['--require', require.resolve('tsx/cjs'), '-e', script], {
    cwd: os.tmpdir(), encoding: 'utf8',
    env: { PATH: process.env.PATH, NODE_ENV: 'development', DATABASE_URL: database, WECHAT_APPID: 'wx-test', WECHAT_APP_SECRET: 'secret-value' },
  });
  const { result, warnings, pruned, calls } = JSON.parse(output.split('\n').find((line) => line.startsWith('__RESULT__'))!.slice('__RESULT__'.length));

  const unavailable = { ok: false, code: ErrorCode.MODEL_UNAVAILABLE, status: 502, message: '微信登录服务暂不可用', retryable: true };
  assert.deepEqual(result.timeout, unavailable);
  assert.deepEqual(result.status, unavailable);
  // code 无效仍是 401 UNAUTHENTICATED：学生重新登录即可，但看不到微信的原始 errmsg
  assert.deepEqual(result.errmsg, { ok: false, code: ErrorCode.UNAUTHENTICATED, status: 401, message: '微信登录失败，请重新登录', retryable: false });
  assert.equal(result.ok.ok, true);
  assert.equal(result.ok.value.userId, 'user-o-real');
  assert.match(result.ok.value.token, /^lum_/);

  // 每次请求都带超时信号；AppSecret 与 session_key 不出现在测试输出里
  assert.equal(calls.length, 4);
  assert.ok(calls.every((call: any) => call.hasSignal && call.query.includes('js_code')));
  const logged = JSON.stringify({ warnings, result, calls });
  assert.equal(logged.includes('secret-value'), false);
  assert.equal(logged.includes('session-key-value'), false);
  // 微信给的 errmsg 只进服务端日志
  assert.equal(logged.includes('invalid code'), true);
  assert.equal(JSON.stringify(result).includes('invalid code'), false);
  // 成功登录后清理的是本人已撤销、已过期的凭据
  assert.equal(pruned.length, 1);
  assert.equal(pruned[0].userId, 'user-o-real');
  assert.deepEqual(pruned[0].OR[0], { revokedAt: { not: null } });
  assert.equal(typeof pruned[0].OR[1].expiresAt.lte, 'string');
});

test('登录路由按客户端 IP 限 10 次/分钟，code 最长 256', async (t) => {
  const { POST } = await import('../src/app/api/auth/wechat/login/route');
  const { authService } = await import('../src/services/auth.service');
  replaceMethod(t, console, 'warn', () => {});
  replaceMethod(t, authService, 'login', async (code: string) => ({ userId: 'u1', token: 'lum_test', expiresAt: new Date(0), code }));
  const call = (code: string, ip: string) => POST(new Request('http://localhost/api/auth/wechat/login', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip }, body: JSON.stringify({ code }),
  }) as never);
  // 进程内共享同一个限流器：每个用例用自己的 IP 段
  const ip = () => `198.51.100.${1 + Math.floor(Math.random() * 200)}`;
  const first = ip();
  let second = ip();
  if (second === first) second = '203.0.113.9';
  for (let i = 0; i < 10; i += 1) assert.equal((await call('wx-code', `${first}, 10.0.0.1`)).status, 200);
  // 取 x-forwarded-for 的第一个值：同一 IP 的第 11 次被限流，另一个 IP 不受影响
  const limited = await call('wx-code', first);
  assert.equal(limited.status, 429);
  assert.equal((await limited.json()).error.code, ErrorCode.RATE_LIMITED);
  assert.equal((await call('wx-code', second)).status, 200);
  // 超长的 code 被参数校验拒绝
  const tooLong = await call('x'.repeat(257), second);
  assert.equal(tooLong.status, 400);
  assert.match((await tooLong.json()).error.message, /code: .*at most 256/);
});
