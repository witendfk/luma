import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { privateStorageDirectory } from './private-directory';

const directory = () => privateStorageDirectory('media');
const validKey = (key: string) => /^[a-f0-9-]{36}\.png$/.test(key);
/** Private single-server persistence. Files are read through an owned artifact; never under public/. */
export async function saveLessonImage(bytes: Uint8Array, maxDimension = 1536, options: { preserveSize?: boolean } = {}): Promise<string> {
  const target = directory();
  if (bytes.byteLength > 12 * 1024 * 1024) throw new Error('模型图片超过大小上限');
  const image = sharp(bytes, { limitInputPixels: options.preserveSize ? 64_000_000 : 12_000_000 }).rotate();
  if (!options.preserveSize) image.resize({ width: Math.min(maxDimension,2400), height: Math.min(maxDimension,2400), fit: 'inside', withoutEnlargement: true });
  const png = await image.png().toBuffer();
  const key = `${randomUUID()}.png`;
  await mkdir(target, { recursive: true, mode: 0o700 });
  await writeFile(path.join(target, key), png, { mode: 0o600, flag: 'wx' });
  return key;
}
export async function readLessonImage(key: string): Promise<Buffer> {
  if (!validKey(key)) throw new Error('图片引用无效');
  return readFile(path.join(directory(), key));
}
