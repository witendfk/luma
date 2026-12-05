import assert from 'node:assert/strict';
import test from 'node:test';
import { ProxyAgent } from 'undici';
import { modelFetch, observeModelFetch } from '../src/lib/model-fetch';
import { parseEnv } from '../src/lib/env';

test('模型代理配置限制协议，非法值及凭据不回显', () => {
  const base = { DATABASE_URL: 'postgresql://unused:unused@localhost/unused' };
  assert.equal(parseEnv({ ...base, LUMA_MODEL_PROXY_URL: ' ' }).LUMA_MODEL_PROXY_URL, undefined);
  assert.equal(parseEnv({ ...base, LUMA_MODEL_REASONING_EFFORT: 'medium' }).LUMA_MODEL_REASONING_EFFORT, 'medium');
  assert.equal(parseEnv({ ...base, LUMA_MODEL_REASONING_EFFORT: ' ' }).LUMA_MODEL_REASONING_EFFORT, undefined);
  assert.equal(parseEnv({ ...base, LUMA_MODEL_PROXY_URL: 'http://localhost:7897' }).LUMA_MODEL_PROXY_URL, 'http://localhost:7897');
  assert.throws(() => parseEnv({ ...base, LUMA_MODEL_PROXY_URL: 'socks5://secret:password@localhost:7897' }), (error: Error) => {
    assert.equal(error.message, '环境变量缺失或非法：LUMA_MODEL_PROXY_URL'); return true;
  });
});

test('首包观测不缓冲响应，保留状态/元数据并向上游传递取消', async () => {
  const events: string[] = [];
  let pulls = 0, cancellation: unknown;
  const upstream = new Response(new ReadableStream<Uint8Array>({
    pull(controller) { pulls++; controller.enqueue(new Uint8Array(pulls === 1 ? [] : [pulls])); },
    cancel(reason) { cancellation = reason; },
  }, { highWaterMark: 0 }), { status: 429, statusText: 'Rate limited', headers: { 'retry-after': '3' } });
  Object.defineProperty(upstream, 'url', { value: 'https://model.example/v1/chat/completions' });
  const signal = new AbortController().signal;
  const fetch = observeModelFetch(async (_input, init) => {
    assert.equal(init?.signal, signal); return upstream;
  }, { requestStarted: () => events.push('request'), responseHeaders: () => events.push('headers'), firstByte: () => events.push('byte') });
  const response = await fetch('https://model.example', { signal });
  assert.deepEqual(events, ['request', 'headers']);
  assert.equal(pulls, 0); // Fetch resolving must not wait for or pre-read the SSE body.
  assert.equal(response.status, 429); assert.equal(response.statusText, 'Rate limited');
  assert.equal(response.headers.get('retry-after'), '3'); assert.equal(response.url, upstream.url);
  const reader = response.body!.getReader();
  assert.equal((await reader.read()).value?.byteLength, 0);
  assert.deepEqual(events, ['request', 'headers']);
  assert.deepEqual((await reader.read()).value, new Uint8Array([2]));
  assert.deepEqual((await reader.read()).value, new Uint8Array([3]));
  assert.deepEqual(events, ['request', 'headers', 'byte']);
  await reader.cancel('student stopped'); assert.equal(cancellation, 'student stopped');
});

test('首包观测保留流结束、网络错误与取消错误，不吞错也不编造首包', async () => {
  const events: string[] = [];
  const observe = (fetch: typeof globalThis.fetch) => observeModelFetch(fetch, {
    requestStarted: () => events.push('request'), responseHeaders: () => events.push('headers'), firstByte: () => events.push('byte'),
  });
  const empty = await observe(async () => new Response(null, { status: 204 }))('https://model.example');
  assert.equal(empty.body, null); assert.deepEqual(events, ['request', 'headers']);
  const complete = await observe(async () => new Response('data: ready\n\n'))('https://model.example');
  assert.equal(await complete.text(), 'data: ready\n\n');
  const failure = new Error('upstream disconnected');
  const response = await observe(async () => new Response(new ReadableStream({ start(c) { c.error(failure); } })))('https://model.example');
  await assert.rejects(response.text(), (error) => error === failure);
  const abort = new DOMException('Stopped', 'AbortError');
  await assert.rejects(observe(async () => { throw abort; })('https://model.example'), (error) => error === abort);
  assert.equal(events.filter((e) => e === 'byte').length, 1);
});

test('模型专用 fetch 复用代理且保留流、请求头和取消信号，未配置时直连', async () => {
  const original = globalThis.fetch;
  const response = new Response('data: ready\n\n');
  let received: any;
  globalThis.fetch = async (input, init) => { received = { input, init }; return response; };
  try {
    assert.equal(typeof modelFetch(), 'function');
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

    const glmRequest = JSON.stringify({ model: 'glm-5.4', stream: true, tools: [{ type: 'function' }] });
    await fetch('https://open.bigmodel.cn/api/paas/v4/chat/completions', { method: 'POST', body: glmRequest });
    assert.equal(JSON.parse(received.init.body).tool_stream, true);
    const noteRequest = { model: 'glm-5.4', tools: [{ type:'function', function:{name:'submitKnowledgeNote'} }] };
    await fetch('https://model.example/v1/chat/completions', { method:'POST', body:JSON.stringify(noteRequest) });
    assert.deepEqual(JSON.parse(received.init.body).thinking, { type:'disabled' }, '知识整理直接输出内容，不消耗长推理');
    assert.equal(JSON.parse(received.init.body).tool_choice.function.name, 'submitKnowledgeNote');
    assert.equal(JSON.parse(received.init.body).reasoning_effort, undefined);
    const configured = { model: 'glm-5.4', stream: true, tools: [{}], reasoning_effort: 'medium' };
    await fetch('https://model.example/v1/chat/completions', { method: 'POST', body: JSON.stringify(configured) });
    assert.deepEqual(JSON.parse(received.init.body), { ...configured, tool_stream: true });
    await fetch('https://open.bigmodel.cn/api/paas/v4/chat/completions', { method: 'POST', body: JSON.stringify({ model: 'other', stream: true, tools: [{}] }) });
    assert.equal(JSON.parse(received.init.body).tool_stream, undefined);
    await fetch('https://model.example/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: 'glm-5.4', stream: true, tools: [{}] }) });
    assert.equal(JSON.parse(received.init.body).tool_stream, true);

    await modelFetch()('https://open.bigmodel.cn/api/paas/v4/chat/completions', { method: 'POST', body: glmRequest });
    assert.equal(JSON.parse(received.init.body).tool_stream, true);
  } finally { globalThis.fetch = original; }
});
