import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { KnowledgeNote, normalizeNoteCandidate } from '../src/jobs/legacy-knowledge-note-contract';
import { renderKnowledgeNote, noteLines } from '../src/lib/legacy-knowledge-note-render';
import { intervalNote } from './fixtures/knowledge-note';
import inequalityNote from './fixtures/inequality-note-failed.json';

test('历史不等式稿契约有效，真实文字溢出给出诊断而非自动挪动或截字', async () => {
  assert.equal(KnowledgeNote.safeParse(inequalityNote).success, true, '建议留白和机械字数不是显示失败');
  // macOS PingFang and Linux Noto have different line metrics. Exercise an
  // unambiguous overflow instead of pinning a real draft to one machine's 65px.
  const overflowing = structuredClone(inequalityNote);
  const label = overflowing.panels[0]!.elements.find(e => e.kind === 'text')!;
  Object.assign(label, { w: 40, h: 24, text: '这段多行标注必须完整保留，不能静默裁掉或缩小。' });
  const before = JSON.stringify(overflowing);
  await assert.rejects(renderKnowledgeNote(overflowing as any), /标注空间不足.*需高度\d+，实际24/);
  assert.equal(JSON.stringify(overflowing), before);
});

test('兼容具体形状重复标签不改数学内容和坐标，冲突标签仍拒绝', () => {
  const aliased = structuredClone(intervalNote) as any;
  for (const panel of aliased.panels) for (const element of panel.elements) if (element.kind === 'shape') element.kind = element.shape;
  assert.equal(KnowledgeNote.safeParse(aliased).success, false);
  assert.deepEqual(KnowledgeNote.parse(normalizeNoteCandidate(aliased)), KnowledgeNote.parse(intervalNote));
  const conflict = { ...aliased, panels: [{ ...aliased.panels[0], elements: [{ kind: 'rect', shape: 'ellipse', x: 40, y: 100, w: 100, h: 100 }, ...aliased.panels[0].elements] }, ...aliased.panels.slice(1)] };
  assert.equal(KnowledgeNote.safeParse(normalizeNoteCandidate(conflict)).success, false);
});

test('历史坐标版手记保持图示与边界读取兼容，不作为新版必须有图的要求', () => {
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
  for (const [text, size] of [['f(−1)=6 最大值',26],['顶点(2,−3) 最小值',24],['x=−2',24]] as const) {
    // Fit exactly the current font's single line, without a trailing line gap.
    const measured = await sharp({ text: { text, font: `PingFang SC ${size}`, dpi: 72,
      rgba: true, spacing: Math.round(size * .4) } }).png().toBuffer({ resolveWithObject: true });
    note.panels[0]!.elements.push({kind:'text',x:40,y:80,w:Math.max(24,measured.info.width+2),
      h:Math.max(24,measured.info.height),text,size,color:'ink',bold:false});
  }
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
  assert.match(short.svg, /stroke-width="2.5"/, '知识关系画出真实连线，不强制带箭头');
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


test('符号知识关系可独立绘制，数值链缺操作的诊断指明实际分格而非脱离上下文的operations', async () => {
  const { KnowledgeNote: FlowNote } = await import('../src/jobs/knowledge-note-contract');
  const { renderKnowledgeNote: render } = await import('../src/lib/knowledge-note-render');
  const { flowNote } = await import('./fixtures/knowledge-note');
  const invalid = structuredClone(flowNote) as any;
  invalid.panels = [{ id: 'relation', title: '概念关系', meaning: '一般关系', span: 'full', frame: 'green', elements: [{ kind: 'graphic', graphic: {
    kind: 'operation_chain', caption: '图示', nodes: ['aₙ', 'aₙ₊₁', 'aₙ₊₂', '…', 'aₘ'].map(label => ({ label })),
    operations: [1,2,3].map(() => ({ operator: 'multiply', operand: 2 })),
  } }] }];
  const result = FlowNote.safeParse(invalid);
  assert.equal(result.success, false);
  if (!result.success) assert.deepEqual(result.error.issues[0]!.path, ['panels', 0, 'elements', 0, 'graphic', 'operations']);
  const valid = structuredClone(invalid);
  valid.panels[0].elements = [{ kind: 'relationship', direction: 'across', nodes: ['$a_n$', '$a_m$'],
    links: [{ from: 0, to: 1, label: '$\\times q^{m-n}$' }] }];
  const rendered = await render(FlowNote.parse(valid));
  assert.ok(rendered.png.length > 10000);
  assert.equal(FlowNote.parse(valid).panels[0]!.elements[0]!.kind, 'relationship');
});


test('知识手记可仅由文字和公式构成，无强制箭头或误区栏，长文自然撑高', async () => {
  const { KnowledgeNote: FlowNote } = await import('../src/jobs/knowledge-note-contract');
  const { renderKnowledgeNote: render } = await import('../src/lib/knowledge-note-render');
  const note = FlowNote.parse({ version: 2, title: '概念之间的联系', takeaway: '核心知识可以脱离具体题目使用。',
    panels: [{ id: 'concept', title: '适用条件', meaning: '说明成立前提', span: 'full', frame: 'green',
      elements: [{ kind: 'text', text: '先明确条件，再使用关系。' }, { kind: 'formula', latex: 'a+b=b+a' }] }] });
  assert.equal(note.pitfall, undefined);
  const short = await render(note);
  assert.ok(short.png.length > 10000);
  assert.doesNotMatch(short.svg, /marker-end=|易错提醒/);
  const long = await render({ ...note, panels: [{ ...note.panels[0], elements: [{ kind: 'text', text: '这里保留完整的知识说明。'.repeat(80) }] }] });
  assert.ok(long.height > short.height);
});

test('知识笔记拒绝行内公式JSON误转义，诊断保留内容路径，正确公式无需重写', async () => {
  const { KnowledgeNote: FlowNote } = await import('../src/jobs/knowledge-note-contract');
  const { flowNote } = await import('./fixtures/knowledge-note');
  const input = structuredClone(flowNote) as any;
  input.panels[0].elements = [{ kind: 'text', text: '条件 $a_1\neq 0$' }];
  const bad = FlowNote.safeParse(input);
  assert.equal(bad.success, false);
  if (!bad.success) assert.deepEqual(bad.error.issues[0]!.path, ['panels', 0, 'elements', 0, 'text']);
  input.panels[0].elements[0].text = String.raw`条件 $a_1\neq 0$`;
  assert.equal(FlowNote.safeParse(input).success, true);
});

test('分格按真实高度双栏展开，默认联系不加箭头，图示方向由模型指定', async () => {
  const { renderKnowledgeNote: render } = await import('../src/lib/knowledge-note-render');
  const { flowNote } = await import('./fixtures/knowledge-note');
  const input = structuredClone(flowNote) as any;
  input.panels = [
    { id: 'left', title: '概念', meaning: '概念', span: 'half', frame: 'green', elements: [{ kind: 'text', text: '完整解释。'.repeat(40) }] },
    { id: 'right', title: '性质', meaning: '性质', span: 'half', frame: 'open', elements: [{ kind: 'text', text: '简短性质。' }] },
    { id: 'third', title: '联系', meaning: '联系', span: 'half', frame: 'amber', elements: [{ kind: 'relationship', nodes: ['前提', '结论'], links: [{ from: 0, to: 1 }] }] },
  ];
  const plain = await render(input);
  assert.doesNotMatch(plain.svg, /marker-end=/);
  input.panels[2].elements[0].links[0].connector = 'arrow';
  assert.match((await render(input)).svg, /marker-end=/);
});

test('关系图误放graphic层可等价展开，保留全部公式与关系，不推断残缺或冲突字段', async () => {
  const { KnowledgeNote: FlowNote, normalizeNoteCandidate: normalize } = await import('../src/jobs/knowledge-note-contract');
  const { flowNote } = await import('./fixtures/knowledge-note');
  const raw = structuredClone(flowNote) as any;
  const relation = { kind: 'relationship', nodes: ['知识前提', '一般结论'], links: [{ from: 0, to: 1, label: '适用关系', connector: 'line' }] };
  raw.panels[0].elements = [{ kind: 'graphic', graphic: relation }];
  const snapshot = JSON.stringify(raw);
  const normalized = FlowNote.parse(normalize(raw));
  assert.equal(normalized.panels[0]!.elements[0]!.kind, 'relationship');
  assert.equal(JSON.stringify(raw), snapshot, '不改写已保留草稿');
  assert.deepEqual((normalized.panels[0]!.elements[0] as any).links, relation.links);
  raw.panels[0].elements[0].conflictingText = '不得丢弃';
  assert.equal(FlowNote.safeParse(normalize(raw)).success, false);
  delete raw.panels[0].elements[0].conflictingText;
  raw.panels[0].elements[0].graphic.links[0].to = 99;
  assert.equal(FlowNote.safeParse(normalize(raw)).success, false);
});
