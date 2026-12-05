import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import ts from 'typescript';
import { publicRunError } from '../src/lib/errors';

test('有效讲义草稿在复核失败后恢复：实际渲染后发布，不再次调用模型', async () => {
  const filename = path.resolve(__dirname, '../src/jobs/lesson.task.ts'), actual = createRequire(filename), exports: any = {};
  const lesson = { title: '受限函数图像', sections: ['s1', 's2', 's3'].map((id) => ({ id, heading: id, body: '核对函数与横坐标限制。' })),
    diagrams: [{ sectionId: 's2', content: { title: '二次函数', graphic: { kind: 'quadratic', a: 1, b: -4, c: 3,
      bounds: { xMin: -1, xMax: 5, yMin: -2, yMax: 8 }, caption: '完整曲线参照，限制另见正文' },
      steps: [{ label: '观察', detail: '确定顶点与范围' }, { label: '比较', detail: '横坐标需满足限制' }] } }] };
  const job = { id: 'job', retryOfJobId: 'original', payload: { contentProfile: { id: 'math', version: '1' } },
    draftCheckpoint: { step: '检查讲解结构', lesson } };
  const events: string[] = [];
  vm.runInNewContext(ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText,
    { exports, AbortSignal, Date, require: (name: string) => {
      if (name === '../lib/db') return { db: { generationJob: { findUniqueOrThrow: async () => job, updateMany: async () => ({ count: 1 }) } } };
      if (name === '../lib/env') return { env: () => ({ JOB_TOTAL_MS: 300000 }), hasModelCredentials: () => true };
      if (name === '../lib/model') return { extractJson: JSON.parse, generateJson: async () => { assert.fail('有效草稿恢复不调用模型'); } };
      if (name === '../lib/teaching-graphic') return { fitGraphicViewport: actual(name).fitGraphicViewport, graphicSvg: actual(name).graphicSvg, renderGraphic: async (graphic: unknown) => { events.push('render'); return actual(name).renderGraphic(graphic); } };
      if (name === './shared') return { touchJob: async () => {}, JobLeaseLostError: class extends Error {}, publishArtifact: async (_: unknown, type: string, data: any) => {
        events.push('publish'); assert.equal(type, 'lesson'); assert.equal(data.validation, 'local'); assert.equal(data.lesson.title, lesson.title);
      } };
      return actual(name);
    } }, { filename });
  await exports.lessonTask({ jobId: 'job', workerId: 'worker' });
  assert.deepEqual(events, ['render', 'publish']);
  assert.doesNotThrow(() => exports.parseLesson(JSON.stringify({ ...lesson, diagrams: [{ ...lesson.diagrams[0], content: { ...lesson.diagrams[0]!.content,
    graphic: { ...lesson.diagrams[0]!.content.graphic, bounds: { xMin: -1, xMax: 5, yMin: -1, yMax: 8 } } } }] })), /diagrams|顶点/);
});

test('实时和历史协议失败只返回学生可读提示，保留代码及重试状态', () => {
  const original = { code: 'PROTOCOL', message: 'respond.learning中提交create，goalQuote', retryable: true };
  const visible = publicRunError(original);
  assert.doesNotMatch(visible.message, /respond|learning|create|goalQuote/);
  assert.equal(visible.code, 'PROTOCOL'); assert.equal(visible.retryable, true);
  assert.match(original.message, /goalQuote/); assert.equal(publicRunError(null), null);
  assert.equal(publicRunError({ code: 'LIMIT', message: '已停止' }).message, '已停止');
});
