import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { invalidFormat, notFound, revisionConflict } from '../lib/errors';
import { db } from '../lib/db';

export const wrapUpRequestId = (attemptId: string) => `wrap_${createHash('sha256').update(attemptId).digest('hex').slice(0, 48)}`;

export interface PracticeWrapUp {
  attemptId: string;
  allCorrect: boolean;
  questions: Array<{ id: string; order: number; topic: string; stem: string; verdict: string | null;
    draft: string; answerText: string; feedback: string; assistance: string; canOfferCollection: boolean }>;
}

/** Freeze the actual round, rather than asking the model to infer completion from chat history. */
export async function practiceWrapUpSnapshot(tx: Prisma.TransactionClient, userId: string, conversationId: string, revisionId: string, attemptId: string): Promise<PracticeWrapUp> {
  await tx.$queryRaw`SELECT id FROM "PracticeAttempt" WHERE id = ${attemptId} FOR UPDATE`;
  const attempt = await tx.practiceAttempt.findFirst({ where: { id: attemptId, userId,
    artifact: { conversationId, subjectRevisionId: revisionId } }, include: { answers: true, artifact: { include: { exercises: { orderBy: { order: 'asc' } } } } } });
  if (!attempt) throw notFound('本轮练习');
  if (attempt.stage !== 'summary' || attempt.flowVersion < 2) throw invalidFormat('请先完成或结束本轮练习');
  const latest = await tx.practiceAttempt.findFirst({ where: { userId, artifactId: attempt.artifactId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
  if (latest?.id !== attempt.id) throw revisionConflict('已有新的练习轮次，请回到当前轮次继续');
  const ids = attempt.exerciseIds as string[];
  const answerRunIds = attempt.answers.flatMap(a => { const id = (a.assessment as { runId?: string } | null)?.runId; return id ? [id] : []; });
  const answerRuns = await tx.agentRun.findMany({ where: { id: { in: answerRunIds }, conversationId }, include: { userMessage: true } });
  const [saved, invited] = await Promise.all([
    tx.collectionEntry.findMany({ where: { userId, removedAt: null, collectionKey: { in: ids.map(id => `exercise:${id}`) } }, select: { collectionKey: true } }),
    tx.message.findMany({ where: { conversationId, role: 'assistant', subjectRevisionId: revisionId }, select: { content: true } }),
  ]);
  const previousKeys = new Set(saved.map(row => row.collectionKey));
  for (const message of invited) {
    const content = message.content as { collectionOffer?: { key: string }; collectionOffers?: Array<{ key: string }> };
    for (const offer of [content.collectionOffer, ...(content.collectionOffers ?? [])]) if (offer) previousKeys.add(offer.key);
  }
  const questions = attempt.artifact.exercises.filter(ex => ids.includes(ex.id)).map(ex => {
    const answer = attempt.answers.find(a => a.exerciseId === ex.id);
    const assessment = answer?.assessment as { status?: string; verdict?: string; draftVersion?: number; answerText?: string; feedback?: string; assistance?: string } | null;
    const valid = assessment?.status === 'reviewed' && assessment.draftVersion === answer?.draftVersion;
    const assistance = answer?.solutionViewedAt ? 'solution' : (answer?.hintsUsed ?? 0) > 0 ? 'guided' : assessment?.assistance ?? 'none';
    const record = answer?.assessment as { runId?: string; evidence?: string } | null;
    const blocks = (answerRuns.find(run => run.id === record?.runId)?.userMessage?.content as { blocks?: Array<{ text?: string }> } | null)?.blocks ?? [];
    const laterAnswer = blocks.map(b => b.text ?? '').join('\n').trim();
    const answerText = assessment?.answerText ?? (record?.evidence && laterAnswer.includes(record.evidence) ? laterAnswer : answer?.textDraft ?? '');
    return { id: ex.id, order: ex.order, topic: ex.topic, stem: ex.stem, verdict: valid ? assessment?.verdict ?? null : null,
      draft: answer?.textDraft ?? '', answerText, feedback: assessment?.feedback ?? '', assistance,
      canOfferCollection: Boolean(valid && assessment?.verdict === 'correct' && assistance !== 'none' && !previousKeys.has(`exercise:${ex.id}`)) };
  });
  return { attemptId, allCorrect: questions.length > 0 && questions.every(q => q.verdict === 'correct'), questions };
}

/** Read-only re-entry: a completed wrap-up is restored, never generated a second time. */
export async function practiceWrapUpEntry(userId: string, attemptId: string) {
  const attempt = await db.practiceAttempt.findFirst({ where: { id: attemptId, userId }, include: { artifact: true } });
  if (!attempt) throw notFound('练习轮次');
  const requestId = wrapUpRequestId(attemptId);
  const original = await db.agentRun.findFirst({ where: { conversationId: attempt.artifact.conversationId, OR: [
    { requestId }, { taskFrame: { path: ['practiceWrapUp', 'attemptId'], equals: attemptId } },
  ] }, orderBy: [{ startedAt: 'desc' }, { id: 'desc' }] });
  const run = original?.userMessageId ? await db.agentRun.findFirst({ where: { userMessageId: original.userMessageId }, orderBy: [{ startedAt: 'desc' }, { id: 'desc' }] }) : original;
  const message = run ? await db.message.findFirst({ where: { runId: run.id, role: 'assistant', status: 'complete' }, select: { id: true } }) : null;
  return { requestId, runId: run?.id ?? null, status: run?.status ?? null, messageId: message?.id ?? null };
}

/** Buttons remain available if an optional model record is omitted. No model text is invented. */
export async function wrapUpCollectionOffers(tx: Prisma.TransactionClient, userId: string, conversationId: string,
  snapshot: PracticeWrapUp, candidates: Array<{ exerciseId: string; reason: string }> = []) {
  const offers: Array<{ key: string; label: string; reason: string; question: string }> = [];
  for (const question of snapshot.questions.filter(q => q.canOfferCollection)) {
    const key = `exercise:${question.id}`;
    const saved = await tx.collectionEntry.findUnique({ where: { userId_collectionKey: { userId, collectionKey: key } } });
    if (saved && !saved.removedAt) continue;
    const previous = await tx.message.findFirst({ where: { conversationId, role: 'assistant', OR: [
      { content: { path: ['collectionOffer', 'key'], equals: key } },
      { content: { path: ['collectionOffers'], array_contains: [{ key }] } },
    ] }, select: { id: true } });
    if (previous) continue;
    offers.push({ key, question: question.stem, label: `收藏第 ${question.order} 题`, reason: candidates.find(c => c.exerciseId === question.id)?.reason ?? '' });
  }
  return offers;
}

/** Only the latest owned round can be proposed. Completion of answers is not consent. */
export async function pendingPracticeClosure(userId: string, conversationId: string, revisionId: string, attemptId?: string) {
  const attempt = await db.practiceAttempt.findFirst({ where: { userId,
    ...(attemptId ? { id: attemptId } : {}), artifact: { conversationId, subjectRevisionId: revisionId },
    stage: 'summary', flowVersion: { gte: 2 },
  }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
  if (!attempt) return null;
  if ((await practiceWrapUpEntry(userId, attempt.id)).runId) return null;
  const invitation = await db.message.findFirst({ where: { conversationId, role: 'assistant', status: 'complete',
    content: { path: ['practiceClosureOffer', 'attemptId'], equals: attempt.id },
  }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
  if (!invitation) return null;
  const snapshot = await db.$transaction(tx => practiceWrapUpSnapshot(tx, userId, conversationId, revisionId, attempt.id)).catch(() => null);
  return snapshot ? { ...snapshot, invitationMessageId: invitation.id } : null;
}

export async function practiceClosureOffer(tx: Prisma.TransactionClient, userId: string, conversationId: string,
  attemptId: string, exerciseId: string) {
  const attempt = await tx.practiceAttempt.findFirst({ where: { id: attemptId, userId, stage: 'summary', flowVersion: { gte: 2 },
    artifact: { conversationId } }, include: { answers: true } });
  if (!attempt) return null;
  const ids = attempt.exerciseIds as string[];
  if (!ids.length || !ids.includes(exerciseId) || !ids.every(id => {
    const answer = attempt.answers.find(a => a.exerciseId === id);
    const result = answer?.assessment as { status?: string; verdict?: string; draftVersion?: number } | null;
    return result?.status === 'reviewed' && result.verdict === 'correct' && result.draftVersion === answer?.draftVersion;
  })) return null;
  const latest = await tx.practiceAttempt.findFirst({ where: { artifactId: attempt.artifactId, userId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
  if (latest?.id !== attemptId) return null;
  const previous = await tx.message.findFirst({ where: { conversationId, role: 'assistant',
    content: { path: ['practiceClosureOffer', 'attemptId'], equals: attemptId } } });
  return previous ? null : { attemptId };
}
