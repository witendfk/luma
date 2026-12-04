import { z } from 'zod';

export const KNOWLEDGE_NOTE_ENGINE = 'knowledge-note-visual-v2';
export function summaryCardImageReady(card: { imageKey?: unknown; reviewed?: unknown; engine?: unknown; validation?: unknown } | null | undefined): boolean {
  return typeof card?.imageKey === 'string' && card.imageKey.length > 0 && (card.reviewed === true ||
    (card.validation === 'local' && [KNOWLEDGE_NOTE_ENGINE, 'knowledge-note-minimal-v1'].includes(String(card.engine))));
}

export const SummarySource = z.object({
  revisionId: z.string().min(1),
  subjectText: z.string().min(1),
  messages: z.array(z.object({ id: z.string(), text: z.string().min(1) })).max(12),
  lesson: z.object({ id: z.string(), version: z.number().int().positive(), content: z.unknown() }).optional(),
}).refine((s) => s.messages.length > 0 || s.lesson, '缺少已完成的教学来源');
export type SummarySource = z.infer<typeof SummarySource>;
