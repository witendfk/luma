import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import type { LearningCompletedEvent } from '@luma/shared';
import { env } from '../lib/env';
import { textOf } from '../agent/blocks';
import { taskFrameFrom } from '../agent/types';
import type { BatchExecutionContext, ToolOutcome } from '../agent/tool-executor';
import type { ContentProfileRef } from '../agent/content-profile';
import { SummarySource } from '../jobs/summary-card-contract';

/** Legacy tool requests cannot turn a student's self-report into verified understanding. */
export async function createSummaryCardJob(_ctx: BatchExecutionContext): Promise<ToolOutcome> {
  return { kind: 'error', code: 'SUMMARY_SOURCE_REQUIRED', retryable: false,
    message: '总结图卡会在实际作答通过知识点验证后自动生成，无需点击确认' };
}

/** Called inside the same active-run transaction as the validated evaluation and final reply. No network requests. */
export async function queueCompletionSummary(tx: Prisma.TransactionClient, input: {
  runId: string; messageId: string; conversationId: string; revisionId: string; subjectId: string;
  userId: string; checkId: string; profile: ContentProfileRef;
}): Promise<LearningCompletedEvent | null> {
  const evaluation = await tx.learningCheckEvaluation.findFirst({ where: { runId: input.runId, checkId: input.checkId, evaluation: 'pass',
    check: { status: 'active', node: { status: 'checked', route: { subjectRevisionId: input.revisionId } } } },
    include: { check: { include: { node: { include: { route: true } } } } } });
  if (!evaluation) return null;
  const node = evaluation.check.node, route = node.route;
  const revision = await tx.subjectRevision.findFirst({ where: { id: input.revisionId, subjectId: input.subjectId,
    conversationId: input.conversationId, confirmedAt: { not: null }, conversation: { userId: input.userId } } });
  if (!revision || route.status !== 'active' || route.contentProfileId !== input.profile.id || route.contentProfileVersion !== input.profile.version) return null;
  const latest = await tx.subjectRevision.findFirst({ where: { subjectId: input.subjectId }, orderBy: { version: 'desc' }, select: { id: true } });
  if (latest?.id !== revision.id) return null;
  const key = `summary:completion:${input.userId}:${input.revisionId}:${node.id}`;
  if (await tx.generationJob.findUnique({ where: { idempotencyKey: key } })) return null;
  const reply = await tx.message.findFirst({ where: { id: input.messageId, runId: input.runId, conversationId: input.conversationId,
    subjectRevisionId: revision.id, role: 'assistant', status: 'complete' } });
  if (!reply) return null;
  const rows = await tx.message.findMany({ where: { conversationId: input.conversationId, subjectRevisionId: revision.id,
    role: 'assistant', status: 'complete', createdAt: { lte: reply.createdAt } }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 12 });
  const runs = await tx.agentRun.findMany({ where: { id: { in: rows.flatMap((m) => m.runId ? [m.runId] : []) } }, select: { id: true, taskFrame: true, policySnapshot: true } });
  const messages = rows.filter((m) => {
    const origin = runs.find((r) => r.id === m.runId); if (!origin) return false;
    const frame = taskFrameFrom(origin.taskFrame);
    return frame.action !== 'generate_summary_card' && frame.kind !== 'solution' &&
      !(origin.policySnapshot as { allowSolution?: boolean } | null)?.allowSolution &&
      !(m.content as { containsSolution?: boolean } | null)?.containsSolution && !frame.focus?.attemptId;
  }).reverse().map((m) => ({ id: m.id, text: textOf(m.content) })).filter((m) => m.text);
  const source = SummarySource.parse({ revisionId: revision.id, subjectText: (revision.content as { text?: string }).text ?? '', messages });
  const evidence = { routeId: route.id, nodeId: node.id, objective: node.objective, checkId: evaluation.checkId,
    evaluationId: evaluation.id, attemptMessageId: evaluation.attemptMessageId, answerSnapshot: evaluation.answerSnapshot,
    supportLevel: evaluation.supportLevel, criteria: evaluation.check.criteria, criteriaResults: evaluation.criteriaResults };
  const sourceHash = createHash('sha256').update(JSON.stringify({ source, evidence })).digest('hex');
  const job = await tx.generationJob.create({ data: { type: 'summary_card', runId: input.runId, conversationId: input.conversationId,
    subjectId: input.subjectId, subjectRevisionId: revision.id, idempotencyKey: key,
    status: 'queued', deadlineAt: new Date(Date.now() + env().JOB_TOTAL_MS),
    payload: { trigger: 'verified_understanding', source, sourceHash, evidence, subjectText: source.subjectText,
      completion: { routeId: route.id, nodeId: node.id, evaluationId: evaluation.id }, answerPermission: false,
      contentProfile: input.profile } as unknown as Prisma.InputJsonValue } });
  const remaining = await tx.learningRouteNode.count({ where: { routeId: route.id, status: { not: 'checked' } } });
  return { type: 'learning.completed', id: key, runId: input.runId, subjectRevisionId: revision.id, routeId: route.id,
    nodeId: node.id, objective: node.objective, routeCompleted: remaining === 0, jobId: job.id };
}
