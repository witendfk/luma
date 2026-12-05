import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { KnowledgeNote, normalizeNoteCandidate } from '../src/jobs/legacy-knowledge-note-contract';
import { renderKnowledgeNote, noteLines } from '../src/lib/legacy-knowledge-note-render';
import { intervalNote } from './fixtures/knowledge-note';
import inequalityNote from './fixtures/inequality-note-failed.json';

test('真实不等式稿保留模型布局，实际文字溢出给出诊断而非自动挪动或截字', async () => {
  const before = JSON.stringify(inequalityNote);
  assert.equal(KnowledgeNote.safeParse(inequalityNote).success, true, '建议留白和机械字数不是显示失败');
  await assert.rejects(renderKnowledgeNote(inequalityNote as any), /标注空间不足.*需高度65，实际46/);
  assert.equal(JSON.stringify(inequalityNote), before);
});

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
  const { NoteElement } = await import('../src/jobs/legacy-knowledge-note-contract');
  assert.equal(NoteElement.safeParse({ kind: 'stroke', points: [[20, 70], [100, 100]] }).success, true);
  for (const point of [[1], [1, 2, 3], [-1, 100], [1, 2001]]) assert.equal(NoteElement.safeParse({ kind: 'stroke', points: [point, [100, 100]] }).success, false);
});

test('可辨识的小端点标记允许8像素以上，文字最小框与边界校验不放宽', async () => {
  const { NoteElement } = await import('../src/jobs/legacy-knowledge-note-contract');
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

test('分格风格覆盖不同知识关系，模型布局与文字公式渲染前后不被程序改写', async () => {
  const examples = [
    ['函数奇偶性', 'f(-x)=-f(x)', '代入相反数后，比较函数值的对应关系。'],
    ['三角恒等式', '\\sin^2 x+\\cos^2 x=1', '同一角度的正弦平方与余弦平方之和为一。'],
    ['概率与互补事件', 'P(A)+P(\\overline A)=1', '互补事件包含全部可能且不能同时发生。'],
    ['基本不等式', 'a+b\\ge 2\\sqrt{ab}', '正数两项用基本不等式比较，注意等号条件。'],
  ];
  for (const [title, latex, text] of examples) {
    const note = KnowledgeNote.parse(intervalNote);
    note.title = title!;
    note.panels = note.panels.slice(0, 2);
    note.panels[0]!.elements = [
      {kind:'shape',shape:'ellipse',x:40,y:100,w:140,h:80,color:'green',fill:'sage',dashed:false},
      {kind:'shape',shape:'ellipse',x:570,y:100,w:140,h:80,color:'amber',fill:'sand',dashed:false},
      {kind:'stroke',points:[[185,140],[560,140]],color:'green',arrow:true,dashed:false},
      {kind:'formula',x:80,y:250,w:620,h:90,latex:latex!},
      {kind:'text',x:40,y:390,w:710,h:100,text:text!,size:28,color:'ink',bold:false},
    ];
    const snapshot = JSON.stringify(note);
    const rendered = await renderKnowledgeNote(note);
    assert.ok(rendered.png.length > 10000, title);
    assert.equal(JSON.stringify(note), snapshot, title);
    assert.ok(rendered.svg.includes(title!));
  }
});


test('新版分格手记按内容自然撑开，不要求模型填写文字框或画布高度', async () => {
  const { KnowledgeNote: FlowNote } = await import('../src/jobs/knowledge-note-contract');
  const { renderKnowledgeNote: render } = await import('../src/lib/knowledge-note-render');
  const { flowNote } = await import('./fixtures/knowledge-note');
  const note = FlowNote.parse(flowNote);
  const short = await render(note);
  assert.match(short.svg, /marker-end="url\(#relation-arrow\)"/, '知识关系画出真实连线');
  note.panels[1]!.elements.push({ kind: 'text', text: '这是模型生成的完整说明，必须保留并自然换行。'.repeat(35), emphasis: 'normal' });
  const snapshot = JSON.stringify(note), long = await render(note);
  assert.ok(long.height > short.height, '内容增长时版面随内容增高');
  assert.equal(JSON.stringify(note), snapshot, '不修改模型内容');
  assert.ok(long.svg.includes('这是模型生成的完整说明'));
  assert.equal((await sharp(long.png).metadata()).height, long.height);
});

test('手记中概念说明和关系节点的行内公式也进行数学排版', async () => {
  const { renderKnowledgeNote: render } = await import('../src/lib/knowledge-note-render');
  const { flowNote } = await import('./fixtures/knowledge-note');
  const input = structuredClone(flowNote) as any;
  input.takeaway = '当 $a>0$、$b>0$ 时比较 $a+b$ 与 $2\\sqrt{ab}$。';
  input.panels[0].elements[0].nodes = ['正数 $a$ 与 $b$', '比较 $a+b$'];
  const rendered = await render(input);
  assert.ok(rendered.png.length > 10000);
  assert.ok((rendered.svg.match(/data:image\/png;base64/g) ?? []).length > 8);
});

test('新手记协议没有坐标、字号或画布尺寸；图文关系保留跨知识点内容', async () => {
  const { KnowledgeNote: FlowNote } = await import('../src/jobs/knowledge-note-contract');
  const { renderKnowledgeNote: render } = await import('../src/lib/knowledge-note-render');
  const { flowNote } = await import('./fixtures/knowledge-note');
  const { zodSchema } = await import('ai');
  const schema = JSON.stringify(zodSchema(FlowNote.innerType()).jsonSchema);
  assert.doesNotMatch(schema, /"(?:width|height|size|w|h)":/);
  assert.equal(schema.includes('"items":['), false, '兼容接口不接收tuple形式的items数组');
  for (const [title, latex] of [['奇偶性','f(-x)=-f(x)'],['互补事件','P(A)+P(\\overline A)=1'],['三角恒等式','\\sin^2x+\\cos^2x=1']]) {
    const note = FlowNote.parse({...flowNote,title});
    note.panels[1]!.elements = [{kind:'formula',latex:latex!}];
    const result = await render(note);
    assert.ok(result.png.length > 10000);
    assert.ok(result.svg.includes(title!));
  }
});
