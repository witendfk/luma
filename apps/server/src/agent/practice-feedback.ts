import { z } from 'zod';

export const PracticeFeedback = z.object({
  verdict: z.enum(['correct', 'partial', 'incorrect', 'unclear']),
  feedback: z.string().trim().min(1).max(600),
  evidence: z.string().trim().min(1).max(1200),
}).strict();
export type PracticeFeedback = z.infer<typeof PracticeFeedback>;
export const CollectionOffer = z.object({ reason: z.string().trim().min(1).max(240) }).strict();
export const PracticeCollectionOffers = z.array(z.object({ exerciseId: z.string().min(1), reason: z.string().trim().min(1).max(240) }).strict()).max(10);
export const CollectionRequest = z.object({
  studentQuote: z.string().trim().min(1).max(500),
  key: z.string().min(1).max(200),
}).strict();

/** Semantic decision by the same teaching model; quoted consent is validated before closing. */
export const PracticeClosure = z.object({
  action: z.enum(['confirm', 'continue']),
  studentQuote: z.string().trim().min(1).max(500),
}).strict();
