import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryOperation, memoryScopeKey, memoryVisible, memoryStatus, evidencePack, fitEvidence, EVIDENCE_TOKENS } from '../src/agent/teaching-memory';
import { estimateTokens } from '../src/lib/token-budget';
import { db } from '../src/lib/db';
import { replaceMethod } from './helpers/mock';
import { priorLearning } from '../src/agent/learning-recall';
import { MessageReadOptions, boundedRead, normalizeHistoryQuery } from '../src/agent/history-reader';
import { initialReadback, observeReadback, observePriorLearning, validateReadback } from '../src/agent/readback';
import type { TurnPolicy } from '../src/agent/policy';
import type { TaskFrame } from '../src/agent/types';

const policy: TurnPolicy = { subjectId: 's', subjectRevisionId: 'r', stage: 'guiding', subjectConfirmed: true,
  allowedTools: [], allowSolution: false, answerPermission: false, focus: {} };

test('跨对话续学查询绑定本人和旧版本，仅投影有来源的通用卡点而不继承条件或答案', async (t) => {
  replaceMethod(t, db.learningRoute, 'findMany', async (args: any) => {
    assert.equal(args.where.subjectRevision.conversation.userId, 'me');
    assert.equal(args.where.subjectRevisionId.not, 'now');
    assert.equal(args.take, 5);
    return [{ id: 'old-route', subjectRevisionId: 'old', goal: '比较端点', updatedAt: new Date(), nodes: [{ objective: '比较距离', status: 'checked' }] }];
  });
  replaceMethod(t, db.teachingMemory, 'findMany', async (args: any) => {
    assert.deepEqual(args.where.subjectRevisionId.in, ['old']);
    assert.equal(args.where.containsSolution, false);
    assert.ok(!args.where.kind.in.includes('constraint'));
    assert.deepEqual(args.where.status.in, ['active', 'candidate']);
    return [{ id: 'm', subjectRevisionId: 'old', kind: 'difficulty', text: '曾混淆横坐标与函数值', status: 'candidate', evidence: { messageId: 'source' } }];
  });
  const result = await priorLearning('me', 'now');
  assert.equal(result[0]!.nodes[0]!.historicalStatus, 'checked');
  assert.deepEqual(result[0]!.notes[0]!.evidence, { messageId: 'source' });
  assert.ok(!('confirmedAt' in result[0]!));
});
test('记忆范围稳定且区分材料版本；对象要求可进入段落，原题卡点不进入练习', () => {
  assert.equal(memoryScopeKey({ sectionId: 's', artifactId: 'a' }), memoryScopeKey({ artifactId: 'a', sectionId: 's' }));
  assert.notEqual(memoryScopeKey({ artifactId: 'a', artifactVersion: 1 }), memoryScopeKey({ artifactId: 'a', artifactVersion: 2 }));
  const note = { scope: {}, kind: 'request', containsSolution: false, status: 'active' };
  assert.ok(memoryVisible(note, { ...policy, focus: { artifactId: 'a', sectionId: 's' } }));
  assert.ok(memoryVisible(note, { ...policy, focus: { attemptId: 'p', exerciseId: 'e' } }));
  assert.equal(memoryVisible({ ...note, kind: 'difficulty' }, { ...policy, focus: { attemptId: 'p', exerciseId: 'e' } }), false);
  assert.equal(memoryVisible({ ...note, status: 'resolved' }, policy), false);
  assert.equal(memoryVisible({ ...note, containsSolution: true }, policy), false);
  assert.equal(memoryVisible({ ...note, scope: { artifactId: 'a', artifactVersion: 1 } }, { ...policy, focus: { artifactId: 'a', artifactVersion: 2 } }), false);
});
test('错误尝试与模型推测不是核验事实；更正需要条目ID、版本和学生原话', () => {
  assert.equal(memoryStatus('attempt', 'student', 'add'), 'candidate');
  assert.equal(memoryStatus('method', 'assistant', 'add'), 'candidate');
  assert.equal(memoryStatus('constraint', 'student', 'supersede'), 'conflicted');
  assert.equal(memoryStatus('request', 'student', 'add'), 'active');
  assert.throws(() => MemoryOperation.parse({ action: 'add', kind: 'request', text: '越权更正', targetId: 'm', expectedVersion: 1, source: 'student', quote: '改一下' }));
  assert.throws(() => MemoryOperation.parse({ action: 'resolve', kind: 'difficulty', source: 'student', quote: '懂了' }));
  assert.throws(() => MemoryOperation.parse({ action: 'resolve', kind: 'difficulty', targetId: 'm', expectedVersion: 1, source: 'assistant', quote: '学生懂了' }));
});
test('中文数学字面定位不执行正则，读取模式互斥', () => {
  assert.equal(normalizeHistoryQuery('$x^2 − 4x$'), normalizeHistoryQuery('x²-4x'));
  assert.equal(normalizeHistoryQuery('\\left( x \\right)'), '(x)');
  assert.ok(MessageReadOptions.safeParse({ query: '只用图像' }).success);
  for (const input of [{ query: 'a', messageIds: ['m'] }, { aroundMessageId: 'm', beforeMessageId: 'n' }, { offset: 10 }, { query: 'a'.repeat(121) }]) assert.equal(MessageReadOptions.safeParse(input).success, false);
});
test('原文读取有独立预算及续读位置，不把片段标成已完整读取', () => {
  const messages = [{ id: 'm', role: 'user', createdAt: new Date(), content: { blocks: [{ type: 'text', text: '数轴与距离📖'.repeat(1000) }] } }] as any;
  const result = boundedRead(messages, 0, 100);
  assert.equal(result.truncated, true); assert.equal(result.messages[0]!.complete, false);
  assert.equal(result.nextRead!.offset, result.messages[0]!.text.length);
  assert.ok(!/[\uD800-\uDBFF]$/.test(result.messages[0]!.text));
});
test('历史搜索索引不满足回读；完整原文或明确澄清才解除门槛', () => {
  assert.equal(initialReadback('我之前没有学过绝对值', 'new'), undefined);
  const frame: TaskFrame = { kind: 'chat', goals: [], readback: pendingReadback('trigger') };
  observeReadback(frame, [{ toolName: 'readLearningContext', value: { ok: true, mode: 'search', hits: [{ id: 'm' }] } }]);
  assert.equal(frame.readback!.status, 'pending');
  assert.equal(validateReadback(frame, { disposition: 'finish', text: '我猜是配方' })!.ok, false);
  observeReadback(frame, [{ toolName: 'readLearningContext', value: { ok: true, messages: [{ id: 'trigger', text: '自己', complete: true }, { id: 'wrong', text: '其他', complete: true }] } }]);
  assert.equal(frame.readback!.status, 'pending');
  observeReadback(frame, [{ toolName: 'readLearningContext', value: { ok: true, messages: [{ id: 'm', text: '原文', complete: true }] } }]);
  assert.equal(frame.readback!.status, 'read');
  const absent: TaskFrame = { kind: 'chat', goals: [], readback: pendingReadback('t') };
  assert.equal(validateReadback(absent, { disposition: 'wait_user', text: '你指图像法还是配方法？', clarification: { reason: 'history_ambiguous', question: '你指图像法还是配方法？' } }), null);
  assert.equal(absent.readback!.status, 'clarified');
});
test('续读必须连续，题干更正不能被普通历史读取解除', () => {
  const frame: TaskFrame = { kind: 'chat', goals: [], readback: pendingReadback('t') };
  const send = (offset: number, text: string, complete: boolean) => observeReadback(frame, [{ toolName: 'readLearningContext', value: { ok: true, messages: [{ id: 'm', offset, text, complete }] } }]);
  send(3, '尾部', true); assert.equal(frame.readback!.status, 'pending');
  send(0, 'abc', false); assert.equal(frame.readback!.status, 'pending');
  send(3, '尾部', true); assert.equal(frame.readback!.status, 'read');
  frame.conditionCorrection = true;
  assert.equal(validateReadback(frame, { disposition: 'finish', text: '接着算' })!.ok, false);
  assert.equal(validateReadback(frame, { disposition: 'wait_user', text: '请先修改核对题干。', clarification: { reason: 'subject_correction', question: '请先修改核对题干。' } }), null);
});

test('教学记录超出装配预算时先淘汰最早的候选，再淘汰最早的有效条目；冲突始终保留', () => {
  const note = (id: string, status: string) => ({ id, status });
  const items = [note('c0', 'conflicted'), note('a1', 'active'), note('k2', 'candidate'), note('a3', 'active'), note('k4', 'candidate')];
  assert.deepEqual(fitEvidence(items, (list) => list.length > 3), { items: [items[0], items[1], items[3]], dropped: 2 });
  assert.deepEqual(fitEvidence(items, () => false), { items, dropped: 0 });
  assert.equal(fitEvidence([note('c', 'conflicted'), note('c2', 'conflicted')], (list) => list.length > 1), null);
});

test('evidencePack 装不下的更早条目被淘汰并注明数量，有效条目尽量保留，不再整包抛错', async (t) => {
  replaceMethod(t, db.subjectRevision, 'findFirst', async () => ({ id: 'r', subjectId: 's', version: 1 }));
  const notes = Array.from({ length: 60 }, (_, i) => ({ id: `n${i}`, version: 1, kind: i % 3 ? 'difficulty' : 'request', text: '学生尝试的步骤与想法。'.repeat(30),
    status: i % 3 ? 'candidate' : 'active', sourceKind: 'student_statement', evidence: [], scope: {}, containsSolution: false, verificationRef: null, createdAt: new Date(i * 1000) }));
  replaceMethod(t, db.teachingMemory, 'findMany', async () => notes);
  const pack = await evidencePack({ userId: 'u', conversationId: 'c', policy });
  assert.ok(pack);
  assert.ok(pack!.items.length < 60 && pack!.truncated?.dropped === 60 - pack!.items.length);
  assert.ok(estimateTokens(pack) <= EVIDENCE_TOKENS);
  assert.ok(notes.filter((n) => n.status === 'active').every((n) => pack!.items.some((item) => item.id === n.id)), '有效条目全部保留');
  const candidates = notes.filter((n) => n.status === 'candidate');
  assert.ok(pack!.items.some((item) => item.id === candidates.at(-1)!.id), '最新的候选保留');
  assert.ok(!pack!.items.some((item) => item.id === candidates[0]!.id), '最早的候选先淘汰');
});


test('证据包在查询里先按本人对象/焦点筛选，冲突独立保留不受普通记录数量影响', async (t) => {
  const queries: any[] = [];
  replaceMethod(t, db.subjectRevision, 'findFirst', async () => ({ id: 'r', subjectId: 's', version: 1 }));
  replaceMethod(t, db.teachingMemory, 'findMany', async ({ where, take }: any) => {
    queries.push({ where, take });
    assert.equal(where.subjectRevisionId, 'r'); assert.equal(where.containsSolution, false);
    assert.ok(where.OR.some((condition: any) => condition.scopeKey === memoryScopeKey({ artifactId: 'current' })));
    return where.status === 'conflicted' ? [{ id: 'old-conflict', status: 'conflicted', kind: 'constraint', text: '尚需核对', scope: { artifactId: 'current' }, createdAt: new Date(0), containsSolution: false, version: 1 }] : [];
  });
  const pack = await evidencePack({ userId: 'u', conversationId: 'c', policy: { ...policy, focus: { artifactId: 'current' } } });
  assert.equal(pack?.items[0]?.id, 'old-conflict');
  assert.equal(queries[0].take, undefined, '待确认冲突不被最新1000条截取');
  assert.equal(queries[1].take, 1000);
});

test('新话题自动召回按当前目标保守筛选，不把旧题要求当长期偏好；明确接续可带历史候选', async (t) => {
  let noteQueries = 0;
  replaceMethod(t, db.learningRoute, 'findMany', async (args: any) => {
    assert.equal(args.where.subjectRevision.conversation.userId, 'me');
    assert.equal(args.take, 20);
    return [{ id: 'equation', subjectRevisionId: 'old', goal: '理解等式两边同时减法的依据', updatedAt: new Date(), nodes: [{ objective: '用等式性质解释同减', status: 'learning' }] }];
  });
  replaceMethod(t, db.teachingMemory, 'findMany', async (args: any) => {
    noteQueries++; assert.equal(args.where.kind.in.includes('request'), false); return [];
  });
  assert.deepEqual(await priorLearning('me', 'now', undefined, '概率里互斥与独立有什么区别'), []);
  assert.equal(noteQueries, 0);
  assert.equal((await priorLearning('me', 'now', undefined, '等式两边同时减法，为什么等式成立'))[0]?.sourceRouteId, 'equation');
  assert.equal((await priorLearning('me', 'now', undefined, '接着上次没学完的内容继续'))[0]?.relevance, 'candidate_only');
});

test('只报告看过讲解不触发历史回读往返，真正的历史指代仍须核对来源', () => {
  for (const text of ['刚才看过讲解了，想换一道没讲过的新题来验证', '之前已经看完这份讲义了，先不做正式练习', '上次读过解析，想独立试一试']) {
    assert.equal(initialReadback(text, 'new'), undefined, text);
  }
  for (const text of ['刚才看过讲解了，但之前第二种方法是什么', '刚才讲解里的条件是不是x大于0', '根据之前的方法做一道新题']) assert.equal(initialReadback(text, 'new'), undefined);
});

test('一般跨对话接续使用已经读取的匹配路线，不重搜空会话；具体原话/条件仍待回读', () => {
  const records = [{sourceRouteId:'old-route',goal:'比较二次函数闭区间端点到对称轴的距离',nodes:[{objective:'根据距离判断最大值端点'}]}];
  const text='继续学闭区间最值，接着上次比较端点到对称轴距离的方法，给我一道新题。';
  const make = (input:string):TaskFrame => ({kind:'chat',goals:[],guidanceFirst:true,readback:pendingReadback('u')});
  const frame=make(text); observePriorLearning(frame,text,records);
  assert.equal(frame.readback?.status,'read'); assert.deepEqual(frame.readback?.sourceRouteIds,['old-route']);
  assert.equal(validateReadback(frame,{disposition:'wait_user',text:'用比较距离的方法试一道新题。'}),null);
  for(const input of ['上次第二种方法是什么？','接着上次的方法，原题的条件是不是x大于0？','按照之前的原话解释对称轴方法','根据上次的概率方法继续']) {
    const f=make(input); observePriorLearning(f,input,records); assert.notEqual(f.readback?.status,'read',input);
  }
  const absent=make(text);observePriorLearning(absent,text,[]);assert.equal(absent.readback?.status,'pending');
  const later=make(text);later.guidanceFirst=false;observePriorLearning(later,text,records);assert.equal(later.readback?.status,'pending');
});

test('明确继续一个知识目标时相关路线优先，不把最近但无关的目标混进来', async(t)=>{
  replaceMethod(t,db.learningRoute,'findMany',async()=>[
    {id:'probability',subjectRevisionId:'p',goal:'区分概率中的互斥与独立',updatedAt:new Date(),nodes:[]},
    {id:'quadratic',subjectRevisionId:'q',goal:'比较二次函数闭区间端点到对称轴距离',updatedAt:new Date(0),nodes:[]},
  ]);
  replaceMethod(t,db.teachingMemory,'findMany',async()=>[]);
  assert.deepEqual((await priorLearning('me','now',undefined,'接着上次二次函数闭区间端点到对称轴距离的方法继续')).map(r=>r.sourceRouteId),['quadratic']);
  assert.deepEqual(await priorLearning('me','now',undefined,'接着上次三角函数诱导公式的方法继续'),[]);
});


test('当前解释的方位词不跨句触发历史回查，真实方法来源仍保留回读', () => {
  for (const text of [
    '我说的“它”是自变量x。分母里的x换成负x后，分式的值变号，再和前面的减号一起处理；我说的“两边一样”是整体与相反数相等。',
    '先看前面的式子，然后我说一下理由。',
    '先处理前面的减号。之前第二种方法是什么？',
  ]) {
    const actual = initialReadback(text, 'u');
    assert.equal(actual, undefined);
  }
  assert.equal(initialReadback('前面第二种方法是什么', 'u'), undefined);
  assert.equal(initialReadback('根据之前的方法继续', 'u'), undefined);
});

function pendingReadback(id: string): NonNullable<TaskFrame['readback']> {
  return {reason:'history_reference',status:'pending',triggerMessageId:id,sourceMessageIds:[],candidateMessageIds:[],ranges:{}};
}

test('提到刚才的新题不触发强制回读或禁止交付新题', () => {
  for (const text of ['刚才说的新题还没有看到，题目是什么？', '刚才的题还没给出来', '继续之前的方法']) {
    assert.equal(initialReadback(text, 'current'), undefined);
  }
});
