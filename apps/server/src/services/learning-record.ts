import { Prisma } from '@prisma/client';
import { db } from '../lib/db';
import { invalidFormat, notFound, conversationBusy, revisionConflict } from '../lib/errors';
import { countersFrom } from '../agent/limits';
import { taskFrameFrom } from '../agent/types';
import { MATH_PROFILE } from '../agent/content-profile';
import { learningReplyText } from '../agent/learning-reply';
import { textOf } from '../agent/blocks';
import { LearningUpdateError, saveLearningReply } from './learning-route';
import { recordLearningCompletion } from './summary-card';

/** Retry only the original record transaction. No model request, new answer, or relaxed criteria. */
export async function retryLearningRecord(userId: string, runId: string) {
  return db.$transaction(async tx => {
    const owned = await tx.agentRun.findFirst({ where: { id: runId, conversation: { userId } } });
    if (!owned) throw notFound('学习记录');
    await tx.$queryRaw`SELECT id FROM "Conversation" WHERE id = ${owned.conversationId} FOR UPDATE`;
    const run = await tx.agentRun.findUniqueOrThrow({ where: { id: runId } });
    const active = await tx.agentRun.findFirst({ where: { conversationId: run.conversationId, status: { in: ['running', 'waiting_job'] } } });
    if (active) throw conversationBusy();
    if (!['completed', 'waiting_user'].includes(run.status) || !run.subjectRevisionId) throw invalidFormat('这条回复尚未完成');
    const message = await tx.message.findFirst({ where: { runId, role: 'assistant', status: 'complete' }, orderBy: { createdAt: 'desc' } });
    if (!message) throw notFound('回复');
    const content = message.content as Record<string, unknown>;
    const counters = countersFrom(run.counters), pending = counters.pendingLearning;
    if (!pending) return { saved: true };
    if (run.userMessageId) {
      const source = await tx.message.findUniqueOrThrow({ where: { id: run.userMessageId } });
      const newer = await tx.message.findFirst({ where: { conversationId: run.conversationId, subjectId: run.subjectId, role: 'user',
        OR: [{ createdAt: { gt: source.createdAt } }, { createdAt: source.createdAt, id: { gt: source.id } }] } });
      if (newer) throw revisionConflict('已有后续作答，旧记录不再修改当前进度');
    }
    const latest = await tx.subjectRevision.findFirst({ where: { subjectId: run.subjectId }, orderBy: { version: 'desc' } });
    if (latest?.id !== run.subjectRevisionId) throw revisionConflict('学习内容已更新，旧回复不再改变当前进度；原回复仍可查看');
    const frame = taskFrameFrom(run.taskFrame), policy = pending.policy;
    if (!policy || policy.subjectRevisionId !== run.subjectRevisionId || policy.subjectId !== run.subjectId) throw invalidFormat('这条学习记录的来源不完整，已有对话仍保留');
    try {
      const text = learningReplyText(textOf(content), pending.update);
      // The task must be present in its source message for the normal guard.
      // It remains invisible outside this transaction until all writes succeed.
      await tx.message.update({ where: { id: message.id }, data: { content: {
        ...content, blocks: [{ type: 'text', text }, ...(Array.isArray(content.blocks) ? content.blocks.filter(b => b?.type !== 'text') : [])],
      } as Prisma.InputJsonValue } });
      const saved = await saveLearningReply(tx, { revisionId: run.subjectRevisionId, conversationId: run.conversationId,
        userId, runId, userMessageId: run.userMessageId, messageId: message.id, policy,
        profile: frame.contentProfile ?? MATH_PROFILE, update: pending.update,
        assistance: pending.assistance, replyNodeId: pending.replyNodeId });
      let completion: Awaited<ReturnType<typeof recordLearningCompletion>> = null;
      if (saved.route && pending.update.action === 'update' && pending.update.check?.action === 'evaluate' && pending.update.check.evaluation === 'pass') {
        completion = await recordLearningCompletion(tx, { runId, messageId: message.id, userId,
          revisionId: run.subjectRevisionId, subjectId: run.subjectId, conversationId: run.conversationId,
          checkId: pending.update.check.checkId, profile: frame.contentProfile ?? MATH_PROFILE });
      }
      await tx.message.update({ where: { id: message.id }, data: { content: {
        ...content, blocks: [{ type: 'text', text }, ...(Array.isArray(content.blocks) ? content.blocks.filter(b => b?.type !== 'text') : [])], reply: [{ type: 'paragraph', text }],
        learningRecord: { status: 'saved', retryable: false },
        ...(saved.replyNodeId ? { learningFocusNodeId: saved.replyNodeId } : {}),
        ...(completion ? { learningCompletion: completion } : {}),
      } as Prisma.InputJsonValue } });
      delete counters.pendingLearning;
      await tx.agentRun.update({ where: { id: runId }, data: { counters: counters as unknown as Prisma.InputJsonValue } });
      return { saved: true };
    } catch (error) {
      if (error instanceof LearningUpdateError) throw revisionConflict('这条回复的评价依据或学习状态暂不匹配，未更改进度；原作答已保留，可以继续讨论');
      throw error;
    }
  });
}
