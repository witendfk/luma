import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { authService } from '../../../../../services/auth.service';
import { json, withRoute } from '../../../../../lib/http';
import { clientIp, rateLimit } from '../../../../../lib/rate-limit';

export const dynamic = 'force-dynamic';

const LoginBody = z.object({ code: z.string().min(1).max(256) });

/** POST /auth/wechat/login —— 校验小程序 code，签发应用会话凭据（FR-01） */
export async function POST(req: NextRequest) {
  return withRoute(req, async () => {
    // 匿名可达：按客户端 IP 限 10 次/分钟，挡住拿登录接口刷微信配额或撞 code；放在读请求体之前
    rateLimit(`login:${clientIp(req)}`, { points: 10, windowMs: 60_000 });
    const { code } = LoginBody.parse(await req.json());
    return json(await authService.login(code));
  });
}
