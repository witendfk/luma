import { z } from 'zod';

export const KNOWLEDGE_NOTE_ENGINE = 'knowledge-note-flow-v3';
export function summaryCardImageReady(card: { imageKey?: unknown; reviewed?: unknown; engine?: unknown; validation?: unknown } | null | undefined): boolean {
  return typeof card?.imageKey === 'string' && card.imageKey.length > 0 && (card.reviewed === true ||
    (card.validation === 'local' && [KNOWLEDGE_NOTE_ENGINE, 'knowledge-note-visual-v2', 'knowledge-note-minimal-v1'].includes(String(card.engine))));
}

export const SummarySource = z.object({
  revisionId: z.string().min(1),
  subjectText: z.string().min(1),
  messages: z.array(z.object({ id: z.string(), text: z.string().min(1), role: z.enum(['user', 'assistant']).optional() })).max(24),
  lesson: z.object({ id: z.string(), version: z.number().int().positive(), content: z.unknown() }).optional(),
}).refine((s) => s.messages.length > 0 || s.lesson, '缺少已完成的教学来源');
export type SummarySource = z.infer<typeof SummarySource>;

/** An explicit retry can recover a previously rejected worker payload after a fix. */
export function canRetrySummaryFailure(type: string, error: { code?: string } | null | undefined, payload: unknown): boolean {
  if (type !== 'summary_card') return false;
  if (error?.code === 'MODEL_UNAVAILABLE') return true;
  const saved = payload as { trigger?: string; source?: unknown; confirmationMessageId?: string; studentQuote?: string; completion?: { nodeId?: string; evaluationId?: string } } | null;
  if (saved?.trigger === 'student_request') return error?.code === 'INTERNAL' && Boolean(saved.confirmationMessageId && saved.studentQuote) && SummarySource.safeParse(saved.source).success;
  return error?.code === 'INTERNAL' && saved?.trigger === 'verified_understanding'
    && Boolean(saved.completion?.nodeId && saved.completion.evaluationId) && SummarySource.safeParse(saved.source).success;
}
