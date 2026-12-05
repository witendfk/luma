import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import type { z } from 'zod';
import { KnowledgeNoteRequest } from '../agent/learning-contracts';
import { textOf } from '../agent/blocks';
import { MATH_PROFILE } from '../agent/content-profile';
import { KNOWLEDGE_NOTE_POLICY_VERSION } from '../jobs/knowledge-note-contract';
import { SummarySource } from '../jobs/summary-card-contract';
import { env } from '../lib/env';

/** Student authorization creates a note, never a mastery event. Caller holds the active conversation lock. */
export async function queueRequestedKnowledgeNote(tx: Prisma.TransactionClient, input: {
  userId: string; conversationId: string; revisionId: string; runId: string; userMessageId: string | null;
  request?: z.infer<typeof KnowledgeNoteRequest>;
}) {
  if (!input.request || !input.userMessageId) return null;
  const request = input.request;
  const student = await tx.message.findFirst({ where: { id: input.userMessageId, role: 'user', status: 'complete',
    conversationId: input.conversationId, subjectRevisionId: input.revisionId } });
  if (!student || !textOf(student.content).includes(request.studentQuote)) return null;
  const revision = await tx.subjectRevision.findFirst({ where: { id: input.revisionId, confirmedAt: { not: null },
    conversationId: input.conversationId, conversation: { userId: input.userId } } });
  if (!revision) return null;
  const latest = await tx.subjectRevision.findFirst({ where: { subjectId: revision.subjectId }, orderBy: { version: 'desc' } });
  const conversation = await tx.conversation.findUniqueOrThrow({ where: { id: input.conversationId } });
  if (latest?.id !== revision.id || conversation.activeSubjectId !== revision.subjectId) return null;
  const ids = [...new Set(request.sourceMessageIds)];
  const rows = await tx.message.findMany({ where: { id: { in: ids }, conversationId: input.conversationId,
    subjectRevisionId: revision.id, status: 'complete', role: { in: ['user', 'assistant'] },
    OR: [{ createdAt: { lt: student.createdAt } }, { createdAt: student.createdAt, id: { lt: student.id } }],
  }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
  if (rows.length !== ids.length || !rows.some(row => row.role === 'assistant')) return null;
  // Generated acknowledgements and solution-bearing replies cannot become a new source of "learning".
  if (rows.some(row => {
    const content = row.content as { containsSolution?: boolean; knowledgeNoteRequest?: unknown };
    return content.containsSolution || content.knowledgeNoteRequest || !textOf(row.content).trim();
  })) return null;
  const source = SummarySource.parse({ revisionId: revision.id, subjectText: (revision.content as { text?: string }).text ?? '',
    messages: rows.map(row => ({ id: row.id, role: row.role as 'user' | 'assistant', text: textOf(row.content) })) });
  const sourceHash = createHash('sha256').update(JSON.stringify({ source, objective: request.objective, policyVersion: KNOWLEDGE_NOTE_POLICY_VERSION })).digest('hex');
  const key = `summary:request:${input.userId}:${revision.id}:${sourceHash}`;
  type ExistingJob = { id: string; status: string; resultArtifactId: string | null };
  let existing: ExistingJob | null = await tx.generationJob.findUnique({ where: { idempotencyKey: key }, select: { id: true, status: true, resultArtifactId: true } });
  if (existing) {
    for (let i = 0; i < 100; i++) {
      const retry: ExistingJob | null = await tx.generationJob.findFirst({ where: { retryOfJobId: existing.id }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { id: true, status: true, resultArtifactId: true } });
      if (!retry) break;
      existing = retry;
    }
    return { jobId: existing.id, status: existing.status, artifactId: existing.resultArtifactId, sourceHash };
  }
  const job = await tx.generationJob.create({ data: { type: 'summary_card', runId: input.runId, conversationId: input.conversationId,
    subjectId: revision.subjectId, subjectRevisionId: revision.id, idempotencyKey: key, status: 'queued',
    deadlineAt: new Date(Date.now() + env().JOB_TOTAL_MS), payload: {
      policyVersion: KNOWLEDGE_NOTE_POLICY_VERSION, trigger: 'student_request', delivery: 'background', source, sourceHash, subjectText: source.subjectText,
      confirmationMessageId: student.id, studentQuote: request.studentQuote, contentProfile: MATH_PROFILE, answerPermission: false,
      evidence: { objective: request.objective, knowledgeScope: { objective: request.objective },
        mastery: 'not_asserted', meaning: '仅整理这些来源中已讲清的知识，不把生成手记当作掌握证明，不复述未验证错稿，不新增未讲内容。' },
    } as unknown as Prisma.InputJsonValue } });
  return { jobId: job.id, status: job.status, artifactId: job.resultArtifactId, sourceHash };
}
