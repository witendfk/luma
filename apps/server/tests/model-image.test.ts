import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import ts from 'typescript';
import { parseEnv } from '../src/lib/env';
import { imageModelConfig } from '../src/lib/model-image-config';

const teaching = { DATABASE_URL: 'postgresql://unused:unused@localhost:5432/unused', OPENAI_API_KEY: 'teaching-test-key', OPENAI_BASE_URL: 'https://teaching.example/v1', LUMA_MODEL_ID: 'teaching-model' };

test('图像模型独立路由：同平台兼容、独立平台及仅图像凭据均可配置', () => {
  const shared = parseEnv({ ...teaching, LUMA_IMAGE_MODEL_ID: 'image-model', LUMA_IMAGE_BASE_URL: ' ', LUMA_IMAGE_API_KEY: '' });
  assert.deepEqual(imageModelConfig(shared), { modelId: 'image-model', apiKey: teaching.OPENAI_API_KEY, baseURL: teaching.OPENAI_BASE_URL });
  const separate = parseEnv({ ...teaching, LUMA_IMAGE_MODEL_ID: 'image-model', LUMA_IMAGE_API_KEY: 'image-test-key', LUMA_IMAGE_BASE_URL: 'https://images.example/v1' });
  assert.deepEqual(imageModelConfig(separate), { modelId: 'image-model', apiKey: 'image-test-key', baseURL: 'https://images.example/v1' });
  assert.equal(separate.LUMA_MODEL_ID, 'teaching-model'); assert.equal(separate.OPENAI_API_KEY, teaching.OPENAI_API_KEY);
  assert.equal(imageModelConfig(parseEnv({ ...teaching, LUMA_IMAGE_MODEL_ID: '  ' })).modelId, 'gpt-image-1');
  const imageOnly = parseEnv({ DATABASE_URL: teaching.DATABASE_URL, LUMA_IMAGE_API_KEY: 'image-test-key', LUMA_IMAGE_BASE_URL: 'https://images.example/v1' });
  assert.equal(imageModelConfig(imageOnly).apiKey, 'image-test-key');
  assert.equal(imageModelConfig(parseEnv({ DATABASE_URL: teaching.DATABASE_URL, LUMA_IMAGE_API_KEY: 'image-test-key' })).baseURL, undefined);
});

test('独立地址不隐式复用教学密钥，错误不回显凭据且不阻塞教学配置解析', () => {
  const incomplete = parseEnv({ ...teaching, LUMA_IMAGE_BASE_URL: 'https://images.example/v1' });
  assert.equal(incomplete.LUMA_MODEL_ID, 'teaching-model');
  assert.throws(() => imageModelConfig(incomplete), (err: any) => {
    assert.match(err.message, /LUMA_IMAGE_API_KEY/); assert.equal(err.retryable, false);
    assert.ok(!err.message.includes(teaching.OPENAI_API_KEY)); return true;
  });
  assert.throws(() => imageModelConfig(parseEnv({ DATABASE_URL: teaching.DATABASE_URL })), /尚未配置/);
  assert.throws(() => parseEnv({ ...teaching, LUMA_IMAGE_BASE_URL: 'invalid-private-address' }), (err: any) => {
    assert.match(err.message, /LUMA_IMAGE_BASE_URL/); assert.ok(!err.message.includes('invalid-private-address')); return true;
  });
});

/** Run the actual image adapter with isolated SDK/accounting boundaries; never access a provider or database. */
function imageAdapter(config: ReturnType<typeof parseEnv>) {
  const filename = path.resolve(__dirname, '../src/lib/model-image.ts'), requireSource = createRequire(filename);
  const calls: { provider?: any; model?: string; request?: any; accounting: any[] } = { accounting: [] };
  const exports: any = {};
  const code = ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  vm.runInNewContext(code, { exports, Uint8Array, AbortSignal, Date, require: (name: string) => {
    if (name === './env') return { env: () => config };
    if (name === '@ai-sdk/openai') return { createOpenAI: (provider: any) => { calls.provider = provider; return { imageModel: (model: string) => { calls.model = model; return { modelId: model }; } }; } };
    if (name === 'ai') return { experimental_generateImage: async (request: any) => { calls.request = request; return { image: { uint8Array: new Uint8Array([1, 2, 3]) } }; } };
    if (name === './model-accounting') return { accountJobModel: async (...args: any[]) => { calls.accounting.push(args); return 'image-call'; } };
    return requireSource(name);
  } }, { filename });
  return { generate: exports.generateTeachingImage, calls };
}

test('实际图像适配器向专用服务装配请求、沿用预算记录且不调用教学模型', async () => {
  const config = parseEnv({ ...teaching, LUMA_IMAGE_MODEL_ID: 'image-model', LUMA_IMAGE_API_KEY: 'image-test-key', LUMA_IMAGE_BASE_URL: 'https://images.example/v1' });
  const { generate, calls } = imageAdapter(config);
  const result = await generate({ prompt: '当前知识点总结', trace: { jobId: 'job', workerId: 'worker' }, signal: new AbortController().signal });
  assert.deepEqual(Array.from(result), [1, 2, 3]);
  assert.equal(calls.provider.baseURL, 'https://images.example/v1'); assert.equal(calls.provider.apiKey, 'image-test-key');
  assert.equal(calls.model, 'image-model'); assert.equal(calls.request.prompt, '当前知识点总结'); assert.equal(calls.request.maxRetries, 0);
  assert.equal(calls.accounting.length, 2); assert.equal(calls.accounting[0][1], 'image');
  assert.equal(calls.accounting[1][2].model, 'image-model'); assert.equal(calls.accounting[1][2].callId, 'image-call');
});

test('图像配置不完整时，在预算预留和SDK调用前拒绝', async () => {
  const { generate, calls } = imageAdapter(parseEnv({ ...teaching, LUMA_IMAGE_BASE_URL: 'https://images.example/v1' }));
  await assert.rejects(generate({ prompt: '总结', trace: { jobId: 'job', workerId: 'worker' }, signal: new AbortController().signal }), /LUMA_IMAGE_API_KEY/);
  assert.equal(calls.accounting.length, 0); assert.equal(calls.provider, undefined); assert.equal(calls.request, undefined);
});
