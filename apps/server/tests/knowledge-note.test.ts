import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { KnowledgeNote, normalizeNoteCandidate } from '../src/jobs/knowledge-note-contract';
import { renderKnowledgeNote, noteLines } from '../src/lib/knowledge-note-render';
import { intervalNote } from './fixtures/knowledge-note';

test('兼容具体形状重复标签不改数学内容和坐标，冲突标签仍拒绝', () => {
  const aliased = structuredClone(intervalNote) as any;
  for (const panel of aliased.panels) for (const element of panel.elements) if (element.kind === 'shape') element.kind = element.shape;
  assert.equal(KnowledgeNote.safeParse(aliased).success, false);
  assert.deepEqual(KnowledgeNote.parse(normalizeNoteCandidate(aliased)), KnowledgeNote.parse(intervalNote));
  const conflict = { ...aliased, panels: [{ ...aliased.panels[0], elements: [{ kind: 'rect', shape: 'ellipse', x: 40, y: 100, w: 100, h: 100 }, ...aliased.panels[0].elements] }, ...aliased.panels.slice(1)] };
  assert.equal(KnowledgeNote.safeParse(normalizeNoteCandidate(conflict)).success, false);
});

test('知识手记是有关系图的分区构图，拒绝文字冒充、越界、重叠与不可信结构', () => {
  const note = KnowledgeNote.parse(intervalNote);
  assert.equal(note.panels.length, 3);
  for (const change of [
    { panels: [{ ...intervalNote.panels[0], x: 800 }, ...intervalNote.panels.slice(1)] },
    { panels: [{ ...intervalNote.panels[0], elements: intervalNote.panels[0]!.elements.filter((e) => e.kind === 'text') }, ...intervalNote.panels.slice(1)] },
    { panels: [{ ...intervalNote.panels[0], elements: [{kind:'text',x:40,y:70,w:500,h:60,text:'<script>bad</script>'}, ...intervalNote.panels[0]!.elements] }, ...intervalNote.panels.slice(1)] },
    { panels: [{ ...intervalNote.panels[0], y: 400 }, ...intervalNote.panels.slice(1)] },
    { script: 'run code' },
  ]) assert.equal(KnowledgeNote.safeParse({ ...intervalNote, ...change }).success, false);
});

test('真实渲染整张手记含线稿、箭头、数学公式、宽窄组合；不缩小或裁掉溢出文字', async () => {
  const note=KnowledgeNote.parse(intervalNote), rendered=await renderKnowledgeNote(note);
  const m=await sharp(rendered.png).metadata();
  assert.equal(m.width,1440); assert.equal(m.height,1200); assert.ok(rendered.png.length>20000);
  assert.match(rendered.svg,/polyline/); assert.match(rendered.svg,/marker-end/); assert.match(rendered.svg,/data:image\/png;base64/);
  assert.ok(noteLines('起点已经在脚下',80,28).length>1);
  note.panels[0]!.elements.push({kind:'text',x:30,y:70,w:40,h:24,text:'不能裁掉这段知识',size:28,color:'ink',bold:false});
  await assert.rejects(renderKnowledgeNote(note),/空间不足/);
});

test('数学比较符可作纯文字，真实HTML仍拒绝，绘图层按XML转义', async () => {
  const note = KnowledgeNote.parse(intervalNote);
  note.panels[0]!.elements.push({ kind: 'text', x: 40, y: 690, w: 500, h: 45, text: '5² > 1²；1 < 5', size: 24, color: 'ink', bold: false });
  const rendered = await renderKnowledgeNote(note);
  assert.ok(rendered.svg.includes('5² &gt; 1²；1 &lt; 5'));
  (note.panels[0]!.elements.at(-1) as any).text = '<script>bad</script>';
  assert.equal(KnowledgeNote.safeParse(note).success, false);
});

test('手记折线点使用兼容的同质数组JSON schema，仍严格校验二坐标与范围', async () => {
  const { zodSchema } = await import('ai');
  const schema = zodSchema(KnowledgeNote.innerType()).jsonSchema;
  const raw = JSON.stringify(schema);
  assert.equal(raw.includes('"items":['), false);
  const { NoteElement } = await import('../src/jobs/knowledge-note-contract');
  assert.equal(NoteElement.safeParse({ kind: 'stroke', points: [[20, 70], [100, 100]] }).success, true);
  for (const point of [[1], [1, 2, 3], [-1, 100], [1, 2001]]) assert.equal(NoteElement.safeParse({ kind: 'stroke', points: [point, [100, 100]] }).success, false);
});

test('可辨识的小端点标记允许8像素以上，文字最小框与边界校验不放宽', async () => {
  const { NoteElement } = await import('../src/jobs/knowledge-note-contract');
  assert.equal(NoteElement.safeParse({ kind: 'shape', shape: 'ellipse', x: 30, y: 100, w: 14, h: 14 }).success, true);
  assert.equal(NoteElement.safeParse({ kind: 'shape', shape: 'ellipse', x: 30, y: 100, w: 4, h: 4 }).success, false);
  assert.equal(NoteElement.safeParse({ kind: 'text', text: '端点', x: 30, y: 100, w: 14, h: 14 }).success, false);
});

test('按实际字体测量混合标注，不为单行标签附加尾部行距；真溢出仍拒绝', async () => {
  const note = KnowledgeNote.parse(intervalNote);
  for (const [text, w, h, size] of [['f(−1)=6 最大值',260,36,26],['顶点(2,−3) 最小值',200,34,24],['x=−2',70,30,24]] as const)
    note.panels[0]!.elements.push({kind:'text',x:40,y:80,w,h,text,size,color:'ink',bold:false});
  const rendered = await renderKnowledgeNote(note);
  assert.ok(rendered.png.length > 20000);
  note.panels[0]!.elements.push({kind:'text',x:40,y:80,w:40,h:24,text:'真正超出的长标注不能裁掉',size:24,color:'ink',bold:false});
  await assert.rejects(renderKnowledgeNote(note), /空间不足/);
});

test('手记复用数学语义绘图，曲线和闭区间端点由程序计算，过小图拒绝', async () => {
  const note = KnowledgeNote.parse(intervalNote), panel = note.panels[0]!;
  panel.elements = [{ kind:'graphic', x:20,y:120,w:640,h:470,
    graphic:{kind:'quadratic',a:1,b:-4,c:1,bounds:{xMin:-2,xMax:4,yMin:-4,yMax:8},
      interval:{min:-1,max:3,leftClosed:true,rightClosed:true},revealValues:true,caption:'比较端点到对称轴距离'} },
    {kind:'text',x:40,y:70,w:400,h:40,text:'比较两端点到对称轴的距离',size:24,color:'ink',bold:false},
    {kind:'text',x:40,y:650,w:400,h:40,text:'闭区间两端点均包含在内',size:24,color:'ink',bold:false}];
  const rendered = await renderKnowledgeNote(note); assert.ok(rendered.png.length > 20000);
  (panel.elements[0] as Extract<typeof panel.elements[number],{kind:'graphic'}>).w = 300;
  await assert.rejects(renderKnowledgeNote(note), /区域过小/);
});
