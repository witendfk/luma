import { MAX_UPLOAD_BYTES } from '@luma/shared';
import { uploadService } from '../../../../../services/upload.service';
import { readUploadForm } from '../../../../../storage/attachments';
import { json, requireUser, withRoute } from '../../../../../lib/http';
import { rateLimit } from '../../../../../lib/rate-limit';
export const dynamic = 'force-dynamic';
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  // 请求体是 multipart 文件流，默认 1MB 上限会拦掉正常上传；放宽到与 readUploadForm 相同的上限，实际大小由它流式校验
  return withRoute(req, async () => {
    const { userId } = await requireUser(req), { id } = await params;
    rateLimit(`upload-file:${userId}`, { points: 30, windowMs: 60_000 });
    await uploadService.pending(userId, id);
    await uploadService.write(userId, id, await readUploadForm(req));
    return json({ uploaded: true });
  }, { maxBodyBytes: MAX_UPLOAD_BYTES + 64 * 1024 });
}
