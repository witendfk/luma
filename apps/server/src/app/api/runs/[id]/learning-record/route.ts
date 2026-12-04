import type { NextRequest } from 'next/server';
import { json, requireUser, withRoute } from '../../../../../lib/http';
import { retryLearningRecord } from '../../../../../services/learning-record';

export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return withRoute(req, async () => {
    const { userId } = await requireUser(req);
    return json(await retryLearningRecord(userId, (await params).id));
  });
}
