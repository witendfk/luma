import assert from 'node:assert/strict';
import test from 'node:test';
import { MockLanguageModelV2 } from 'ai/test';
import { generateReviewedPractice, type PracticeStructure } from '../src/jobs/practice.task';

Object.assign(process.env, { DATABASE_URL: 'postgresql://unused:unused@localhost/unused', LUMA_MODEL_REASONING_EFFORT: 'medium' });
const practice: PracticeStructure = { exercises: [1, 2].map((n) => ({ order: n, stem: `解方程x+${n}=8`, topic: '等式', difficulty: 'basic', purpose: '等式同减', answer: `${8 - n}`, analysis: `两边同减${n}` })) };
function fixture(outputs: unknown[], signal = new AbortController().signal, stageHook?: (stage: string) => void, studentText?: string, candidate?: typeof practice) {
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
    model, system: '生成题组', reviewSystem: '独立复核', signal, candidate,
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
test('取消、网络异常不触发格式或质量重放', async () => {
  const controller = new AbortController();
  const cancelled = fixture([practice, { pass: false, issues: ['待改'] }], controller.signal, (stage) => { if (stage === '记录题组问题') controller.abort(); });
  await assert.rejects(cancelled.generate()); assert.equal(cancelled.model.doGenerateCalls.length, 2);
  for (const review of [new Error('disconnected')]) {
    const f = fixture([practice, review]); await assert.rejects(f.generate()); assert.equal(f.model.doGenerateCalls.length, 2);
  }
});
test('复核输出自然语言仅修复判定格式，不重新出题或静默放行', async () => {
  const f = fixture([practice, 'pass：所有题目条件完整，答案解析一致。', { pass: true, issues: [] }]);
  assert.deepEqual(await f.generate(), practice);
  assert.equal(f.model.doGenerateCalls.length, 3);
  assert.equal(f.stages.filter(s => s.stage === '修正题组复核格式').length, 1);
  assert.equal(f.stages.some(s => s.stage === '修正题组'), false);
  assert.match(JSON.stringify(f.model.doGenerateCalls[2]!.prompt), /pass：所有题目/);
});
test('复核格式再次错误保持失败，格式修复后发现实质错误也不能冒充通过', async () => {
  for (const repaired of [{ pass: 'true', issues: [] }, { pass: false, issues: ['第1题条件不足'] }]) {
    const f = fixture([practice, '没有JSON的复核报告', repaired]);
    await assert.rejects(f.generate()); assert.equal(f.model.doGenerateCalls.length, 3);
  }
});
test('原卡重试复用已保存题组，只重新复核，通过后保留同一题目', async () => {
  const f = fixture([{ pass: true, issues: [] }], undefined, undefined, undefined, practice);
  assert.deepEqual(await f.generate(), practice);
  assert.equal(f.model.doGenerateCalls.length, 1);
  assert.equal(f.stages[0]?.stage, '复算复核');
});
