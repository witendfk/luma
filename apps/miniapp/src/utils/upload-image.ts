import { IS_H5 } from '@/config';
import type { CreateUploadRequest } from '@luma/shared';
import type { LocalAttachment } from './attachments';

export async function uploadImageInfo(image: LocalAttachment): Promise<{ format: CreateUploadRequest['format']; sizeBytes: number }> {
  if (IS_H5) {
    // uni.getImageInfo on H5 omits `type`; browser blobs retain the selected file's MIME.
    const response = await fetch(image.path);
    if (!response.ok) throw new Error('图片无法读取，请重新选择');
    const blob = await response.blob();
    const formats: Record<string, CreateUploadRequest['format']> = { 'image/jpeg': 'jpeg', 'image/png': 'png', 'image/webp': 'webp' };
    const format = formats[blob.type.toLowerCase()];
    if (!format) throw new Error('请选择 JPG、PNG 或 WebP 图片');
    return { format, sizeBytes: blob.size };
  }
  const info = await new Promise<UniApp.GetImageInfoSuccessData>((resolve, reject) => uni.getImageInfo({ src: image.path, success: resolve, fail: () => reject(new Error('图片无法读取，请重新选择')) }));
  const sizeBytes = image.size ?? await new Promise<number>((resolve, reject) => uni.getFileInfo({ filePath: image.path, success: r => resolve(r.size), fail: () => reject(new Error('图片无法读取，请重新选择')) }));
  if (!['jpg', 'jpeg', 'png', 'webp'].includes(info.type ?? '')) throw new Error('请选择 JPG、PNG 或 WebP 图片');
  return { format: info.type as CreateUploadRequest['format'], sizeBytes };
}
