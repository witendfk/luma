import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { json, requireUser, withRoute } from '../../../../../lib/http';
import { practiceService } from '../../../../../services/practice.service';
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return withRoute(req, async () => {
    const { userId } = await requireUser(req);
    const { exerciseId } = z.object({ exerciseId: z.string().min(1) }).parse(await req.json());
    return json(await practiceService.reviewQuestion(userId, (await params).id, exerciseId));
  });
}
