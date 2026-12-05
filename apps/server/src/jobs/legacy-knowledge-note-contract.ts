import { z } from 'zod';
import { TeachingGraphic } from '@luma/shared';

const Color = z.enum(['ink', 'green', 'amber', 'muted', 'paper', 'sage', 'sand']);
const Coord = z.number().finite().min(0).max(2000);
// Homogeneous array schema is supported by OpenAI-compatible tool endpoints;
// tuple schemas emit an items array that some providers reject before generation.
const Point = z.array(Coord).length(2).transform((value): [number, number] => [value[0]!, value[1]!]);
const Box = { x: Coord, y: Coord, w: z.number().min(20).max(1600), h: z.number().min(20).max(2000) };
const Text = z.object({ kind: z.literal('text'), ...Box, text: z.string().trim().min(1).max(180),
  size: z.number().int().min(24).max(48).default(28), color: Color.default('ink'), bold: z.boolean().default(false) }).strict();
const Formula = z.object({ kind: z.literal('formula'), ...Box, latex: z.string().trim().min(1).max(260) }).strict();
const Shape = z.object({ kind: z.literal('shape'), ...Box,
  w: z.number().min(8).max(1600), h: z.number().min(8).max(2000), shape: z.enum(['rect', 'ellipse']),
  color: Color.default('green'), fill: Color.default('paper'), dashed: z.boolean().default(false) }).strict();
const Stroke = z.object({ kind: z.literal('stroke'), points: z.array(Point).min(2).max(32),
  color: Color.default('ink'), arrow: z.boolean().default(false), dashed: z.boolean().default(false) }).strict();
const Icon = z.object({ kind: z.literal('icon'), ...Box, name: z.enum(['station', 'flag', 'lightbulb', 'warning', 'pencil', 'eye', 'book', 'student', 'steps']), color: Color.default('green') }).strict();
const Graphic = z.object({ kind: z.literal('graphic'), ...Box, graphic: TeachingGraphic.innerType().options[0] }).strict();
export const NoteElement = z.discriminatedUnion('kind', [Text, Formula, Shape, Stroke, Icon, Graphic]);
export type NoteElement = z.infer<typeof NoteElement>;
/** Some compatible providers put the concrete shape in both tags. Preserve geometry; reject conflicting tags normally. */
export function normalizeNoteCandidate(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || !Array.isArray((raw as any).panels)) return raw;
  return { ...raw, panels: (raw as any).panels.map((panel: any) => !Array.isArray(panel?.elements) ? panel : ({ ...panel,
    elements: panel.elements.map((element: any) => element && ['rect', 'ellipse'].includes(element.kind)
      && element.shape === element.kind ? { ...element, kind: 'shape' } : element),
  })) };
}
export const KnowledgeNoteDraft = z.object({
  version: z.literal(1), width: z.number().int().min(1200).max(1600), height: z.number().int().min(1000).max(2000),
  title: z.string().trim().min(1).max(26), takeaway: z.string().trim().min(1).max(68),
  panels: z.array(z.object({ id: z.string().regex(/^[a-z][a-z0-9_-]{0,24}$/), ...Box,
    title: z.string().trim().min(1).max(18), meaning: z.string().trim().min(4).max(240),
    frame: z.enum(['open', 'green', 'amber']).default('open'),
    elements: z.array(NoteElement).min(3).max(42),
  }).strict()).min(2).max(6),
  pitfall: z.string().trim().min(1).max(240),
}).strict();
export const KnowledgeNote = KnowledgeNoteDraft.superRefine((note, ctx) => {
  const issue = (message: string, path: (string | number)[] = []) => ctx.addIssue({ code: 'custom', message, path });
  if (new Set(note.panels.map((p) => p.id)).size !== note.panels.length) issue('分区id必须唯一');
  let count = 0;
  for (const [i, panel] of note.panels.entries()) {
    if (panel.x < 40 || panel.y < 230 || panel.x + panel.w > note.width - 40 || panel.y + panel.h > note.height - 125) issue(`${panel.id}分区越出正文范围：左右留40、顶部230、底部125`);
    if (panel.w < 280 || panel.h < 220) issue(`${panel.id}分区过小`);
    for (const previous of note.panels.slice(0, i)) if (panel.x < previous.x + previous.w + 16 && panel.x + panel.w + 16 > previous.x && panel.y < previous.y + previous.h + 16 && panel.y + panel.h + 16 > previous.y) issue(`${panel.id}分区与${previous.id}重叠或间距小于16`);
    const drawing = panel.elements.filter((e) => ['shape', 'stroke', 'icon', 'graphic'].includes(e.kind));
    if (drawing.length < 1) issue(`${panel.id}必须有承担知识表达的图形关系，不能只有文字/公式`);
    for (const [elementIndex, e] of panel.elements.entries()) {
      if (e.kind === 'stroke') {
        if (e.points.some(([x, y]) => x < 2 || y < 60 || x > panel.w - 2 || y > panel.h - 2)) issue(`${panel.id}线条实际越出分区或遮挡标题；请由模型调整位置`, ['panels', i, 'elements', elementIndex]);
      } else if (e.x < 2 || e.y < 60 || e.x + e.w > panel.w - 2 || e.y + e.h > panel.h - 2) issue(`${panel.id}元素实际越出分区或遮挡标题：边界[2,60,${panel.w - 2},${panel.h - 2}]，元素[${e.x},${e.y},${e.w},${e.h}]；请由模型调整布局`, ['panels', i, 'elements', elementIndex]);
      if (e.kind === 'text' && /[\\$]|<\/?[a-z][^>]*>/i.test(e.text)) issue('text只使用纯文字/Unicode；LaTeX放formula元素，不输出HTML');
    }
    count += panel.elements.length;
  }
  if (count > 110) issue('整张手记最多110个元素，优先精炼而非堆叠');
});
export type KnowledgeNote = z.infer<typeof KnowledgeNote>;
