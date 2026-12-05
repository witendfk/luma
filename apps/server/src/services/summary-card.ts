import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { LearningCompletedEvent } from '@luma/shared';
import type { SummaryCardRequestView } from '@luma/shared';
import { db } from '../lib/db';
import { invalidFormat, notFound, revisionConflict } from '../lib/errors';
import { env } from '../lib/env';
import { textOf } from '../agent/blocks';
import { taskFrameFrom } from '../agent/types';
import type { BatchExecutionContext, ToolOutcome } from '../agent/tool-executor';
import type { ContentProfileRef } from '../agent/content-profile';
import { SummarySource } from '../jobs/summary-card-contract';
import type { KnowledgeRecap } from '../agent/learning-contracts';
import type { z } from 'zod';

/** Legacy tool requests cannot turn a student's self-report into verified understanding. */
export async function createSummaryCardJob(_ctx: BatchExecutionContext): Promise<ToolOutcome> {
  return { kind: 'error', code: 'SUMMARY_SOURCE_REQUIRED', retryable: false,
    message: '完成实际作答验证后，可从完成反馈中选择生成知识手记' };
}

/** Called inside the same active-run transaction as the validated evaluation and final reply. No network requests. */
export async function recordLearningCompletion(tx: Prisma.TransactionClient, input: {
  runId: string; messageId: string; conversationId: string; revisionId: string; subjectId: string;
  userId: string; checkId: string; profile: ContentProfileRef; contextMessageIds?: string[];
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
  const remaining = await tx.learningRouteNode.count({ where: { routeId: route.id, status: { not: 'checked' } } });
  if (remaining !== 0) return null;
  return noteInvitation(tx, { ...input, nodeId: node.id, routeId: route.id, objective: node.objective });
}

type InvitationInput = {
  runId: string; messageId: string; conversationId: string; revisionId: string;
  subjectId: string; userId: string; nodeId: string; routeId: string; objective: string; contextMessageIds?: string[];
};

/** Persist only references to this knowledge point, frozen at this invitation. */
async function noteInvitation(tx: Prisma.TransactionClient, input: InvitationInput, recapOnly = false): Promise<LearningCompletedEvent | null> {
  const reply = await tx.message.findFirst({ where: { id: input.messageId, runId: input.runId, conversationId: input.conversationId,
    subjectRevisionId: input.revisionId, role: 'assistant', status: 'complete' } });
  if (!reply || (reply.content as { learningCompletion?: unknown }).learningCompletion) return null;
  const base = `summary:completion:${input.userId}:${input.revisionId}:${input.nodeId}`;
  const previous = await tx.message.findFirst({ where: { conversationId: input.conversationId, subjectRevisionId: input.revisionId,
    content: { path: ['learningCompletion', 'nodeId'], equals: input.nodeId } }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
  const history = await tx.learningCheckEvaluation.findMany({ where: { check: { nodeId: input.nodeId } },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 100 });
  const checks = await tx.learningCheck.findMany({ where: { nodeId: input.nodeId }, select: { id: true } });
  const checkIds = new Set(checks.map(c => c.id));
  const scope = await tx.learningRoute.findUniqueOrThrow({ where: { id: input.routeId }, select: { createdAt: true, sourceMessageId: true } });
  const rows = await tx.message.findMany({ where: { conversationId: input.conversationId, subjectRevisionId: input.revisionId, status: 'complete',
    role: { in: ['user', 'assistant'] }, AND: [
      { OR: [{ createdAt: { gte: scope.createdAt } }, { id: scope.sourceMessageId }] },
      { OR: [{ createdAt: { lt: reply.createdAt } }, { createdAt: reply.createdAt, id: { lte: reply.id } }] },
    ] },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 200 });
  const selected = rows.filter(m => {
    const c = m.content as { learningCheckId?: string; learningFocusNodeId?: string; containsSolution?: boolean; focus?: { attemptId?: string; sectionId?: string } };
    if (c.containsSolution || c.focus?.attemptId || c.focus?.sectionId) return false;
    if (m.id === reply.id) return true;
    if (c.learningFocusNodeId) return c.learningFocusNodeId === input.nodeId;
    if (c.learningCheckId) return checkIds.has(c.learningCheckId);
    return m.id === scope.sourceMessageId || Boolean(input.contextMessageIds?.includes(m.id));
  }).filter(m => textOf(m.content)).slice(0, 24).reverse();
  const sourceMessageIds = selected.map(m => m.id), evaluationIds = history.map(e => e.id).sort();
  const coverageHash = createHash('sha256').update(JSON.stringify({ nodeId: input.nodeId, sourceMessageIds, evaluationIds })).digest('hex');
  if ((previous?.content as { learningCompletion?: LearningCompletedEvent } | undefined)?.learningCompletion?.coverageHash === coverageHash) return null;
  return { type: 'learning.completed', id: previous || recapOnly ? `${base}:recap:${coverageHash}` : base,
    runId: input.runId, subjectRevisionId: input.revisionId, routeId: input.routeId, nodeId: input.nodeId,
    objective: input.objective, routeCompleted: true, ...(previous || recapOnly ? { recap: true } : {}),
    coverageHash, sourceMessageIds, evaluationIds };
}

/** Same primary response decides when a later learning segment has naturally ended. No model call here. */
export async function recordLearningRecap(tx: Prisma.TransactionClient, input: {
  runId: string; messageId: string; userMessageId: string | null; conversationId: string; revisionId: string;
  subjectId: string; userId: string; candidate: z.infer<typeof KnowledgeRecap>;
}): Promise<LearningCompletedEvent | null> {
  const source = input.userMessageId ? await tx.message.findFirst({ where: { id: input.userMessageId, role: 'user',
    conversationId: input.conversationId, subjectRevisionId: input.revisionId, status: 'complete' } }) : null;
  if (!source || !textOf(source.content).includes(input.candidate.studentQuote)) return null;
  const revision = await tx.subjectRevision.findFirst({ where: { id: input.revisionId, subjectId: input.subjectId,
    conversationId: input.conversationId, confirmedAt: { not: null }, conversation: { userId: input.userId, activeSubjectId: input.subjectId } } });
  if (!revision || (await tx.subjectRevision.findFirst({ where: { subjectId: input.subjectId }, orderBy: { version: 'desc' } }))?.id !== revision.id) return null;
  const route = await tx.learningRoute.findFirst({ where: { subjectRevisionId: input.revisionId, status: 'active' },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], include: { nodes: { include: { checks: { where: { status: 'active' }, include: { evaluations: true } } } } } });
  if (!route || route.nodes.some(n => n.status !== 'checked')) return null;
  const node = input.candidate.nodeId ? route.nodes.find(n => n.id === input.candidate.nodeId) : route.nodes.length === 1 ? route.nodes[0] : undefined;
  if (!node || !node.checks.some(c => c.evaluations.some(e => e.evaluation === 'pass'))) return null;
  return noteInvitation(tx, { ...input, nodeId: node.id, routeId: route.id, objective: node.objective,
    contextMessageIds: [source.id, ...(input.candidate.sourceMessageIds ?? [])] }, true);
}

/** Backwards-compatible name for existing isolated checks; this only records the completion event. */
export const queueCompletionSummary = recordLearningCompletion;


/** Button action only: no teaching turn/model call is created here. */
export async function requestSummaryCard(userId: string, conversationId: string, completionId: string): Promise<SummaryCardRequestView> {
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Conversation" WHERE id = ${conversationId} FOR UPDATE`;
    return queueRequestedSummary(tx, { userId, conversationId, completionId });
  });
}

/** Separate transaction entry for isolated integration checks; caller must hold the conversation lock. */
export async function queueRequestedSummary(tx: Prisma.TransactionClient, input: {
  userId: string; conversationId: string; completionId: string;
}): Promise<SummaryCardRequestView> {
  const conversation = await tx.conversation.findFirst({ where: { id: input.conversationId, userId: input.userId } });
  if (!conversation) throw notFound('学习对话');
  const reply = await tx.message.findFirst({ where: { conversationId: input.conversationId, role: 'assistant', status: 'complete',
    content: { path: ['learningCompletion', 'id'], equals: input.completionId } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
  const parsed = LearningCompletedEvent.safeParse((reply?.content as { learningCompletion?: unknown } | null)?.learningCompletion);
  if (!reply || !parsed.success) throw invalidFormat('请从已通过验证的完成反馈生成手记');
  const completion = parsed.data;
  if (reply.runId !== completion.runId || reply.subjectRevisionId !== completion.subjectRevisionId) throw invalidFormat('完成反馈来源不一致');
  const revision = await tx.subjectRevision.findFirst({ where: { id: completion.subjectRevisionId, conversationId: input.conversationId,
    confirmedAt: { not: null } } });
  if (!revision || conversation.activeSubjectId !== revision.subjectId) throw revisionConflict('请回到对应知识点后生成手记');
  const latest = await tx.subjectRevision.findFirst({ where: { subjectId: revision.subjectId }, orderBy: { version: 'desc' }, select: { id: true } });
  if (latest?.id !== revision.id) throw revisionConflict('学习内容已更新，请完成新版验证后生成手记');
  const key = `summary:completion:${input.userId}:${revision.id}:${completion.nodeId}`;
  const noteKey = completion.recap && completion.coverageHash ? `${key}:recap:${completion.coverageHash}` : key;
  if (completion.id !== noteKey) throw invalidFormat('完成反馈来源不一致');
  let existing: { id: string; status: string; resultArtifactId: string | null } | null = await tx.generationJob.findUnique({ where: { idempotencyKey: noteKey },
    select: { id: true, status: true, resultArtifactId: true } });
  if (existing !== null) {
    // Failed/queued/published states all reuse their original card; retries stay explicit.
    for (let i = 0; i < 100; i++) {
      const retry: { id: string; status: string; resultArtifactId: string | null } | null = await tx.generationJob.findFirst({ where: { retryOfJobId: existing.id },
        orderBy: { createdAt: 'desc' }, select: { id: true, status: true, resultArtifactId: true } });
      if (retry === null) break;
      existing = retry;
    }
    return { jobId: existing.id, status: existing.status, artifactId: existing.resultArtifactId };
  }
  const evaluation = await tx.learningCheckEvaluation.findFirst({ where: { evaluation: 'pass', ...(completion.evaluationIds ? { id: { in: completion.evaluationIds } } : {}),
    check: { status: 'active', nodeId: completion.nodeId, node: { status: 'checked', routeId: completion.routeId,
      route: { subjectRevisionId: revision.id, status: 'active' } } } },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    include: { check: { include: { node: { include: { route: true } } } } } });
  if (!evaluation) throw invalidFormat('这个知识点需要重新验证，暂不生成手记');
  const node = evaluation.check.node, route = node.route;
  const profile = { id: route.contentProfileId, version: route.contentProfileVersion };
  const rows = await tx.message.findMany({ where: { conversationId: input.conversationId, subjectRevisionId: revision.id,
    status: 'complete', ...(completion.sourceMessageIds ? { id: { in: completion.sourceMessageIds } } : { role: 'assistant', createdAt: { lte: evaluation.createdAt > reply.createdAt ? evaluation.createdAt : reply.createdAt } }) },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 24 });
  const runs = await tx.agentRun.findMany({ where: { id: { in: rows.flatMap((m) => m.runId ? [m.runId] : []) } }, select: { id: true, taskFrame: true, policySnapshot: true } });
  const messages = rows.filter((m) => {
    if (m.role === 'user') return Boolean(completion.sourceMessageIds);
    const origin = runs.find((r) => r.id === m.runId); if (!origin) return false;
    const frame = taskFrameFrom(origin.taskFrame);
    return frame.action !== 'generate_summary_card' && frame.kind !== 'solution' &&
      !(origin.policySnapshot as { allowSolution?: boolean } | null)?.allowSolution &&
      !(m.content as { containsSolution?: boolean } | null)?.containsSolution && !frame.focus?.attemptId;
  }).reverse().map((m) => ({ id: m.id, role: m.role as 'user' | 'assistant', text: textOf(m.content) })).filter((m) => m.text);
  const learningHistory = completion.evaluationIds ? await tx.learningCheckEvaluation.findMany({ where: { id: { in: completion.evaluationIds }, check: { nodeId: node.id } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: { id: true, checkId: true, evaluation: true, answerSnapshot: true, supportLevel: true, criteriaResults: true } }) : [];
  const source = SummarySource.parse({ revisionId: revision.id, subjectText: (revision.content as { text?: string }).text ?? '', messages });
  const evidence = { routeId: route.id, nodeId: node.id, objective: node.objective,
    knowledgeScope: { objective: node.objective, criteria: node.passCriteria }, checkId: evaluation.checkId,
    evaluationId: evaluation.id, attemptMessageId: evaluation.attemptMessageId, answerSnapshot: evaluation.answerSnapshot,
    supportLevel: evaluation.supportLevel, criteria: evaluation.check.criteria, criteriaResults: evaluation.criteriaResults, learningHistory };
  const sourceHash = createHash('sha256').update(JSON.stringify({ source, evidence })).digest('hex');
  const job = await tx.generationJob.create({ data: { type: 'summary_card', runId: completion.runId, conversationId: input.conversationId,
    subjectId: revision.subjectId, subjectRevisionId: revision.id, idempotencyKey: noteKey,
    status: 'queued', deadlineAt: new Date(Date.now() + env().JOB_TOTAL_MS),
    payload: { trigger: 'verified_understanding', source, sourceHash, evidence, subjectText: source.subjectText,
      completion: { routeId: route.id, nodeId: node.id, evaluationId: evaluation.id }, answerPermission: false,
      contentProfile: profile } as unknown as Prisma.InputJsonValue } });
  return { jobId: job.id, status: job.status, artifactId: job.resultArtifactId };
}
