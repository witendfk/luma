import path from 'node:path';
import { env } from '../lib/env';
import { notImplemented } from '../lib/errors';

/** 单机体验版使用共享私有目录，文件仍只能通过本人鉴权接口读取。 */
export function privateStorageDirectory(kind: 'uploads' | 'media'): string {
  const config = env();
  if (config.NODE_ENV !== 'development' && !config.LUMA_LOCAL_STORAGE_ENABLED) {
    throw notImplemented('私有图片存储（需配置单机磁盘存储）');
  }
  const root = config.LUMA_STORAGE_DIR ?? path.join(process.cwd(), '.luma');
  if (!path.isAbsolute(root)) throw new Error('LUMA_STORAGE_DIR 必须是绝对路径');
  return path.join(root, kind);
}
