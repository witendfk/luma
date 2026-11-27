import type { NextRequest } from 'next/server';
import { learningResume } from '../../../../../services/resume.service';
import { json, requireUser, withRoute } from '../../../../../lib/http';
export const dynamic = 'force-dynamic';
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return withRoute(req, async () => {
    const { userId } = await requireUser(req), { id } = await params;
    return json(await learningResume(userId, id));
  });
}
