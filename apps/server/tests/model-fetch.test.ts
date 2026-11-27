import assert from 'node:assert/strict';
import test from 'node:test';
import { ProxyAgent } from 'undici';
import { modelFetch } from '../src/lib/model-fetch';
import { parseEnv } from '../src/lib/env';

test('模型代理配置限制协议，非法值及凭据不回显', () => {
  const base = { DATABASE_URL: 'postgresql://unused:unused@localhost/unused' };
  assert.equal(parseEnv({ ...base, LUMA_MODEL_PROXY_URL: ' ' }).LUMA_MODEL_PROXY_URL, undefined);
  assert.equal(parseEnv({ ...base, LUMA_MODEL_PROXY_URL: 'http://localhost:7897' }).LUMA_MODEL_PROXY_URL, 'http://localhost:7897');
  assert.throws(() => parseEnv({ ...base, LUMA_MODEL_PROXY_URL: 'socks5://secret:password@localhost:7897' }), (error: Error) => {
    assert.equal(error.message, '环境变量缺失或非法：LUMA_MODEL_PROXY_URL'); return true;
  });
});

test('模型专用 fetch 复用代理且保留流、请求头和取消信号，未配置时直连', async () => {
  const original = globalThis.fetch;
  const response = new Response('data: ready\n\n');
  let received: any;
  globalThis.fetch = async (input, init) => { received = { input, init }; return response; };
  try {
    assert.equal(modelFetch(), globalThis.fetch);
    const fetch = modelFetch('http://127.0.0.1:7897');
    assert.equal(modelFetch('http://127.0.0.1:7897'), fetch);
    const signal = new AbortController().signal;
    assert.equal(await fetch('https://model.example/v1/responses', { method: 'POST', headers: { Authorization: 'Bearer isolated' }, body: '{}', signal }), response);
    assert.equal(received.input, 'https://model.example/v1/responses');
    assert.ok(received.init.dispatcher instanceof ProxyAgent);
    assert.equal(received.init.signal, signal);
    assert.deepEqual(received.init.headers, { Authorization: 'Bearer isolated' });
    assert.equal(received.init.body, '{}');
    assert.equal(received.init.method, 'POST');
  } finally { globalThis.fetch = original; }
});
