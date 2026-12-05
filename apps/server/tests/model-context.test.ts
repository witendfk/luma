import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';
import { MockLanguageModelV2, convertArrayToReadableStream } from 'ai/test';
import { modelInputTokens, modelContextWindow, ModelContextError, assertContextWindow, validateOutputReserve, availableMaterialOutput } from '../src/lib/model-context';
import { nextAgentStep, generateJson, nativeTool, summarizeContext } from '../src/lib/model';
import { budgetContext } from '../src/agent/context';

Object.assign(process.env, { DATABASE_URL: 'postgresql://unused:unused@localhost:5432/unused',
  MODEL_CONTEXT_TOKENS: '64000', CONTEXT_INPUT_TOKENS: '32000', LONG_TASK_CONTEXT_INPUT_TOKENS: '1000000',
  MODEL_OUTPUT_TOKENS: '16384', MODEL_MAX_OUTPUT_TOKENS: '128000' });
delete process.env.OPENAI_BASE_URL;

const config = { MODEL_CONTEXT_TOKENS: 64000, CONTEXT_INPUT_TOKENS: 300000, LONG_TASK_CONTEXT_INPUT_TOKENS: 1000000 };
test('知识卡输出额度由模型容量与剩余上下文决定，没有固定一万token上限', () => {
  assert.equal(availableMaterialOutput(5000, 1000000, { MODEL_MAX_OUTPUT_TOKENS: 128000 }), 128000);
  assert.equal(availableMaterialOutput(55000, 64000, { MODEL_MAX_OUTPUT_TOKENS: 128000 }), 9000);
  assert.equal(availableMaterialOutput(5000, 64000, {}), 59000);
  assert.throws(() => availableMaterialOutput(64000, 64000, {}), ModelContextError);
});
function generatingModel() {
  return new MockLanguageModelV2({ doGenerate: async () => ({
    content: [{ type: 'text', text: '{"ok":true}' }], finishReason: 'stop',
    usage: { inputTokens: 20, outputTokens: 5, totalTokens: 25 }, warnings: [],
  }) });
}

test('模型真实窗口同时约束对话与材料，应用配置不能擅自放大模型容量', () => {
  assert.equal(modelContextWindow('dialogue', config), 64000);
  assert.equal(modelContextWindow('material', config), 64000);
  assert.equal(modelContextWindow('dialogue', { ...config, MODEL_CONTEXT_TOKENS: 2000000 }), 300000);
  assert.equal(modelContextWindow('material', { ...config, MODEL_CONTEXT_TOKENS: undefined }), 300000);
});

test('输入和完整输出预留共享窗口，边界恰好可用、不足一token即拒绝', () => {
  assertContextWindow(48000, 16000, 64000);
  assert.throws(() => assertContextWindow(48001, 16000, 64000), ModelContextError);
  for (const bad of [0, -1, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => validateOutputReserve(bad), /输出预留无效/);
  }
  validateOutputReserve(32768, { MODEL_MAX_OUTPUT_TOKENS: 128000 });
  assert.throws(() => validateOutputReserve(128001, { MODEL_MAX_OUTPUT_TOKENS: 128000 }), ModelContextError);
});

test('工具schema和图片都计入窗口，图片大小不按字节重复编码', async () => {
  const base = { system: '规则', messages: [{ role: 'user' as const, content: '题目' }], tools: {} };
  const tools = { read: nativeTool({ name: 'read', description: '只读工具', inputSchema: z.object({ query: z.string().describe('schema detail '.repeat(4000)) }) }) };
  assert.ok(modelInputTokens({ ...base, tools }) > modelInputTokens(base) + 4000);
  const withImage = { ...base, messages: [{ role: 'user' as const, content: [
    { type: 'text' as const, text: '题目' }, { type: 'image' as const, image: new Uint8Array(100000) },
  ] }] };
  const smallerImage = { ...withImage, messages: [{ ...withImage.messages[0]!, content: [
    { type: 'text' as const, text: '题目' }, { type: 'image' as const, image: new Uint8Array(1) },
  ] }] };
  assert.equal(modelInputTokens(withImage), modelInputTokens(smallerImage));
  const model = new MockLanguageModelV2({ doStream: async () => ({ stream: convertArrayToReadableStream([]) }) });
  await assert.rejects(nextAgentStep({ ...base, tools, model, purpose: 'test', maxOutputTokens: 500, contextWindowTokens: 3000 }), ModelContextError);
  await assert.rejects(nextAgentStep({ ...withImage, model, purpose: 'test', maxOutputTokens: 500, contextWindowTokens: 3000 }), ModelContextError);
  assert.equal(model.doStreamCalls.length, 0, '溢出时不发起上游请求');
});

test('16384和32768输出不会被固定16000拦截，前提是整个请求放得下', async () => {
  for (const maxOutputTokens of [undefined, 32768]) {
    const model = generatingModel();
    const value = await generateJson({ model, system: '规则', prompt: '生成合法结构', purpose: 'practice',
      ...(maxOutputTokens ? { maxOutputTokens } : {}), parse: JSON.parse });
    assert.deepEqual(value, { ok: true });
    assert.equal(model.doGenerateCalls[0]!.maxOutputTokens, maxOutputTokens ?? 16384);
  }
});

test('材料总占用超过真实窗口时发送前拒绝，原始输入不被静默裁剪', async () => {
  const model = generatingModel(), prompt = '关键条件 '.repeat(15000);
  const input = { model, system: '规则', prompt, purpose: 'practice', maxOutputTokens: 32768, parse: JSON.parse };
  await assert.rejects(generateJson(input), ModelContextError);
  assert.equal(model.doGenerateCalls.length, 0);
  assert.equal(input.prompt, prompt);
});

test('格式修复携带上次完整输出时重新检查窗口，不能绕过保护或发布草稿', async () => {
  const model = new MockLanguageModelV2({ doGenerate: async () => ({
    content: [{ type: 'text', text: 'invalid '.repeat(80000) }], finishReason: 'stop',
    usage: { inputTokens: 20, outputTokens: 50000, totalTokens: 50020 }, warnings: [],
  }) });
  await assert.rejects(generateJson({ model, system: '规则', prompt: '生成题组', purpose: 'practice',
    formatCorrections: 1, parse: JSON.parse }), ModelContextError);
  assert.equal(model.doGenerateCalls.length, 1, '修复输入超窗时不再调用模型');
});

test('摘要请求也保留输出空间，不因是压缩操作就绕过窗口保护', async () => {
  const model = generatingModel();
  await assert.rejects(summarizeContext({ model, system: '摘要规则', prompt: '原始讨论 '.repeat(15000),
    maxOutputTokens: 4096, abortSignal: new AbortController().signal, cacheKey: 'test' }), ModelContextError);
  assert.equal(model.doGenerateCalls.length, 0);
});

test('显式指定窗口时仍预留输出，压缩与最终发送使用同一套输入估算', () => {
  const facts = { role: 'user' as const, content: '本题有效条件' };
  const current = [{ role: 'user' as const, content: '继续' }];
  const input = { system: '规则', facts, protocol: current, historyCount: 0, tools: {} };
  const tokens = modelInputTokens({ system: input.system, messages: [facts, ...current], tools: input.tools });
  assert.throws(() => budgetContext({ ...input, limit: tokens + 16383 }), ModelContextError);
  const result = budgetContext({ ...input, limit: tokens + 16384 });
  assert.equal(result.estimatedInputTokens, modelInputTokens({ system: input.system, messages: result.messages, tools: input.tools }));
});


test('原生工具流同样允许合法的大输出预留，超窗时不发起第二次请求', async () => {
  const model = new MockLanguageModelV2({ doStream: async () => ({ stream: convertArrayToReadableStream([
    { type: 'tool-call', toolCallId: 'reply', toolName: 'respond', input: JSON.stringify({ disposition: 'wait_user', content: [{ type: 'paragraph', text: '先观察题目条件。' }] }) },
    { type: 'finish', finishReason: 'tool-calls', usage: { inputTokens: 20, outputTokens: 20, totalTokens: 40 } },
  ]) }) });
  const { nativeToolSet } = await import('../src/agent/tools');
  const input = { model, system: '规则', messages: [{ role: 'user' as const, content: '给我一个提示' }], tools: nativeToolSet(),
    purpose: 'agent', maxOutputTokens: 32768, contextWindowTokens: 64000 };
  assert.equal((await nextAgentStep(input)).kind, 'respond');
  assert.equal(model.doStreamCalls[0]!.maxOutputTokens, 32768);
  await assert.rejects(nextAgentStep({ ...input, contextWindowTokens: 32768 }), ModelContextError);
  assert.equal(model.doStreamCalls.length, 1);
});
