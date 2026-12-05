import assert from 'node:assert/strict';
import test from 'node:test';
import { MockLanguageModelV2 } from 'ai/test';
import { generateReviewedPractice } from '../src/jobs/practice.task';

Object.assign(process.env, { DATABASE_URL: 'postgresql://unused:unused@localhost/unused', LUMA_MODEL_REASONING_EFFORT: 'medium' });
const practice = { exercises: [1, 2].map((n) => ({ order: n, stem: `解方程x+${n}=8`, topic: '等式', difficulty: 'basic', purpose: '等式同减', answer: `${8 - n}`, analysis: `两边同减${n}` })) };
function fixture(outputs: unknown[], signal = new AbortController().signal, stageHook?: (stage: string) => void, studentText?: string) {
  const stages: Array<{ stage: string; issues?: string[] }> = [];
  let index = 0;
  const model = new MockLanguageModelV2({ doGenerate: async () => {
    const value = outputs[index++];
    if (value instanceof Error) throw value;
    assert.notEqual(value, undefined, 'Unexpected extra paid request');
    return { content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }], finishReason: 'stop',
      usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 }, warnings: [] };
  } });
  const generate = () => generateReviewedPractice({ subjectText: '等式两边同减', count: 2, evidence: { source: 'fixed' },
    ...(studentText ? { studentRequest: { messageId: 'student', text: studentText } } : {}) }, {
    model, system: '生成题组', reviewSystem: '独立复核', signal,
    onStage: async (stage, detail) => { stages.push({ stage, issues: detail?.issues }); stageHook?.(stage); },
  });
  return { model, stages, generate };
}
test('不同题目难度的自然要求传到生成与复核，不被单一难度覆盖', async () => {
  const text = '我想再做两道练习，一道基础的，一道有点变化的。';
  const f = fixture([practice, { pass: true, issues: [] }], undefined, undefined, text);
  await f.generate();
  for (const call of f.model.doGenerateCalls) assert.ok(JSON.stringify(call.prompt).includes(text));
});
test('题组复核通过直接返回，材料请求继承medium，初次通过不产生修复调用', async () => {
  const f = fixture([practice, { pass: true, issues: [] }]);
  assert.equal((await f.generate()).exercises.length, 2); assert.equal(f.model.doGenerateCalls.length, 2);
  assert.equal(f.model.doGenerateCalls[0]!.providerOptions?.openai?.reasoningEffort, 'medium');
  assert.equal(f.stages.some((s) => s.stage === '修正题组'), false);
});
test('复核问题清单进入唯一一次质量修复，再独立复核通过才返回修订版', async () => {
  const corrected = { exercises: practice.exercises.map((e) => ({ ...e, analysis: `${e.analysis}，再回代验算` })) };
  const f = fixture([practice, { pass: false, issues: ['第1题解析缺少等式两边同减的依据'] }, corrected, { pass: true, issues: [] }]);
  assert.deepEqual(await f.generate(), corrected); assert.equal(f.model.doGenerateCalls.length, 4);
  const repair = JSON.stringify(f.model.doGenerateCalls[2]!.prompt);
  assert.match(repair, /第1题解析缺少/); assert.match(repair, /fixed/);
  assert.equal(f.stages.filter((s) => s.stage === '修正题组').length, 1);
});
test('再次复核失败或pass仍带问题均不放行，不发生第二次质量修复', async () => {
  for (const second of [{ pass: false, issues: ['答案仍错误'] }, { pass: true, issues: ['条件不足'] }]) {
    const f = fixture([practice, { pass: false, issues: ['条件不足'] }, practice, second]);
    await assert.rejects(f.generate(), /原卡重试/); assert.equal(f.model.doGenerateCalls.length, 4);
  }
});
test('格式修复与质量修复共用一次额度，结构/题数错误不默默发布', async () => {
  const f = fixture(['{"exercises":[]}', practice, { pass: false, issues: ['答案错误'] }]);
  await assert.rejects(f.generate(), /原卡重试/); assert.equal(f.model.doGenerateCalls.length, 3);
  assert.equal(f.stages.some((s) => s.stage === '修正题组'), false);
});
test('取消、网络异常与复核协议错误不被当质量问题自动重放', async () => {
  const controller = new AbortController();
  const cancelled = fixture([practice, { pass: false, issues: ['待改'] }], controller.signal, (stage) => { if (stage === '记录题组问题') controller.abort(); });
  await assert.rejects(cancelled.generate()); assert.equal(cancelled.model.doGenerateCalls.length, 2);
  for (const review of [new Error('disconnected'), { pass: 'false', issues: ['非法协议'] }]) {
    const f = fixture([practice, review]); await assert.rejects(f.generate()); assert.equal(f.model.doGenerateCalls.length, 2);
  }
});
