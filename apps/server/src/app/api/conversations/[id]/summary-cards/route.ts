import type { NextRequest } from 'next/server';
import { SummaryCardRequest } from '@luma/shared';
import { json, requireUser, withRoute } from '../../../../../lib/http';
import { requestSummaryCard } from '../../../../../services/summary-card';

export const dynamic = 'force-dynamic';

/** An explicit choice after verified learning; never re-runs the teaching Agent. */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return withRoute(req, async () => {
    const { userId } = await requireUser(req);
    const { id } = await params;
    const input = SummaryCardRequest.parse(await req.json());
    return json(await requestSummaryCard(userId, id, input.completionId));
  });
}
