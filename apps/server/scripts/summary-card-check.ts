import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { loadWorkerEnv } from '../src/worker/load-env';
loadWorkerEnv();
Object.assign(process.env, { NODE_ENV: 'test', LUMA_DEV_FAKE_LOGIN: 'false' });

/** Exercise real learning validation and summary queue in a rolled-back transaction. No model calls or worker-visible jobs. */
async function main() {
  const { db } = await import('../src/lib/db');
  const { saveLearningUpdate } = await import('../src/services/learning-route');
  const { queueCompletionSummary } = await import('../src/services/summary-card');
  const { MATH_PROFILE } = await import('../src/agent/content-profile');
  const rollback = new Error('ROLLBACK_CHECK');
  try {
    await db.$transaction(async (tx) => {
      const user = await tx.user.create({ data: { openid: `dev:summary-check-${randomUUID()}` } });
      const convo = await tx.conversation.create({ data: { userId: user.id } });
      const subject = await tx.learningSubject.create({ data: { conversationId: convo.id, order: 0 } });
      const revision = await tx.subjectRevision.create({ data: { subjectId: subject.id, conversationId: convo.id,
        version: 1, type: 'knowledge', content: { text: '理解斜率的变化率含义' }, confirmedAt: new Date() } });
      const policy = { subjectId: subject.id, subjectRevisionId: revision.id, subjectConfirmed: true, stage: 'guiding', allowedTools: [], answerPermission: false, allowSolution: false, focus: {} };
      let timestamp = Date.now() - 10000;
      async function turn(text: string, reply: string) {
        timestamp += 100;
        const source = await tx.message.create({ data: { conversationId: convo.id, subjectId: subject.id, subjectRevisionId: revision.id,
          role: 'user', status: 'complete', createdAt: new Date(timestamp), content: { blocks: [{ type: 'text', text }] } } });
        const run = await tx.agentRun.create({ data: { conversationId: convo.id, subjectId: subject.id, subjectRevisionId: revision.id,
          userMessageId: source.id, requestId: randomUUID(), status: 'running', promptVersion: 'summary-check',
          taskFrame: { planned: true, kind: 'guide', contentProfile: MATH_PROFILE, focus: {}, goals: [] }, policySnapshot: policy } });
        const message = await tx.message.create({ data: { conversationId: convo.id, subjectId: subject.id, subjectRevisionId: revision.id,
          runId: run.id, role: 'assistant', status: 'complete', createdAt: new Date(timestamp + 1),
          content: { blocks: [{ type: 'text', text: reply }], learningAssistance: 'none' } } });
        const input = { revisionId: revision.id, conversationId: convo.id, userId: user.id, runId: run.id, userMessageId: source.id,
          messageId: message.id, policy, profile: MATH_PROFILE, assistance: 'none' as const };
        const queueInput = { ...input, subjectId: subject.id, checkId: '' };
        return { input, queueInput };
      }
      const prompt = '横向增加2，纵向增加6，比值是多少并说明含义？';
      const first = await turn('理解斜率的变化率含义', prompt);
      const route = (await saveLearningUpdate(tx, { ...first.input, update: { action: 'create', goal: '理解斜率的变化率含义', goalQuote: '理解斜率',
        nodes: [{ key: 'ratio', objective: '计算并解释变化率', prerequisites: [], criteria: [{ id: 'ratio', description: '计算变化率并解释实际含义', requiresIndependent: true }] }],
        initialCheck: { nodeKey: 'ratio', prompt, taskKind: 'explanation' } } }))!;
      const checkId = route.nodes[0]!.check!.id;
      const self = await turn('懂了', '可以说说你的理由吗？');
      assert.equal(await queueCompletionSummary(tx, { ...self.queueInput, checkId }), null, 'self-report cannot start an image');
      const answer = await turn('6/2=3，横向每增加1，纵向增加3。', '你已正确解释变化率。');
      const update = { action: 'update' as const, routeId: route.id, expectedVersion: route.version, check: { action: 'evaluate' as const, checkId,
        evaluation: 'pass' as const, criteriaResults: [{ criterionId: 'ratio', evidenceType: 'reasoning' as const, met: true,
          quote: '横向每增加1，纵向增加3', feedback: '正确解释变化率' }] } };
      const validated = (await saveLearningUpdate(tx, { ...answer.input, update }))!;
      assert.equal(validated.nodes[0]!.status, 'checked');
      assert.equal(await queueCompletionSummary(tx, { ...answer.queueInput, checkId, userId: 'foreign' }), null);
      const completion = await queueCompletionSummary(tx, { ...answer.queueInput, checkId });
      assert.ok(completion); assert.equal(completion.routeCompleted, true);
      const job = await tx.generationJob.findUniqueOrThrow({ where: { id: completion.jobId } });
      assert.equal((job.payload as any).trigger, 'verified_understanding');
      assert.equal((job.payload as any).evidence.answerSnapshot, '6/2=3，横向每增加1，纵向增加3。');
      assert.equal((job.payload as any).confirmationMessageId, undefined);
      assert.equal(await queueCompletionSummary(tx, { ...answer.queueInput, checkId }), null, 'duplicate completion must not celebrate or queue twice');
      assert.equal(await tx.generationJob.count({ where: { conversationId: convo.id } }), 1);
      await tx.subjectRevision.create({ data: { subjectId: subject.id, conversationId: convo.id, version: 2, type: 'knowledge', content: { text: '新范围' }, confirmedAt: new Date() } });
      assert.equal(await queueCompletionSummary(tx, { ...answer.queueInput, revisionId: 'other-revision', checkId }), null);
      assert.equal(await queueCompletionSummary(tx, { ...answer.queueInput, checkId }), null, 'old revision cannot trigger completion');
      console.log('PASS actual criteria validation → completion → immutable image job; self-report/foreign/revision rejected; duplicate deduped');
      throw rollback;
    }, { timeout: 20000 });
  } catch (error) { if (error !== rollback) throw error; }
  finally { await db.$disconnect(); }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
