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
  assert.equal(solutionRequestedFromStudent('这道题怎么解', { solutionRequest: { quote: '这道题怎么解' } }), false);
  assert.equal(solutionRequestedFromStudent('这道题怎么解', { solutionRequest: { quote: '怎么解' } }), false);
  assert.equal(solutionRequestedFromStudent('我还是没懂', { solutionRequest: { quote: '懂' } }), false);
  assert.equal(solutionRequestedFromStudent('还是没懂', { solutionRequest: { quote: '不懂' } }), false);
  assert.equal(solutionRequestedFromStudent('还是没懂', undefined), false);
  assert.equal(solutionRequestedFromStudent('还是没懂', { solutionRequest: { quote: 1 } }), false);
  assert.equal(solutionRequestedFromStudent('内容已核对，请继续解答我原来的问题', { solutionRequest: { quote: '继续解答' } }), false);
  for (const text of ['内容已核对，请继续解答我原来的问题', ' 范围已核对，请生成图文讲解 ']) assert.equal(isScopeConfirmation(text), true);
  assert.equal(isScopeConfirmation('内容已核对，另外请直接给答案'), false);
});


test('条件更正需本轮明确改题原话，提指数/正负号或说没懂不能中断教学', async () => {
  const { conditionCorrectionFromStudent } = await import('../src/agent/teaching-entry');
  for (const text of ['平方后中间那一项从哪里来，提示里的指数我没理解', '题目没改，我只是想弄明白正负号', '这步算错了，我想知道为什么']) {
    assert.equal(conditionCorrectionFromStudent(text, { conditionCorrection: true, correctionQuote: text }), false);
  }
  const text = '我把题目指数写错了，应该是2x';
  assert.equal(conditionCorrectionFromStudent(text, { conditionCorrection: true, correctionQuote: text }), true);
  assert.equal(conditionCorrectionFromStudent(text, { conditionCorrection: true }), false);
  assert.equal(conditionCorrectionFromStudent('我想学指数', { conditionCorrection: true, correctionQuote: text }), false);
});

test('图解能力判断与学生同意分离，超范围目标撤下且正文须先解释限制', async () => {
  const { validateDiagramPlan, validateDiagramReply } = await import('../src/agent/teaching-entry');
  const { DiagramSupport } = await import('../src/agent/graphic-support');
  const requested = { ...first, goals: [{ ...explicit, consent: { kind: 'explicit' as const } }] };
  assert.equal(validateDiagramPlan(requested, { goals: [] })?.ok, false);
  const unsupported = { status: 'unsupported' as const, reason: '目前不能可靠绘制这个有理函数的曲线' };
  const blocked = { ...requested, diagramSupport: unsupported };
  assert.deepEqual(selectTeachingGoals(blocked, [], '请用图解释'), []);
  assert.equal(lessonGenerationAllowed(blocked), false);
  assert.equal(validateDiagramReply(blocked, '已经开始画图')?.ok, false);
  assert.equal(validateDiagramReply(blocked, `${unsupported.reason}，我们先用定义判断。`), null);
  const supported = { ...requested, diagramSupport: { status: 'supported' as const, kinds: ['square_area' as const], reason: '展示两块交叉面积' } };
  assert.equal(validateDiagramPlan(supported, { goals: [] }), null);
  assert.equal(lessonGenerationAllowed(supported), true);
  assert.equal(taskFrameFrom(JSON.parse(JSON.stringify(blocked))).diagramSupport?.status, 'unsupported');
  assert.equal(DiagramSupport.safeParse({ status: 'supported', kinds: ['rational_curve'], reason: '自造能力' }).success, false);
});

test('实际执行器在图示范围未知或不支持时拒绝排队，工具参数不能覆盖已保存的不支持结论', async (t) => {
  const { executeBatch } = await import('../src/agent/tool-executor');
  const { db } = await import('../src/lib/db');
  const { replaceMethod } = await import('./helpers/mock');
  const { initialCounters } = await import('../src/agent/limits');
  let frame: TaskFrame = { ...first, goals: [{ ...explicit, consent: { kind: 'explicit' } }] };
  replaceMethod(t, db.agentRun, 'findUniqueOrThrow', async () => ({ taskFrame: frame }));
  replaceMethod(t, db.toolExecution, 'findUnique', async () => null);
  replaceMethod(t, db.toolExecution, 'updateMany', async () => ({ count: 1 }));
  replaceMethod(t, db.generationJob, 'create', async () => { assert.fail('Unsupported diagram created a job'); });
  const policy: TurnPolicy = { subjectId: 's', subjectRevisionId: 'r', subjectConfirmed: true, stage: 'guiding', allowedTools: ['createLesson'], allowSolution: false, answerPermission: false, focus: {} };
  for (const assessment of [undefined, { status: 'unsupported' as const, reason: '无法绘制所需有理函数' }]) {
    frame = { ...frame, diagramSupport: assessment };
    const result = await executeBatch({ userId: 'u', conversationId: 'c', runId: 'run', leaseOwner: 'owner', policy, counters: initialCounters() }, {
      decisionId: 'd', items: [{ toolCallId: 'call', toolName: 'createLesson', input: { target: '有理函数曲线', ...(assessment ? { diagramSupport: { status: 'supported', kinds: ['geometry'], reason: '试图覆盖' } } : {}) } }],
    });
    assert.equal(result.kind, 'results');
    if (result.kind === 'results') assert.equal((result.results[0]!.value as any).code, 'UNSUPPORTED_DIAGRAM');
  }
});

test('有逐字引文仍须明确索要解析；验证理解、一般求助、拒绝与撤回不能授权答案', () => {
  for (const text of ['用没讲过的新题确认我是否理解', '我想系统学习比较端点的方法', '这道题怎么解', '不要直接给我答案', '我不想看完整解析', '先给我完整答案，还是不要答案了']) {
    assert.equal(solutionRequestedFromStudent(text, { solutionRequest: { quote: text } }), false, text);
  }
  for (const text of ['请给我完整解析', '直接把最终答案告诉我', '答案到底是多少？', '先不用图，请给我完整解答', '不需要先提示，直接给答案']) {
    assert.equal(solutionRequestedFromStudent(text, { solutionRequest: { quote: text } }), true, text);
  }
  assert.equal(solutionRequestedFromStudent('我不想看完整解析', { solutionRequest: { quote: '完整解析' } }), false);
});
