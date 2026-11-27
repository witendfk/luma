import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { KnowledgeNote } from '../src/jobs/knowledge-note-contract';
import { renderKnowledgeNote, noteLines } from '../src/lib/knowledge-note-render';
import { intervalNote } from './fixtures/knowledge-note';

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
