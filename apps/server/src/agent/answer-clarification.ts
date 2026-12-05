import { z } from 'zod';
import type { AgentStep } from '../lib/model';
import { partialJsonField, stringAt } from './respond-stream';

/** The model declares understanding before grading, without an extra model call. */
export const AnswerUnderstanding = z.discriminatedUnion('status', [
  z.object({ status: z.literal('clear') }).strict(),
  z.object({ status: z.literal('needs_clarification'), reason: z.enum(['answer_ambiguous', 'reasoning_missing']),
    quote: z.string().min(1).max(500), question: z.string().min(1).max(500) }).strict(),
]);
export type AnswerUnderstanding = z.infer<typeof AnswerUnderstanding>;

/** Read the top-level metadata object in any key order, never a matching string in prose. */
export function readUnderstanding(raw: string): AnswerUnderstanding | undefined {
  const field = partialJsonField(raw, 'understanding');
  if (!field?.complete) return undefined;
  try { return normalizeUnderstanding(JSON.parse(field.raw)); }
  catch { return undefined; }
}

/** A fully specified clarification remains a clarification if only its redundant status was omitted. */
export function normalizeUnderstanding(value: unknown): AnswerUnderstanding | undefined {
  const parsed = AnswerUnderstanding.safeParse(value);
  if (parsed.success) return parsed.data;
  if (value && typeof value === 'object' && !('status' in value)) {
    const clarification = AnswerUnderstanding.safeParse({ ...value, status: 'needs_clarification' });
    if (clarification.success) return clarification.data;
  }
  return undefined;
}

/** A clarification question can stream as soon as its status is known, before the string closes. */
export function partialClarificationQuestion(raw: string): string | null {
  const understanding = partialJsonField(raw, 'understanding');
  if (!understanding) return null;
  const status = partialJsonField(understanding.raw, 'status');
  if (!status?.complete) return null;
  try { if (JSON.parse(status.raw) !== 'needs_clarification') return null; } catch { return null; }
  const question = partialJsonField(understanding.raw, 'question');
  return question ? stringAt(question.raw, 0)?.value ?? null : null;
}

export function isAnswerClarification(reply: Extract<AgentStep, { kind: 'respond' }>): boolean {
  return reply.understanding?.status === 'needs_clarification'
    || reply.clarification?.reason === 'answer_ambiguous' || reply.clarification?.reason === 'reasoning_missing';
}
export function deferAnswerJudgment(reply: Extract<AgentStep, { kind: 'respond' }>) {
  if (!isAnswerClarification(reply)) return reply;
  const understanding = reply.understanding;
  const question = understanding?.status === 'needs_clarification' ? understanding.question : reply.clarification!.question;
  const clarification = understanding?.status === 'needs_clarification'
    ? { reason: understanding.reason, quote: understanding.quote, question } : reply.clarification;
  // A declared misunderstanding cannot still publish a guessed judgment.
  return { ...reply, disposition: 'wait_user' as const, text: question, content: [{type:'paragraph' as const,text:question}],
    clarification, reasoningSummary: undefined, learning: undefined, teaching: undefined, collectionOffer: undefined, collectionOffers: undefined, collectionRequest: undefined, practiceClosure: undefined, knowledgeNoteRequest: undefined,
    practiceFeedback: reply.practiceFeedback?.verdict === 'unclear' ? reply.practiceFeedback : undefined };
}
