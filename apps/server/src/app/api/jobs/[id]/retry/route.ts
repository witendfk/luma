import type { NextRequest } from 'next/server';
import { jobService } from '../../../../../services/job.service';
import { json, requireUser, withRoute } from '../../../../../lib/http';
import { rateLimit } from '../../../../../lib/rate-limit';

export const dynamic = 'force-dynamic';

/** POST /jobs/:id/retry —— 失败任务重试（FR-11：重试不重复保存材料） */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return withRoute(req, async () => {
    const { userId } = await requireUser(req);
    // 重试会再跑一次模型任务：按用户限 10 次/分钟
    rateLimit(`retry:${userId}`, { points: 10, windowMs: 60_000 });
    const { id } = await params;
    return json(await jobService.retry(userId, id));
  });
}
