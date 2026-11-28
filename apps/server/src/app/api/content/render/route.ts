import { z } from 'zod';
import { json, requireUser, withRoute } from '../../../../lib/http';
import { rateLimit } from '../../../../lib/rate-limit';
import { renderContent } from '../../../../lib/content-render';
import { TeachingReply } from '@luma/shared';

export const runtime = 'nodejs';
export async function POST(req: Request) {
  return withRoute(req, async () => {
    const { userId } = await requireUser(req);
    // 同步 MathJax 排版占 CPU：按用户限 60 次/分钟
    rateLimit(`render:${userId}`, { points: 60, windowMs: 60_000 });
    const { text, content } = z.object({ text: z.string().max(14000).refine((s) => (s.match(/\$/g)?.length ?? 0) <= 128, '公式数量过多'), content: TeachingReply.optional() }).parse(await req.json());
    const blocks = await renderContent(text, content);
    return json({ blocks, failed: blocks.some((block) => block.failed) });
  });
}
