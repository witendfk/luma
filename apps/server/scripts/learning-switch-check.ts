import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { loadWorkerEnv } from '../src/worker/load-env';
loadWorkerEnv();
async function main() {
  const { db } = await import('../src/lib/db');
  const { conversationService } = await import('../src/services/conversation.service');
  const { saveLearningReply, learningRouteView, actOnLearningRoute } = await import('../src/services/learning-route');
  const { MATH_PROFILE } = await import('../src/agent/content-profile');
  const user = await db.user.create({ data: { openid: `dev:switch-${randomUUID()}` } });
  try {
    const c = await conversationService.create(user.id, { initialText: '练习奇偶性', subjectType: 'knowledge' });
    const subject = (await conversationService.get(user.id, c.id)).subject!;
    const policy = { subjectId: subject.subjectId, subjectRevisionId: subject.id, subjectConfirmed: true,
      stage: 'guiding', allowedTools: [], answerPermission: false, allowSolution: false, focus: {} };
    const criteria = [{ id: 'domain', description: '说明定义域关于原点对称', requiresIndependent: true }, { id: 'reason', description: '用代入关系解释奇偶性', requiresIndependent: true }];
    let time = Date.now() - 20000;
    async function turn(text: string, prompt: string, bound?: string) {
      time += 1000;
      const source = await db.message.create({ data: { conversationId: c.id, subjectId: subject.subjectId, subjectRevisionId: subject.id,
        role: 'user', content: { blocks: [{ type: 'text', text }], ...(bound ? { learningCheckId: bound } : {}) }, createdAt: new Date(time) } });
      const run = await db.agentRun.create({ data: { conversationId: c.id, subjectId: subject.subjectId, subjectRevisionId: subject.id,
        userMessageId: source.id, requestId: randomUUID(), status: 'waiting_user', promptVersion: 'switch-check' } });
      const reply = await db.message.create({ data: { conversationId: c.id, subjectId: subject.subjectId, subjectRevisionId: subject.id,
        runId: run.id, role: 'assistant', content: { blocks: [{ type: 'text', text: prompt }], learningAssistance: 'none', ...(bound ? { learningCheckId: bound } : {}) }, createdAt: new Date(time + 1) } });
      return { revisionId: subject.id, conversationId: c.id, userId: user.id, runId: run.id, userMessageId: source.id, messageId: reply.id,
        policy, profile: MATH_PROFILE, assistance: 'none' as const };
    }
    const aPrompt = '判断h(x)=x³+x的奇偶性并解释。';
    const start = await turn('练习奇偶性', aPrompt);
    let route = (await db.$transaction(tx => saveLearningReply(tx, { ...start, update: { action: 'create', goal: '练习奇偶性', goalQuote: '练习奇偶性',
      nodes: [{ key: 'parity', objective: '解释函数的奇偶性', prerequisites: [], criteria }], initialCheck: { nodeKey: 'parity', prompt: aPrompt, taskKind: 'explanation', criteria } } }))).route!;
    const a = route.nodes[0]!.check!.id, nodeId = route.nodes[0]!.id;
    const partial = await turn('定义域是全体实数，关于原点对称，下一步还没写。', '继续。', a);
    const bPrompt = '判断g(x)=x³+2x的奇偶性并解释。';
    const change = await turn('换一道题', bPrompt, a);
    const replace = { action: 'update' as const, routeId: route.id, expectedVersion: route.version,
      check: { action: 'replace' as const, nodeId, previousCheckId: a, studentQuote: '换一道题', prompt: bPrompt, taskKind: 'explanation' as const, criteria } };
    await assert.rejects(db.$transaction(tx => saveLearningReply(tx, { ...change, update: { ...replace, check: { ...replace.check, prompt: '未展示的题目' } } })), /原样展示/);
    assert.equal((await db.learningCheck.findUniqueOrThrow({ where: { id: a } })).status, 'active');
    route = (await db.$transaction(tx => saveLearningReply(tx, { ...change, update: replace }))).route!;
    const b = route.nodes[0]!.check!.id;
    assert.notEqual(b, a); assert.equal(route.nodes[0]!.pausedChecks?.[0]?.id, a);
    assert.equal(await db.learningCheckEvaluation.count({ where: { checkId: a } }), 0);
    const resume = { requestId: randomUUID(), action: 'resume_check' as const, routeId: route.id, expectedVersion: route.version, checkId: a };
    route = (await actOnLearningRoute(user.id, c.id, subject.subjectId, resume))!;
    assert.equal(route.nodes[0]!.check!.id, a);
    assert.equal(route.nodes[0]!.pausedChecks?.[0]?.id, b);
    await actOnLearningRoute(user.id, c.id, subject.subjectId, resume);
    const answer = await turn('换入相反数后整体变号，所以是奇函数。', '这份说明正确。', b);
    const evaluate = { action: 'update' as const, routeId: route.id, expectedVersion: route.version,
      check: { action: 'evaluate' as const, checkId: a, evaluation: 'pass' as const, criteriaResults: [
        { criterionId: 'domain', met: true, evidenceType: 'reasoning' as const, quote: '定义域是全体实数，关于原点对称', sourceMessageId: partial.userMessageId, feedback: '原先步骤已说明定义域对称' },
        { criterionId: 'reason', met: true, evidenceType: 'reasoning' as const, quote: '换入相反数后整体变号', feedback: '补充了代入关系' }] } };
    await assert.rejects(db.$transaction(tx => saveLearningReply(tx, { ...answer, update: evaluate })), /绑定的题目不匹配/);
    assert.equal(await db.learningCheckEvaluation.count({ where: { checkId: a } }), 0);
    const correct = await turn('换入相反数后整体变号，所以是奇函数。', '这份说明正确。', a);
    await assert.rejects(db.$transaction(tx => saveLearningReply(tx, { ...correct, update: { ...evaluate, check: { ...evaluate.check,
      criteriaResults: [{ ...evaluate.check.criteriaResults[0]!, sourceMessageId: answer.userMessageId }, evaluate.check.criteriaResults[1]!] } } })), /不属于这道题/);
    route = (await db.$transaction(tx => saveLearningReply(tx, { ...correct, update: evaluate }))).route!;
    assert.equal(route.nodes[0]!.check!.evaluation, 'pass');
    const saved = await db.learningCheckEvaluation.findFirstOrThrow({ where: { checkId: a } });
    assert.ok(saved.answerSnapshot.includes('定义域是全体实数，关于原点对称'));
    assert.ok(saved.answerSnapshot.includes('换入相反数后整体变号'));
    assert.equal(route.nodes[0]!.status, 'learning', '暂放任务未完不能把节点标成已通过');
    route = (await actOnLearningRoute(user.id, c.id, subject.subjectId, { ...resume, requestId: randomUUID(), expectedVersion: route.version, checkId: b }))!;
    assert.equal(route.nodes[0]!.check!.id, b);
    assert.equal(await db.learningCheckEvaluation.count({ where: { checkId: a } }), 1);
    assert.ok((await db.message.count({ where: { conversationId: c.id } })) >= 10);
    console.log('PASS: atomic switch rollback, paused history, resume/idempotency, check-bound grading, no premature completion');
  } finally { await db.conversation.deleteMany({ where: { userId: user.id } }); await db.user.delete({ where: { id: user.id } }); await db.$disconnect(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
