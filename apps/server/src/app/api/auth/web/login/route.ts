import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { webLogin } from '../../../../../lib/auth';
import { json, withRoute } from '../../../../../lib/http';
import { clientIp, rateLimit } from '../../../../../lib/rate-limit';

export const dynamic = 'force-dynamic';
const Body = z.object({ code: z.string().trim().min(1).max(256) }).strict();

export async function POST(req: NextRequest) {
  return withRoute(req, async () => {
    rateLimit(`web-login:${clientIp(req)}`, { points: 10, windowMs: 60_000 });
    const { code } = Body.parse(await req.json());
    return json(await webLogin(code));
  });
}
