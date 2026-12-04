import { z } from 'zod';

export const GraphicKind = z.enum(['quadratic', 'geometry', 'mapping', 'operation_chain', 'square_area']);
/** Semantic assessment of the requested relation, not consent or proof of the generated figure. */
export const DiagramSupport = z.discriminatedUnion('status', [
  z.object({ status: z.literal('supported'), kinds: z.array(GraphicKind).min(1).max(5),
    reason: z.string().trim().min(1).max(400) }).strict(),
  z.object({ status: z.literal('unsupported'), reason: z.string().trim().min(1).max(400) }).strict(),
]);
export type DiagramSupport = z.infer<typeof DiagramSupport>;
