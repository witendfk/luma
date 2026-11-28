import assert from 'node:assert/strict';
import test from 'node:test';
import { selectTeachingGoals, FIRST_GUIDANCE, readLessonOffer, lessonGenerationAllowed, isScopeConfirmation, solutionRequestedFromStudent, verbatimQuote } from '../src/agent/teaching-entry';
import { taskFrameFrom, type TaskFrame, type TaskFrameGoal } from '../src/agent/types';
import { assembleSystem } from '../src/agent/context';
import type { TurnPolicy } from '../src/agent/policy';

const first: TaskFrame = { kind: 'chat', guidanceFirst: true, goals: [] };
const automatic: TaskFrameGoal = { type: 'lesson', source: 'teaching_decision', reason: '有概念困惑' };
const explicit: TaskFrameGoal = { type: 'lesson', source: 'student_request', requestKind: 'explicit', studentQuote: '请用图解释', target: '交叉项来源' };
const offer = { messageId: 'offer-1', target: '平方的交叉项', question: '要不要用图看一下？' };
const accept: TaskFrameGoal = { type: 'lesson', source: 'student_request', requestKind: 'accept_offer', studentQuote: '好，用图看看', offerMessageId: 'offer-1' };

test('任何轮次的自主图文目标均不执行，旧目标和缺省来源不冒充同意', () => {
  for (const frame of [first, { ...first, guidanceFirst: false }, { ...first, goals: [automatic] }]) {
    assert.deepEqual(selectTeachingGoals(frame, [automatic, { type: 'lesson' }], '我又漏项了'), []);
    assert.equal(lessonGenerationAllowed(frame), false);
  }
});

test('直接图文请求保留逐字来源；伪造引用、缺失请求类型和核对按钮被拒绝', () => {
  const goals = selectTeachingGoals(first, [explicit], '请用图解释');
  assert.equal(goals[0]?.consent?.kind, 'explicit');
  assert.equal(lessonGenerationAllowed({ ...first, goals }), true);
  assert.deepEqual(selectTeachingGoals(first, [explicit], '我还是没懂'), []);
  assert.deepEqual(selectTeachingGoals(first, [{ ...explicit, requestKind: undefined }], '请用图解释'), []);
  const text = '内容已核对，请继续解答我原来的问题';
  assert.deepEqual(selectTeachingGoals(first, [{ ...explicit, studentQuote: text }], text), []);
  const action: TaskFrame = { ...first, action: 'generate_lesson', goals: [{ type: 'lesson', consent: { kind: 'action' } }] };
  assert.equal(selectTeachingGoals(action, [automatic]).length, 1);
});

test('同意必须关联当前真实建议；拒绝或普通作答不生成，不使用过期建议', () => {
  const frame = { ...first, lessonOffer: offer };
  const goals = selectTeachingGoals(frame, [accept], '好，用图看看');
  assert.equal(goals[0]?.target, offer.target);
  assert.deepEqual(goals[0]?.consent, { kind: 'accept_offer', quote: '好，用图看看', offerMessageId: 'offer-1' });
  for (const text of ['不用图，继续提示我', '中间是-2', '还是没懂']) assert.deepEqual(selectTeachingGoals(frame, [accept], text), []);
  assert.deepEqual(selectTeachingGoals(first, [accept], '好，用图看看'), []);
  assert.deepEqual(selectTeachingGoals(frame, [{ ...accept, offerMessageId: 'old-offer' }], '好，用图看看'), []);
});

test('建议只从同焦点的完成回复恢复，拒绝后普通回复不再带出旧建议', () => {
  const content = { lessonOffer: { target: offer.target, question: offer.question }, focus: { attemptId: 'a', exerciseId: 'q' } };
  assert.deepEqual(readLessonOffer('offer-1', content, content.focus), offer);
  assert.equal(readLessonOffer('offer-1', content, { attemptId: 'a', exerciseId: 'other' }), undefined);
  assert.equal(readLessonOffer('next-reply', { blocks: [], focus: content.focus }, content.focus), undefined);
});

test('持久化恢复保留引导、建议及已核验同意，不因重试新增请求', () => {
  const frame = { ...first, lessonOffer: offer, goals: selectTeachingGoals({ ...first, lessonOffer: offer }, [accept], '好，用图看看') };
  const restored = taskFrameFrom(JSON.parse(JSON.stringify(frame)));
  assert.equal(restored.guidanceFirst, true);
  assert.deepEqual(restored.lessonOffer, offer);
  assert.deepEqual(selectTeachingGoals(restored, []), frame.goals);
});

test('首次教学提示和每轮规划提示均保留学生否决权', async () => {
  const policy: TurnPolicy = { subjectId: 's', subjectRevisionId: 'r', stage: 'guiding', subjectConfirmed: true,
    allowedTools: [], allowSolution: false, answerPermission: false, focus: {}, teachingMode: 'question' };
  const system = await assembleSystem(policy, { ...first, planned: false });
  assert.ok(system.includes(FIRST_GUIDANCE));
  assert.match(system, /等待学生同意/);
  assert.match(system, /普通作答、继续、没懂或题目核对不是请求/);
  assert.ok(!(await assembleSystem(policy, { ...first, guidanceFirst: false })).includes(FIRST_GUIDANCE));
});

test('同意引文逐字出自学生原话且至少 4 个字，或就是整条消息：一两字的片段不能冒充同意', () => {
  assert.equal(verbatimQuote('不用了谢谢，我自己试试', '谢'), false);
  assert.equal(verbatimQuote('不用了谢谢，我自己试试', '谢谢'), false);
  assert.equal(verbatimQuote('好的，用图看看', '好'), false);
  assert.equal(verbatimQuote('好的，用图看看', '好的'), false);
  assert.equal(verbatimQuote('好的，请用图看', '用图看'), false);
  assert.equal(verbatimQuote('好', '好'), true);
  assert.equal(verbatimQuote('图解', '图解'), true);
  assert.equal(verbatimQuote(' 请用图解释 ', '请用图解释'), true);
  assert.equal(verbatimQuote('请用图解释这道题', '图解'), false);
  assert.equal(verbatimQuote('请用图解释这道题', '请用图解释'), true, '中文没有标点时，前半句请求同样有效');
  assert.equal(verbatimQuote('请用图解释', undefined), false);
  const frame = { ...first, lessonOffer: offer };
  assert.deepEqual(selectTeachingGoals(frame, [{ ...accept, studentQuote: '谢' }], '不用了谢谢，我自己试试'), []);
  assert.equal(selectTeachingGoals(frame, [{ ...accept, studentQuote: '好' }], '好')[0]?.consent?.kind, 'accept_offer');
  assert.deepEqual(selectTeachingGoals(first, [{ ...explicit, studentQuote: '解释' }], '请用图解释'), []);
});

test('解析权限只来自学生本轮原话里的逐字引文：模型自述、题干文字和按钮文案都不授权', () => {
  assert.equal(solutionRequestedFromStudent('直接告诉我答案吧', { solutionRequest: { quote: '直接告诉我答案吧' } }), true);
  assert.equal(solutionRequestedFromStudent('这道题怎么解', { solutionRequest: { quote: '这道题怎么解' } }), true);
  assert.equal(solutionRequestedFromStudent('这道题怎么解', { solutionRequest: { quote: '怎么解' } }), false);
  assert.equal(solutionRequestedFromStudent('我还是没懂', { solutionRequest: { quote: '懂' } }), false);
  assert.equal(solutionRequestedFromStudent('还是没懂', { solutionRequest: { quote: '不懂' } }), false);
  assert.equal(solutionRequestedFromStudent('还是没懂', undefined), false);
  assert.equal(solutionRequestedFromStudent('还是没懂', { solutionRequest: { quote: 1 } }), false);
  assert.equal(solutionRequestedFromStudent('内容已核对，请继续解答我原来的问题', { solutionRequest: { quote: '继续解答' } }), false);
  for (const text of ['内容已核对，请继续解答我原来的问题', ' 范围已核对，请生成图文讲解 ']) assert.equal(isScopeConfirmation(text), true);
  assert.equal(isScopeConfirmation('内容已核对，另外请直接给答案'), false);
});
