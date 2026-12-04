import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { TeachingGraphic } from '@luma/shared';
import { graphicSvg, renderGraphic } from '../src/lib/teaching-graphic';
import { parseLesson } from '../src/jobs/lesson.task';
import { isTemporaryModelFailure, studentFailureMessage } from '../src/lib/errors';

const curve = { kind: 'quadratic' as const, a: 1, b: -4, c: 1, bounds: { xMin: -2, xMax: 5, yMin: -5, yMax: 8 }, caption: '比较研究区间的走势', revealValues: false };
test('区间曲线实际标出研究区间和开闭端点，不再只画最低点模板', async () => {
  const graphic = TeachingGraphic.parse({ ...curve, interval: { min: -1, max: 3, leftClosed: true, rightClosed: false } });
  const svg = graphicSvg(graphic);
  for (const mark of ['左端点', '右端点', '金色曲线是研究区间', 'x=-1', 'x=3']) assert.ok(svg.includes(mark), mark);
  assert.ok(!svg.includes('沿曲线向下观察，哪里不能再低'));
  assert.ok(svg.includes('fill="#a17b38"')); assert.ok(svg.includes('fill="#faf9f4"'));
  const image = await sharp(await renderGraphic(graphic)).metadata(); assert.equal(image.width, 1280);
  assert.throws(() => graphicSvg(TeachingGraphic.parse({ ...curve, interval: { min: -8, max: 3, leftClosed: true, rightClosed: true } })), /完整区间/);
});

test('平方展开的两份交叉项用四块面积表达，不允许同变量伪分割', async () => {
  const graphic = TeachingGraphic.parse({ kind: 'square_area', caption: '两份ab来自两块矩形' });
  const svg = graphicSvg(graphic);
  assert.equal((svg.match(/a·b/g) ?? []).length, 2);
  assert.ok(svg.includes('a²')); assert.ok(svg.includes('b²'));
  assert.equal((await sharp(await renderGraphic(graphic)).metadata()).format, 'png');
  assert.throws(() => graphicSvg(TeachingGraphic.parse({ kind: 'square_area', aLabel: 'a', bLabel: 'a', caption: '错误' })), /变量名必须不同/);
});

test('图型按已确认目标选择，原文关键词不强制图型；图元参数仍校验', () => {
  const lesson = { title: '为什么考察区间边界', sections: [{ id: 'trend', heading: '先看区间内的走势', body: '观察先降后升。' }, { id: 'edge', heading: '再比较两端', body: '两侧的端点都有可能较高。' }],
    diagrams: [{ sectionId: 'trend', content: { title: '区间中的曲线', graphic: curve, steps: [{ label: '先看', detail: '找区间边界' }, { label: '再看', detail: '比较走势' }] } }] };
  assert.equal(parseLesson(JSON.stringify(lesson)).sections.length, 2);
  assert.doesNotThrow(() => parseLesson(JSON.stringify(lesson), '解释这条函数曲线，不需要平方展开的面积解释'));
  assert.doesNotThrow(() => parseLesson(JSON.stringify(lesson), '不是离散输入集合，请画连续函数图像'));
  assert.throws(() => parseLesson(JSON.stringify({ ...lesson, diagrams: [{...lesson.diagrams[0], content: {...lesson.diagrams[0]!.content, graphic: {...curve, a: 0}}}] })));
  lesson.diagrams[0]!.content.graphic = { ...curve, interval: { min: -1, max: 3, leftClosed: true, rightClosed: true } } as typeof curve;
  assert.equal(parseLesson(JSON.stringify(lesson), '在区间[-1,3]求最大值和最小值').sections.length, 2);
});

test('只自动重试明确暂时故障，不重试额度、鉴权、结构错误或未知超时', () => {
  for (const statusCode of [429, 502, 504]) assert.equal(isTemporaryModelFailure({ statusCode }), true);
  for (const error of [{ statusCode: 401 }, { statusCode: 503 }, { name: 'TimeoutError' }, { statusCode: 429, responseBody: '{"error":{"code":"insufficient_quota"}}' }, { statusCode: 502, responseBody: '{"error":{"code":"model_not_found"}}' }, new Error('invalid schema')]) assert.equal(isTemporaryModelFailure(error), false);
  assert.doesNotMatch(studentFailureMessage('MODEL_UNAVAILABLE', '模型配置失败，未通过复核'), /模型|配置|复核/);
  assert.match(studentFailureMessage('MODEL_UNAVAILABLE'), /继续提问|重试/);
});
