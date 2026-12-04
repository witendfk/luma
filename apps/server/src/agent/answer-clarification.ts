import { z } from 'zod';
import type { AgentStep } from '../lib/model';

/** The model declares understanding before grading, without an extra model call. */
export const AnswerUnderstanding = z.discriminatedUnion('status', [
  z.object({ status: z.literal('clear') }).strict(),
  z.object({ status: z.literal('needs_clarification'), reason: z.enum(['answer_ambiguous', 'reasoning_missing']),
    quote: z.string().min(1).max(500), question: z.string().min(1).max(500) }).strict(),
]);
export type AnswerUnderstanding = z.infer<typeof AnswerUnderstanding>;

/** Read only the first top-level metadata object, never a matching string in prose. */
export function readUnderstanding(raw: string): AnswerUnderstanding | undefined {
  const prefix = /^\s*\{\s*"understanding"\s*:\s*/.exec(raw);
  if (!prefix || raw[prefix[0].length] !== '{') return undefined;
  const start = prefix[0].length;
  let depth = 0, quoted = false, escaped = false;
  for (let i = start; i < raw.length; i++) {
    const ch = raw[i];
    if (quoted) { if (escaped) escaped = false; else if (ch === '\\') escaped = true; else if (ch === '"') quoted = false; continue; }
    if (ch === '"') quoted = true;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) {
      try { const result = AnswerUnderstanding.safeParse(JSON.parse(raw.slice(start, i + 1))); return result.success ? result.data : undefined; }
      catch { return undefined; }
    }
  }
  return undefined;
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
    clarification, reasoningSummary: undefined, learning: undefined, teaching: undefined };
}
