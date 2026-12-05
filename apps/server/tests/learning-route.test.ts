import assert from 'node:assert/strict';
import test from 'node:test';
import { combinedSupport, LearningUpdateError, validateCriteria, resolveReplyLearningFocus, checkTaskCriteria, resolveCheckEvidence, recordableVerdict } from '../src/services/learning-route';
import { assembleSystem } from '../src/agent/context';
import { contentProfileRules, MATH_PROFILE, requireMaterialProfile, UNCONFIGURED_PROFILE } from '../src/agent/content-profile';
import { nativeToolSet } from '../src/agent/tools';
import type { TurnPolicy } from '../src/agent/policy';
import { LearningUpdate, validateLearningIntent } from '../src/agent/learning-contracts';
import { turnPlanSchema } from '../src/agent/tools';
import { taskFrameFrom, type TaskFrame } from '../src/agent/types';
import { LearningRouteAction } from '@luma/shared';

const criteria = [{ id: 'reason', description: '能说明判断的理由', requiresIndependent: true }];
const response = [{ criterionId: 'reason', evidenceType: 'reasoning', met: true, quote: '变化量之比不变', feedback: '说明了比值不变' }];
test('历史原话漏消息ID可唯一恢复，显式外来ID和模糊匹配不能被偷偷改写', () => {
  const current = { id: 'now', text: '整体变号' };
  const previous = new Map([['first', '定义域是全体实数']]);
  const result = (quote: string, sourceMessageId?: string) => ({ quote, sourceMessageId });
  assert.equal(resolveCheckEvidence([result('全体实数')], current, previous)[0]?.sourceMessageId, 'first');
  assert.equal(resolveCheckEvidence([result('整体变号', 'now')], current, previous)[0]?.sourceMessageId, undefined);
  assert.equal(resolveCheckEvidence([result('全体实数', 'foreign')], current, previous)[0]?.sourceMessageId, 'foreign');
  assert.equal(resolveCheckEvidence([result('全体实数')], current, new Map([...previous, ['duplicate', '全体实数']]))[0]?.sourceMessageId, undefined);
  assert.equal(resolveCheckEvidence([result('没说过的话')], current, previous)[0]?.sourceMessageId, undefined);
});
test('有帮助的正确作答保存为独立证据不足，不误判完成，也不因帮助拒绝保存', () => {
  assert.equal(recordableVerdict('pass', criteria, 'independent'), 'pass');
  for (const support of ['hinted', 'explained', 'solution_seen']) {
    const verdict = recordableVerdict('pass', criteria, support);
    assert.equal(verdict, 'insufficient_evidence');
    assert.doesNotThrow(() => validateCriteria(criteria, response, response[0]!.quote, support, verdict));
  }
  assert.equal(recordableVerdict('uncertain', criteria, 'explained'), 'uncertain');
  assert.equal(recordableVerdict('pass', [{ ...criteria[0]!, requiresIndependent: false }], 'hinted'), 'pass');
});
test('同题分步作答可引用已绑定的历史消息，不能拼接跨题或伪造证据', () => {
  const criteria = [{ id: 'domain', description: '定义域对称', requiresIndependent: true }, { id: 'reason', description: '解释变号', requiresIndependent: true }];
  const results = [{ ...response[0]!, criterionId: 'domain', quote: '全体实数', sourceMessageId: 'previous' }, { ...response[0]!, quote: '整体变号' }];
  const history = new Map([['previous', '定义域是全体实数']]);
  assert.doesNotThrow(() => validateCriteria(criteria, results, '整体变号', 'independent', 'pass', history));
  assert.throws(() => validateCriteria(criteria, results, '整体变号', 'independent', 'pass'), /不属于这道题/);
  assert.throws(() => validateCriteria(criteria, [{ ...results[0]!, quote: '关于原点对称' }, results[1]!], '整体变号', 'independent', 'pass', history), /实际回答/);
  assert.throws(() => validateCriteria(criteria, results.map(r => ({ ...r, sourceMessageId: 'previous', quote: '全体实数' })), '我懂了', 'independent', 'pass', history), /当前作答中的新证据/);
});
test('首次建路线的回复节点key只映射本次声明节点，不接受外来key', () => {
  const update = LearningUpdate.parse({ action: 'create', goal: '理解变化率', goalQuote: '理解变化率', nodes: [{ key: 'ratio', objective: '解释变化率', criteria }] });
  const after = { currentNodeId: 'stored-node', nodes: [{ id: 'stored-node' }] };
  assert.equal(resolveReplyLearningFocus(null, after, update, 'ratio'), 'stored-node');
  assert.throws(() => resolveReplyLearningFocus(null, after, update, 'foreign'), LearningUpdateError);
});
test('换题与返回必须带来源和明确任务，不接受混合评价', () => {
  const base = { action: 'update', routeId: 'route', expectedVersion: 1 };
  const replacement = { action: 'replace', nodeId: 'node', previousCheckId: 'old', studentQuote: '换一道题', prompt: '解释新函数的奇偶性。', taskKind: 'explanation', criteria };
  assert.equal(LearningUpdate.safeParse({ ...base, check: replacement }).success, true);
  assert.equal(LearningUpdate.safeParse({ ...base, check: { ...replacement, previousCheckId: undefined } }).success, false);
  assert.equal(LearningUpdate.safeParse({ ...base, check: { action: 'resume', checkId: 'old', studentQuote: '继续上一题' } }).success, true);
  assert.equal(LearningUpdate.safeParse({ ...base, check: { action: 'resume', checkId: 'old', studentQuote: '继续上一题', evaluation: 'pass' } }).success, false);
  const action = { requestId: 'resume-request', routeId: 'route', expectedVersion: 1, action: 'resume_check' };
  assert.equal(LearningRouteAction.safeParse(action).success, false);
  assert.equal(LearningRouteAction.safeParse({ ...action, checkId: 'old' }).success, true);
});
test('本轮评价节点与自动切换后的下一节点分离，无需模型猜测下个焦点',()=>{
  const before={currentNodeId:'second',nodes:[{id:'first'},{id:'second',check:{id:'check'}}]};
  const after={...before,currentNodeId:'first'};
  const update = LearningUpdate.parse({action:'update',routeId:'route',expectedVersion:1,
    check:{action:'evaluate',checkId:'check',evaluation:'pass',criteriaResults:response}});
  assert.equal(resolveReplyLearningFocus(before,after,update),'second');
  assert.equal(resolveReplyLearningFocus(before,after,update,'second'),'second');
  assert.throws(()=>resolveReplyLearningFocus(before,after,update,'first'),LearningUpdateError);
  assert.throws(()=>resolveReplyLearningFocus(before,after,update,'foreign'),LearningUpdateError);
  assert.equal(resolveReplyLearningFocus(before,after),'second');
  assert.equal(resolveReplyLearningFocus(before,after,{action:'update',routeId:'route',expectedVersion:1,node:{id:'first',action:'learn'}}),'first');
});
test('评价可携带后续验证，不能脱离旧题评价或在暂停/结束时设置', () => {
  const followupCheck = { criteria, nodeId: 'next-node', prompt: '请在一个新情境中解释变化量之比。', taskKind: 'application' };
  const update = { action: 'update', routeId: 'route', expectedVersion: 2,
    check: { action: 'evaluate', checkId: 'check', evaluation: 'pass', criteriaResults: response }, followupCheck };
  assert.equal(LearningUpdate.safeParse(update).success, true);
  for (const status of ['paused', 'ended']) assert.equal(LearningUpdate.safeParse({ ...update, status }).success, false);
  assert.equal(LearningUpdate.safeParse({ ...update, check: undefined }).success, false);
  assert.equal(LearningUpdate.safeParse({ ...update, check: { action: 'issue', ...followupCheck } }).success, false);
  assert.equal(LearningUpdate.safeParse({ ...update, followupCheck: { ...followupCheck, prompt: '' } }).success, false);
});
test('连续学习决策必须显式规划，材料完成不能替代路线候选，恢复时保留意图', async () => {
  const plan = { contentProfileId: 'math', learningIntent: 'start', goals: [], solutionRequested: false, memories: [] };
  assert.equal(turnPlanSchema.parse(plan).learningIntent, 'start');
  const { learningIntent, ...missing } = plan;
  assert.equal(turnPlanSchema.safeParse(missing).success, false);
  const frame: TaskFrame = { kind: 'material', planned: true, contentProfile: MATH_PROFILE, learningIntent: 'start',
    goals: [{ type: 'lesson', completedArtifactId: 'actual-lesson' }] };
  const policy: TurnPolicy = { subjectId: 's', subjectRevisionId: 'r', subjectConfirmed: true, stage: 'guiding',
    allowedTools: [], allowSolution: false, answerPermission: false, focus: {} };
  assert.equal(validateLearningIntent(frame, policy)?.ok, false);
  assert.equal(taskFrameFrom(JSON.parse(JSON.stringify(frame))).learningIntent, 'start');
  const update = LearningUpdate.parse({ action: 'create', goal: '区分输入与输出', goalQuote: '从输入和输出的区别开始带着我学',
    nodes: [{ key: 'roles', objective: '能分清输入输出角色', criteria: [{ id: 'explain', description: '能根据对应关系说明输入和输出角色', requiresIndependent: true }] }] });
  assert.equal(validateLearningIntent(frame, policy, update), null);
  for (const changed of [{ ...policy, subjectConfirmed: false }, { ...policy, allowSolution: true }, { ...policy, focus: { sectionId: 's1' } }, { ...policy, focus: { attemptId: 'a' } }]) {
    assert.equal(validateLearningIntent(frame, changed), null);
  }
  for (const learningIntent of ['none', 'continue', undefined] as const) assert.equal(validateLearningIntent({ ...frame, learningIntent }, policy), null);
  assert.equal(validateLearningIntent({ ...frame, contentProfile: UNCONFIGURED_PROFILE }, policy), null);
  const system = await assembleSystem(policy, frame);
  assert.match(system, /"learningIntent":"start"/);
  assert.match(system, /learning.create/);
});
test('节点通过必须覆盖原有条件并引用实际回答，不能凭自述/遗漏/伪造证据', () => {
  assert.doesNotThrow(() => validateCriteria(criteria, response, '变化量之比不变', 'independent', 'pass'));
  assert.throws(() => validateCriteria(criteria, response, '我懂了', 'independent', 'pass'), LearningUpdateError);
  assert.throws(() => validateCriteria(criteria, [{ ...response[0]!, evidenceType: 'self_report', quote: '我懂了' }], '我懂了', 'independent', 'pass'), /自述/);
  assert.throws(() => validateCriteria(criteria, [], '变化量之比不变', 'independent', 'pass'), /逐项覆盖/);
  assert.throws(() => validateCriteria(criteria, [{ ...response[0]!, met: false }], '变化量之比不变', 'independent', 'pass'), /全部条件/);
  assert.doesNotThrow(() => validateCriteria(criteria, [{ ...response[0]!, met: false, quote: '' }], '不知道', 'independent', 'insufficient_evidence'));
});
test('提示/讲解/解析帮助只升不降，已看过答案不能伪装独立通过', () => {
  assert.equal(combinedSupport('solution_seen', 'none'), 'solution_seen');
  assert.equal(combinedSupport('hinted', 'explanation'), 'explained');
  assert.throws(() => validateCriteria(criteria, response, '变化量之比不变', 'hinted', 'pass'), /独立完成/);
  assert.throws(() => validateCriteria(criteria, response, '变化量之比不变', 'solution_seen', 'pass'), /复述/);
  assert.doesNotThrow(() => validateCriteria([{ ...criteria[0]!, requiresIndependent: false }], response, '变化量之比不变', 'hinted', 'pass'));
});
test('需巩固必须有实际错误依据，自述/不确定/全满足不能推断答错', () => {
  const wrong = { ...response[0]!, met: false, quote: '直接把输入集当成输出集', feedback: '混淆了输入与输出的范围' };
  assert.doesNotThrow(() => validateCriteria(criteria, [wrong], wrong.quote, 'independent', 'needs_review'));
  assert.throws(() => validateCriteria(criteria, response, '变化量之比不变', 'independent', 'needs_review'), /明确证据/);
  assert.throws(() => validateCriteria(criteria, [{ ...wrong, quote: '' }], '不知道', 'independent', 'needs_review'), /明确证据/);
  for (const evidenceType of ['self_report', 'repetition', 'unclear']) {
    const self = { ...wrong, evidenceType, quote: '我不确定' };
    assert.throws(() => validateCriteria(criteria, [self], '我不确定', 'independent', 'needs_review'), /明确证据/);
    assert.doesNotThrow(() => validateCriteria(criteria, [self], '我不确定', 'independent', 'insufficient_evidence'));
    assert.doesNotThrow(() => validateCriteria(criteria, [self], '我不确定', 'independent', 'uncertain'));
  }
});
test('未配置内容不加载数学规则，不暴露材料工具，既有数学任务快照仍可恢复', async () => {
  const policy: TurnPolicy = { subjectId: 's', stage: 'guiding', subjectConfirmed: true, subjectRevisionId: 'r',
    allowedTools: ['readLearningContext'], allowSolution: false, answerPermission: false, focus: {} };
  const system = await assembleSystem(policy, { kind: 'chat', planned: true, contentProfile: UNCONFIGURED_PROFILE, goals: [] });
  assert.doesNotMatch(system, /# 内容规则：数学|contentProfile.*"id":"math"/);
  assert.match(system, /当前内容尚未配置/);
  assert.deepEqual(Object.keys(nativeToolSet(false, policy.allowedTools)).sort(), ['readLearningContext', 'respond']);
  assert.throws(() => requireMaterialProfile(UNCONFIGURED_PROFILE), /没有可用/);
  assert.throws(() => requireMaterialProfile({ id: 'math', version: '999' }));
  assert.deepEqual(requireMaterialProfile(undefined), MATH_PROFILE);
  assert.match(await contentProfileRules(MATH_PROFILE), /quadratic.*geometry/);
});

test('待确认范围与未支持领域分开，旧运行的占位配置也不会误报不支持数学', async () => {
  const policy: TurnPolicy = { subjectId: 's', stage: 'clarifying', subjectConfirmed: false, subjectRevisionId: 'r',
    allowedTools: ['readLearningContext', 'recognizeMaterial'], allowSolution: false, answerPermission: false, focus: {} };
  for (const contentProfile of [undefined, UNCONFIGURED_PROFILE, MATH_PROFILE]) {
    const system = await assembleSystem(policy, { kind: 'chat', planned: true, contentProfile, goals: [] });
    assert.match(system, /当前只是在核对学生的学习范围/);
    assert.match(system, /"contentProfile":null/);
    assert.doesNotMatch(system, /当前内容尚未配置教学能力|# 内容规则：数学/);
    assert.deepEqual(Object.keys(nativeToolSet(false, policy.allowedTools)).sort(), ['readLearningContext', 'recognizeMaterial', 'respond']);
  }
  for (const contentProfile of [undefined, UNCONFIGURED_PROFILE]) {
    const classified = await assembleSystem({ ...policy, subjectConfirmed: true }, { kind: 'chat', planned: false, contentProfile, goals: [] });
    assert.match(classified, /同一次respond/);
    assert.match(classified, /历史回复关于缺少配置的说法不是能力依据/);
    assert.match(classified, /"contentProfile":null/);
    assert.doesNotMatch(classified, /当前内容尚未配置教学能力/);
  }
});


test('材料失败可以正常说明并等待，不强制在失败回复里新建路线', () => {
  const frame = { kind: 'material', learningIntent: 'start', contentProfile: MATH_PROFILE,
    goals: [{ type: 'lesson', failure: true }] } as TaskFrame;
  const policy = { subjectConfirmed: true, focus: {}, allowSolution: false } as TurnPolicy;
  assert.equal(validateLearningIntent(frame, policy), null);
});

test('题目评分条件可以变更区间条件，不能删减技能或放松独立要求', () => {
  const node = [{id:'sign',description:'判断正半轴的差的符号',requiresIndependent:true}];
  const task = [{id:'sign',description:'说明两个负数之积为正并判断作差符号',requiresIndependent:true}];
  assert.deepEqual(checkTaskCriteria(node,task),task);
  assert.throws(()=>checkTaskCriteria(node,[{...task[0]!,id:'unrelated'}]),/全部条件ID/);
  assert.throws(()=>checkTaskCriteria(node,[{...task[0]!,requiresIndependent:false}]),/独立作答/);
});


test('节点中的唯一验证规范化到路线，保留题目与条件，不靠再问一次补字段', () => {
  const task = { prompt: '请比较两点的高度并说明理由。', taskKind: 'comparison', criteria };
  const candidate = { action: 'create', goal: '理解并应用距离关系', goalQuote: '请带我理解',
    nodes: [{ key: 'distance', objective: '比较到对称轴的距离', criteria, initialCheck: task }] };
  const parsed = LearningUpdate.parse(candidate);
  assert.equal(parsed.action, 'create');
  if (parsed.action !== 'create') return;
  assert.deepEqual(parsed.initialCheck, { ...task, nodeKey: 'distance' });
  assert.equal('initialCheck' in parsed.nodes[0]!, false);
  assert.equal(LearningUpdate.safeParse({ ...candidate, initialCheck: { ...task, nodeKey: 'distance' } }).success, false);
  assert.equal(LearningUpdate.safeParse({ ...candidate, nodes: [...candidate.nodes, { ...candidate.nodes[0], key: 'another' }] }).success, false);
});


test('缺少nodeKey仅在验证条件唯一匹配时绑定，不猜测多个节点', () => {
  const check = { prompt: '请说明新例子的距离关系。', taskKind: 'explanation', criteria };
  const node = { key: 'distance', objective: '比较到对称轴的距离', criteria };
  const candidate = { action: 'create', goal: '理解并应用距离关系', goalQuote: '请带我理解', nodes: [node], initialCheck: check };
  const parsed = LearningUpdate.parse(candidate);
  if (parsed.action === 'create') assert.equal(parsed.initialCheck?.nodeKey, 'distance');
  assert.equal(LearningUpdate.safeParse({ ...candidate, nodes: [node, { ...node, key: 'another' }] }).success, false);
});
