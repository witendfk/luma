import assert from 'node:assert/strict';
import test from 'node:test';
import { MockLanguageModelV2, convertArrayToReadableStream } from 'ai/test';
import { assembleSystem } from '../src/agent/context';
import { loadPrompt, loadTeachingReviewPrompt, loadTeachingTaskPrompt, loadTutoringPolicy } from '../src/agent/prompts';
import { MATH_PROFILE } from '../src/agent/content-profile';
import { nextAgentStep } from '../src/lib/model';
import { nativeToolSet } from '../src/agent/tools';
import type { TurnPolicy } from '../src/agent/policy';

test('实际模型SDK请求收到教学Skill正文和本轮权限，不依赖模型访问文件或GitHub', async () => {
  const policy: TurnPolicy = { subjectId: 's', subjectRevisionId: 'r', stage: 'guiding', subjectConfirmed: true,
    allowedTools: [], allowSolution: false, answerPermission: false, focus: {}, teachingMode: 'question' };
  const system = await assembleSystem(policy, { kind: 'chat', planned: true, goals: [] });
  const model = new MockLanguageModelV2({ doStream: async () => ({ stream: convertArrayToReadableStream([
    { type: 'tool-call', toolCallId: 'reply', toolName: 'respond', input: JSON.stringify({ disposition: 'wait_user', content: [{ type: 'paragraph', text: '先看平方项。' }] }) },
    { type: 'finish', finishReason: 'tool-calls', usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 } },
  ]) }) });
  const result = await nextAgentStep({ model, system, tools: nativeToolSet(), messages: [{ role: 'user', content: '给我一个提示' }], purpose: 'test' });
  assert.equal(result.kind, 'respond');
  const sent = model.doStreamCalls[0]!.prompt.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
  assert.ok(sent.includes(await loadTutoringPolicy('dialogue')));
  assert.match(sent, /"allowSolution":false/);
  assert.match(sent, /不采用固定问答次数/);
  assert.match(sent, /确认前不判对错/);
  assert.match(sent, /图解请求持续有效到生成发布/);
  assert.match(sent, /不要求先完成上轮作答/);
  assert.match(sent, /learning/);
  assert.doesNotMatch(sent, /m=2|f\(1\)=5|正数的和固定而求乘积最值|建议先自己推一遍|github\.com|\/tmp\//);
  assert.doesNotMatch(sent, /专用存储尚未接通/);
});

test('后台任务包含相同教学方法，但任务范围和JSON协议仍由具体任务约束', async () => {
  for (const name of ['lesson', 'lesson-revision', 'practice'] as const) {
    const prompt = await loadTeachingTaskPrompt(name);
    const task = name === 'practice' ? 'practice' : 'lesson';
    assert.ok(prompt.includes(await loadTutoringPolicy(task)));
    assert.match(prompt, /公式、文字和图示表达相同/);
    assert.match(prompt, /JSON/);
    assert.match(prompt, name === 'practice' ? /不重新摸底、不创建路线、不等待回答/ : /不与学生现场对话，不等待回答/);
  }
});

test('讲义生成、局部修订与复核读取同一份图示契约，练习不携带完整绘图协议', async () => {
  const contract = await loadPrompt('graphics');
  for (const prompt of [await loadTeachingTaskPrompt('lesson'), await loadTeachingTaskPrompt('lesson-revision'), await loadTeachingReviewPrompt(MATH_PROFILE)]) {
    assert.ok(prompt.includes(contract));
    assert.match(prompt, /operations数必须等于节点数减一/);
    assert.match(prompt, /手机可读/);
  }
  assert.equal((await loadTeachingTaskPrompt('practice')).includes(contract), false);
  assert.equal((await loadTeachingReviewPrompt(MATH_PROFILE, 'practice')).includes(contract), false);
});


test('运行提示不携带旧题脚本或固定劝学话术，教学与协议分工清楚',async()=>{
  const policy:TurnPolicy={subjectId:'s',subjectRevisionId:'r',stage:'guiding',subjectConfirmed:true,allowedTools:[],allowSolution:true,answerPermission:true,focus:{}};
  const system=await assembleSystem(policy,{kind:'chat',planned:true,goals:[]});
  assert.match(system,/直接按请求讲解/);
  assert.match(system,/确认前不判对错/);
  assert.doesNotMatch(system,/m=2|f\(1\)=5|建议先自己推一遍|正数的和固定而求乘积最值|每一步以工具调用结束，不输出普通文本|reasoningSummary、disposition/);
  const skill=await loadTutoringPolicy('dialogue');
  assert.match(skill,/不以单个词语触发固定练习/);
  const lesson=await loadTeachingTaskPrompt('lesson');
  assert.doesNotMatch(lesson,/区间内的走势→候选位置|谁是输入→箭头对应/);
});
