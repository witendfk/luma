import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { loadWorkerEnv } from '../src/worker/load-env';
loadWorkerEnv();
Object.assign(process.env, { NODE_ENV: 'test', LUMA_DEV_FAKE_LOGIN: 'false', LUMA_MOCK_AGENT: 'false' });

/** Isolated database fixtures; no model requests, generation jobs or real student records. */
async function main() {
  const { db } = await import('../src/lib/db');
  const { conversationService } = await import('../src/services/conversation.service');
  const { runService } = await import('../src/services/run.service');
  const { taskFrameFrom } = await import('../src/agent/types');
  const { selectTeachingGoals } = await import('../src/agent/teaching-entry');
  const { executeBatch } = await import('../src/agent/tool-executor');
  const { initialCounters } = await import('../src/agent/limits');
  const { MATH_PROFILE } = await import('../src/agent/content-profile');
  const user = await db.user.create({ data: { openid: `dev:consent-check-${randomUUID()}` } });
  try {
    const c = await conversationService.create(user.id, { initialText: '设a^(1/2)-a^(-1/2)=m，求(a^2+1)/a' });
    const s = (await conversationService.get(user.id, c.id)).subject!;
    await db.subjectRevision.update({ where: { id: s.id }, data: { confirmedAt: new Date() } });
    const offer = await db.message.create({ data: { conversationId: c.id, subjectId: s.subjectId, subjectRevisionId: s.id,
      role: 'assistant', status: 'complete', content: { blocks: [{ type: 'text', text: '要不要用图看交叉项？' }], focus: {},
        lessonOffer: { target: '交叉项来源', question: '要不要用图看交叉项？' } } } });
    const accepted = await runService.startRun(user.id, c.id, { requestId: randomUUID(), text: '可以，用图看看' });
    const frame = taskFrameFrom(accepted.run.taskFrame);
    assert.equal(frame.lessonOffer?.messageId, offer.id);
    const consentGoals = selectTeachingGoals(frame, [{ type: 'lesson', source: 'student_request', requestKind: 'accept_offer',
      studentQuote: '可以，用图看看', offerMessageId: offer.id }], '可以，用图看看');
    assert.equal(consentGoals[0]?.consent?.offerMessageId, offer.id);
    await db.agentRun.update({ where: { id: accepted.run.id }, data: { status: 'failed' } });
    const afterFailedInput = await runService.startRun(user.id, c.id, { requestId: randomUUID(), text: '先不生成了' });
    assert.equal(taskFrameFrom(afterFailedInput.run.taskFrame).lessonOffer, undefined, '中间已有学生消息时，不沿用旧建议');
    await db.agentRun.update({ where: { id: afterFailedInput.run.id }, data: { status: 'waiting_user' } });
    await db.message.create({ data: { conversationId: c.id, subjectId: s.subjectId, subjectRevisionId: s.id,
      role: 'assistant', status: 'complete', content: { blocks: [{ type: 'text', text: '好，继续用括号相乘来想。' }], focus: {} } } });
    const next = await runService.startRun(user.id, c.id, { requestId: randomUUID(), text: '中间是负二吗？' });
    assert.equal(taskFrameFrom(next.run.taskFrame).lessonOffer, undefined);
    // Simulate an old checkpoint trying to bypass the planner: the real executor must reject it.
    const owner = 'consent-fixture';
    await db.agentRun.update({ where: { id: next.run.id }, data: { leaseBy: owner, leaseUntil: new Date(Date.now() + 60_000),
      taskFrame: { kind: 'material', contentProfile: MATH_PROFILE, goals: [{ type: 'lesson', source: 'teaching_decision', reason: '答错' }] } } });
    const result = await executeBatch({ userId: user.id, conversationId: c.id, runId: next.run.id, leaseOwner: owner, counters: initialCounters(),
      policy: { subjectId: s.subjectId, subjectRevisionId: s.id, subjectConfirmed: true, stage: 'guiding', allowedTools: ['createLesson'],
        allowSolution: false, answerPermission: false, focus: {} } },
      { decisionId: 'legacy-bypass', items: [{ toolCallId: 'legacy', toolName: 'createLesson', input: { target: '交叉项' } }] });
    assert.equal(result.kind, 'results');
    if (result.kind === 'results') assert.equal((result.results[0]!.value as { code: string }).code, 'NOT_REQUESTED');
    assert.equal(await db.generationJob.count({ where: { conversationId: c.id } }), 0);
    await db.agentRun.update({ where: { id: next.run.id }, data: { status: 'failed' } });
    const retry = await runService.startRun(user.id, c.id, { requestId: randomUUID(), retryOfRunId: next.run.id });
    assert.deepEqual(taskFrameFrom(retry.run.taskFrame).goals, [], '重试清除旧自主目标，不伪造同意');
    console.log('PASS consent persistence, current-offer acceptance, intervening input invalidation, refusal/ordinary continuation, executor bypass rejection, legacy retry; zero model calls/jobs');
  } finally { await db.user.delete({ where: { id: user.id } }); await db.$disconnect(); }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
