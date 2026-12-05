import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const storage = path.resolve(__dirname, '../src/storage');
const entry = (name: string) => JSON.stringify(path.join(storage, name));
const environment: NodeJS.ProcessEnv = {
  PATH: process.env.PATH,
  NODE_ENV: 'production',
  DATABASE_URL: 'postgresql://unused:unused@localhost:5432/unused',
};

function run(script: string, extra: Record<string, string> = {}) {
  return execFileSync(process.execPath, ['--require', require.resolve('tsx/cjs'), '-e', script], {
    cwd: os.tmpdir(), env: { ...environment, ...extra }, encoding: 'utf8',
  }).trim();
}

test('构建运行时的私有磁盘存储需显式启用；开发默认目录保持兼容', () => {
  const denied = run(`
    const assert = require('node:assert/strict');
    const { requireLocalUploads } = require(${entry('attachments.ts')});
    const { saveLessonImage } = require(${entry('lesson-images.ts')});
    (async () => {
      assert.throws(requireLocalUploads, /私有图片存储/);
      await assert.rejects(saveLessonImage(new Uint8Array()), /私有图片存储/);
      console.log('denied');
    })().catch(() => process.exit(1));
  `);
  assert.equal(denied, 'denied');
  const directory = run(`
    console.log(require(${entry('private-directory.ts')}).privateStorageDirectory('uploads'));
  `, { NODE_ENV: 'development' });
  assert.equal(directory, path.join(fs.realpathSync(os.tmpdir()), '.luma', 'uploads'));
  assert.equal(run(`
    const assert = require('node:assert/strict');
    assert.throws(() => require(${entry('private-directory.ts')}).privateStorageDirectory('uploads'), /绝对路径/);
    console.log('rejected');
  `, { LUMA_LOCAL_STORAGE_ENABLED: 'true', LUMA_STORAGE_DIR: 'relative-private-directory' }), 'rejected');
});

test('API和worker的独立进程可共享上传/手记图片，重启后仍可读取并保留原文件约束', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'luma-private-storage-'));
  const shared = { LUMA_LOCAL_STORAGE_ENABLED: 'true', LUMA_STORAGE_DIR: directory };
  try {
    const keys = JSON.parse(run(`
      const assert = require('node:assert/strict');
      const sharp = require(${JSON.stringify(require.resolve('sharp'))});
      const { randomUUID } = require('node:crypto');
      const { validateUploadImage, saveUploadBytes } = require(${entry('attachments.ts')});
      const { saveLessonImage } = require(${entry('lesson-images.ts')});
      (async () => {
        const image = await sharp({ create: { width: 32, height: 24, channels: 3, background: '#0055aa' } }).png().toBuffer();
        const upload = randomUUID() + '.original';
        await validateUploadImage(image, 'png');
        await saveUploadBytes(upload, image);
        await saveUploadBytes(upload, image);
        await assert.rejects(saveUploadBytes(upload, Buffer.from('different')), /已上传其他内容/);
        await assert.rejects(saveUploadBytes('../escape.original', image), /无效的文件引用/);
        const lesson = await saveLessonImage(image);
        console.log(JSON.stringify({ upload, lesson, size: image.length }));
      })().catch((error) => { console.error(error); process.exit(1); });
    `, shared));
    assert.equal(run(`
      const assert = require('node:assert/strict');
      const sharp = require(${JSON.stringify(require.resolve('sharp'))});
      const keys = ${JSON.stringify(keys)};
      const { readUploadBytes } = require(${entry('attachments.ts')});
      const { readLessonImage } = require(${entry('lesson-images.ts')});
      (async () => {
        const original = await readUploadBytes(keys.upload);
        const lesson = await readLessonImage(keys.lesson);
        assert.equal(original.length, keys.size);
        assert.equal((await sharp(original).metadata()).width, 32);
        assert.equal((await sharp(lesson).metadata()).height, 24);
        await assert.rejects(readLessonImage('../escape.png'), /图片引用无效/);
        console.log('read-after-restart');
      })().catch((error) => { console.error(error); process.exit(1); });
    `, shared), 'read-after-restart');
    assert.equal(fs.statSync(path.join(directory, 'uploads')).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(directory, 'media', keys.lesson)).mode & 0o777, 0o600);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
