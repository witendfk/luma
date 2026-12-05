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
export const KnowledgeNote = z.object({
  version: z.literal(1), width: z.number().int().min(1200).max(1600), height: z.number().int().min(1000).max(2000),
  title: z.string().trim().min(1).max(26), takeaway: z.string().trim().min(1).max(68),
  panels: z.array(z.object({ id: z.string().regex(/^[a-z][a-z0-9_-]{0,24}$/), ...Box,
    title: z.string().trim().min(1).max(18), meaning: z.string().trim().min(4).max(240),
    frame: z.enum(['open', 'green', 'amber']).default('open'),
    elements: z.array(NoteElement).min(3).max(42),
  }).strict()).min(2).max(4),
  pitfall: z.string().trim().min(1).max(64),
}).strict().superRefine((note, ctx) => {
  const issue = (message: string) => ctx.addIssue({ code: 'custom', message });
  if (new Set(note.panels.map((p) => p.id)).size !== note.panels.length) issue('分区id必须唯一');
  let count = 0;
  for (const [i, panel] of note.panels.entries()) {
    if (panel.x < 40 || panel.y < 230 || panel.x + panel.w > note.width - 40 || panel.y + panel.h > note.height - 125) issue(`${panel.id}分区越出正文范围：左右留40、顶部230、底部125`);
    if (panel.w < 280 || panel.h < 220) issue(`${panel.id}分区过小`);
    for (const previous of note.panels.slice(0, i)) if (panel.x < previous.x + previous.w + 16 && panel.x + panel.w + 16 > previous.x && panel.y < previous.y + previous.h + 16 && panel.y + panel.h + 16 > previous.y) issue(`${panel.id}分区与${previous.id}重叠或间距小于16`);
    const drawing = panel.elements.filter((e) => ['shape', 'stroke', 'icon', 'graphic'].includes(e.kind));
    if (drawing.length < 2 && !drawing.some((e) => e.kind === 'graphic')) issue(`${panel.id}必须有承担知识表达的图形关系，不能只有文字/公式`);
    for (const e of panel.elements) {
      if (e.kind === 'stroke') {
        if (e.points.some(([x, y]) => x < 20 || y < 65 || x > panel.w - 20 || y > panel.h - 20)) issue(`${panel.id}线条超出分区内安全范围`);
      } else if (e.x < 20 || e.y < 65 || e.x + e.w > panel.w - 20 || e.y + e.h > panel.h - 20) issue(`${panel.id}元素越出分区：元素局部坐标x>=20,y>=65，距右下至少20`);
      if (e.kind === 'text' && /[\\$]|<\/?[a-z][^>]*>/i.test(e.text)) issue('text只使用纯文字/Unicode；LaTeX放formula元素，不输出HTML');
    }
    count += panel.elements.length;
  }
  if (count > 110) issue('整张手记最多110个元素，优先精炼而非堆叠');
});
export type KnowledgeNote = z.infer<typeof KnowledgeNote>;

export const KNOWLEDGE_NOTE_PROMPT = `你是知识可视化设计师。围绕来源中实际学懂的知识点组织一张可阅读的视觉手记，用图形、关系、公式与必要注释解释原理，不把教学原文截图或通用装饰当作图解。
根据知识关系决定构图、分区用途、大小和阅读顺序，不套固定栏目、坐标模板或无关公式。视觉风格沿用米白底、墨绿线稿和赭黄强调；每区图形应承担解释作用，颜色不能是唯一线索。
只使用来源支持的关系，不添加原题答案、未教内容或掌握率。错误示意须明确标为误区；变量、条件与图文一致。
通过submitKnowledgeNote提交符合工具schema的完整JSON。画布与分区数量遵守schema；主标题、takeaway和页脚由程序绘制，不在elements重复。
布局约束：分区左右距画布至少40、顶部至少230、底部至少125，分区间隔至少16；元素使用分区相对坐标，x至少20、y至少65，右下距分区边至少20。每区至少3个元素，包含至少2项实际图形；一个graphic可以独立承担图形表达。全图不超过110元素。
text采用24至48字号，尺寸应容纳实际文字，预留换行与行距，不依赖缩字或裁字。formula只填来源中的实际LaTeX公式，并留足排版尺寸。shape、stroke、icon用于确有意义的对象和关系，不填随机图标。
kind只能填写text、formula、shape、stroke、icon、graphic；具体矩形/椭圆填shape字段，不把rect或ellipse当作kind。含数值的数轴必须统一尺度，刻度与区间、端点位置一致，不能随意摆放数值标签；比较关系的每条连线必须准确连接被比较的两个量，不让图示暗示错误关系。若不能可靠画出数轴，改用无尺度的成对关系示意，并明确是配对示意。
精确二次函数图使用graphic语义图元并给出实际系数、区间与视窗，由程序绘制曲线、坐标轴与端点；不以自由折线冒充曲线。graphic保持640:470比例且至少640宽。未支持的曲线改用准确的关系示意；示意位置不能暗示不存在的数量关系，开闭端点遵守来源。
提交前检查科学关系、来源一致性、可读性和边界。`;
