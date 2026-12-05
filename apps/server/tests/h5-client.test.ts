import assert from 'node:assert/strict';
import test from 'node:test';
import { miniappSandbox } from './helpers/miniapp';

test('H5 uses actual selected blob MIME and size without miniapp file APIs', async () => {
  let blob = new Blob(['photo'], { type: 'image/jpeg' });
  const sandbox = miniappSandbox({ '@/config': { IS_H5: true } }, { fetch: async () => ({ ok: true, blob: async () => blob }) });
  const info = sandbox.load('@/utils/upload-image').uploadImageInfo;
  assert.equal((await info({ path: 'blob:photo' })).format, 'jpeg');
  assert.equal((await info({ path: 'blob:photo', size: 999 })).sizeBytes, 5);
  blob = new Blob(['file'], { type: 'image/gif' });
  await assert.rejects(info({ path: 'blob:photo' }), /JPG/);
});

function streamFixture(fetcher: typeof fetch) {
  let token: string | null = 'test-session';
  const sandbox = miniappSandbox({ '@/config': { API_BASE: '' }, './token': {
    getToken: () => token, clearToken: () => { token = null; },
  } }, { window: {}, fetch: fetcher, AbortController });
  const events: any[] = [], errors: string[] = [];
  let done = 0;
  const handle = sandbox.load('@/utils/sse').openTurnStream({ conversationId: 'test', body: { text: 'hello' },
    onEvent: (event: unknown) => events.push(event), onError: (message: string) => errors.push(message), onDone: () => done++,
  });
  return { events, errors, handle, done: () => done, token: () => token };
}
const tick = () => new Promise(resolve => setImmediate(resolve));
async function until(ready: () => boolean) {
  for (let i = 0; i < 200 && !ready(); i++) await tick();
  assert.ok(ready(), 'stream callback did not arrive');
}
const frame = (event: unknown) => new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`);

test('H5 emits split UTF-8 SSE text before connection ends and settles once', async () => {
  let sink!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start(c) { sink = c; } });
  const fixture = streamFixture((async (_url, init) => {
    assert.equal(init?.method, 'POST');
    assert.equal((init?.headers as any).Authorization, 'Bearer test-session');
    return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
  }) as typeof fetch);
  const bytes = frame({ type: 'text.delta', runId: 'r', delta: '你好' });
  for (const byte of bytes) sink.enqueue(new Uint8Array([byte]));
  await until(() => fixture.events.length > 0 || fixture.errors.length > 0);
  assert.equal(fixture.events[0]?.delta, '你好', fixture.errors.join('; '));
  assert.equal(fixture.done(), 0, 'first text must arrive while response is still open');
  sink.enqueue(frame({ type: 'run.completed', runId: 'r' }));
  await until(() => fixture.done() > 0 || fixture.errors.length > 0); assert.equal(fixture.done(), 1); assert.equal(fixture.errors.length, 0);
});

test('H5 truncated streams report reconciliation; 401 expires login', async () => {
  const truncated = streamFixture((async () => new Response(frame({ type: 'text.delta', runId: 'r', delta: '保留' }))) as typeof fetch);
  await until(() => truncated.errors.length > 0);
  assert.equal(truncated.events[0]?.delta, '保留');
  assert.equal(truncated.done(), 0); assert.match(truncated.errors[0]!, /未完整/);
  const unauthorized = streamFixture((async () => new Response('{"ok":false,"error":{"code":"UNAUTHENTICATED","message":"登录已过期"}}', { status: 401 })) as typeof fetch);
  await until(() => unauthorized.errors.length > 0); assert.equal(unauthorized.token(), null); assert.equal(unauthorized.errors[0], '登录已过期');
});

test('H5 cancellation aborts fetch and ignores subsequent callbacks', async () => {
  let signal: AbortSignal | undefined;
  const fixture = streamFixture((async (_url, init) => {
    signal = init?.signal as AbortSignal;
    return new Promise((_resolve, reject) => signal!.addEventListener('abort', () => reject(new Error('aborted'))));
  }) as typeof fetch);
  fixture.handle.abort(); await tick();
  assert.equal(signal?.aborted, true); assert.equal(fixture.errors.length + fixture.events.length + fixture.done(), 0);
});
