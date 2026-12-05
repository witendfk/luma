import type { Prisma } from '@prisma/client';
import type { TurnPolicy } from '../agent/policy';
import { textOf } from '../agent/blocks';

/** Explicit requests only prepare a confirmation. Never save a collection here. */
export async function requestedCollection(tx: Prisma.TransactionClient, input: {
  userId: string; conversationId: string; userMessageId: string | null;
  request?: { studentQuote: string; key: string };
}) {
  if (!input.request || !input.userMessageId) return null;
  const message = await tx.message.findFirst({ where: { id: input.userMessageId, conversationId: input.conversationId, role: 'user' } });
  if (!message || !textOf(message.content).includes(input.request.studentQuote)) return null;
  const key = input.request.key;
  let question: string | undefined;
  if (key.startsWith('exercise:')) {
    const exercise = await tx.exercise.findFirst({ where: { id: key.slice(9), artifact: { conversationId: input.conversationId, conversation: { userId: input.userId } } } });
    question = exercise?.stem;
  } else if (key.startsWith('check:')) {
    const check = await tx.learningCheck.findFirst({ where: { id: key.slice(6), node: { route: { subjectRevision: { conversationId: input.conversationId, conversation: { userId: input.userId } } } } } });
    question = check?.prompt;
  } else {
    const subject = await tx.learningSubject.findFirst({ where: { id: key, conversationId: input.conversationId, conversation: { userId: input.userId } },
      include: { revisions: { orderBy: { version: 'desc' }, take: 1 } } });
    question = (subject?.revisions[0]?.content as { text?: string } | undefined)?.text;
  }
  return question ? { key, question, label: '确认收藏' } : null;
}

export async function questionCollectionOffer(tx: Prisma.TransactionClient, input: {
  userId: string; conversationId: string; policy: TurnPolicy; reason?: string; checkId?: string;
}) {
  if (!input.reason) return null;
  if (input.policy.focus.exerciseId) {
    const answer = input.policy.focus.attemptId ? await tx.practiceAnswer.findFirst({ where: {
      attemptId: input.policy.focus.attemptId, exerciseId: input.policy.focus.exerciseId, attempt: { userId: input.userId },
    } }) : null;
    if ((answer?.assessment as { verdict?: string } | null)?.verdict !== 'correct') return null;
  }
  const key = input.policy.focus.exerciseId ? `exercise:${input.policy.focus.exerciseId}` : input.checkId ? `check:${input.checkId}` : input.policy.subjectId;
  const saved = await tx.collectionEntry.findUnique({ where: { userId_collectionKey: { userId: input.userId, collectionKey: key } } });
  if (saved && !saved.removedAt) return null;
  const previous = await tx.message.findFirst({ where: { conversationId: input.conversationId, role: 'assistant',
    OR: [{ content: { path: ['collectionOffer', 'key'], equals: key } }, { content: { path: ['collectionOffers'], array_contains: [{ key }] } }] }, select: { id: true } });
  if (previous) return null;
  return { key, reason: input.reason };
}
