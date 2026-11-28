import { z } from 'zod';
import { recognitionService } from '../../../../../../services/recognition.service';
import { json, requireUser, withRoute } from '../../../../../../lib/http';
import { rateLimit } from '../../../../../../lib/rate-limit';
export const dynamic = 'force-dynamic';
type Params = { params: Promise<{ id: string; jobId: string }> };
export async function GET(req: Request, { params }: Params) {
  return withRoute(req, async () => {
    const { userId } = await requireUser(req), { id, jobId } = await params;
    return json(await recognitionService.get(userId, id, jobId));
  });
}
export async function PUT(req: Request, { params }: Params) {
  return withRoute(req, async () => {
    const { userId } = await requireUser(req), { id, jobId } = await params;
    const { action } = z.object({ action: z.enum(['cancel', 'retry']) }).parse(await req.json());
    // 重新读取会再跑一次识别模型；取消不花钱所以不限
    if (action === 'retry') rateLimit(`recognition-retry:${userId}`, { points: 10, windowMs: 60_000 });
    return json(await recognitionService.action(userId, id, jobId, action));
  });
}
