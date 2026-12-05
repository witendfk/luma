import type { NextRequest } from 'next/server';
import { json, requireUser, withRoute } from '../../../../../lib/http';
import { practiceWrapUpEntry } from '../../../../../services/practice-wrap-up';

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return withRoute(req, async () => {
    const { userId } = await requireUser(req);
    return json(await practiceWrapUpEntry(userId, (await params).id));
  });
}
