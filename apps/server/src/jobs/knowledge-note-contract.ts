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

export const KNOWLEDGE_NOTE_PROMPT = `你同时是知识可视化设计师和教学插画作者。最终产物是完整的知识点手记，不是讲义截图、文字卡片、公式列表或通用流程图。
围绕实际学懂的一个知识点，用视觉比喻/示意关系作为主体，标题、图形、箭头、少量注释、易错对比共同讲清原理。参考手绘信息图：米白纸、墨绿线稿、赭黄强调、自由而清晰的分区构图。每区的图应独立承担解释功能，不用随机图标充数。不要每个点都套同一种方框。
由你决定画面构图、分区大小和位置、横纵组合；优先主图区占约一半以上，辅助对比/迁移/误区在侧边或下方。允许宽幅或竖幅，留白充足。一个画面一次讲清，不重复大段教学原文。数学原理/变量/间隔/指向/公式及限定条件必须准确；只画来源支持的关系，禁止新编原题答案、未教内容、掌握率。错误示意明确标注为误区。
输出严格JSON（不是SVG/HTML/URL）：
{"version":1,"width":1440,"height":1200,"title":"26字以内","takeaway":"68字以内的一句话本质","panels":[{"id":"main","x":40,"y":240,"w":820,"h":780,"title":"18字以内","meaning":"这一区的图如何解释本次知识","frame":"open|green|amber","elements":[...]}],"pitfall":"64字以内"}
2至4个分区。所有坐标为像素；分区须左右距画布40、y>=230、底部留125，各分区间隔>=16，不能重叠。元素坐标相对分区左上，须x>=20,y>=65，元素右下距分区边至少20；分区标题由程序放在顶部。整张最多110元素，每区至少两项实际图形。不要绘制主标题/结论/页脚，程序会绘制。
一种合法布局参考（可按内容自行调整）：1440×1200画布，主区x=40,y=240,w=820,h=800；右上区x=880,y=240,w=520,h=350；右下区x=880,y=612,w=520,h=428。每区图元均使用相对坐标，不把画布坐标再次填入元素。最少2区，每区至少3元素且至少2个shape/stroke/icon，文字不能溢出分区。
元素类型（多余字段禁止；颜色仅ink/green/amber/muted/paper/sage/sand）：
text: {"kind":"text","x":20,"y":65,"w":300,"h":100,"text":"简短标注","size":28,"color":"ink","bold":false}。文字自动换行，字号24至48，每行中文约w/size字，h至少(行数*size*1.45)，不要依赖缩小字体。标签和说明各自留足空间，线不能穿过文字。
formula: {"kind":"formula","x":20,"y":180,"w":400,"h":70,"latex":"a_n=a_1+(n-1)d"}，程序MathJax排版，留足高度。
shape: {"kind":"shape","x":80,"y":100,"w":80,"h":80,"shape":"rect|ellipse","color":"green","fill":"paper","dashed":false}。
stroke: {"kind":"stroke","points":[[100,200],[300,200]],"color":"green","arrow":true,"dashed":false}，折线可多点，用于连接、趋势、括号与自定义线稿。准确表现关系，不以粗略折线冒充精确函数曲线。
icon: {"kind":"icon","x":80,"y":80,"w":100,"h":100,"name":"station|flag|lightbulb|warning|pencil|eye|book|student|steps","color":"green"}，程序提供手绘线稿。图标仅在能表达当前知识比喻时使用；可组合shape/stroke画自定义对象。
graphic: {"kind":"graphic","x":20,"y":120,"w":640,"h":470,"graphic":{"kind":"quadratic","a":1,"b":-4,"c":1,"bounds":{"xMin":-2,"xMax":4,"yMin":-4,"yMax":8},"interval":{"min":-1,"max":3,"leftClosed":true,"rightClosed":true},"revealValues":true,"caption":"比较端点到对称轴的距离"}}。二次函数曲线必须用此语义图元，由程序按系数计算曲线、顶点、坐标轴、端点；禁止用stroke粗略折线冒充函数图。其他函数改用正确的关系示意，不画不支持的曲线。视窗包含原点、顶点及区间端点并留白，不等于定义域。graphic保持640:470比例，至少640宽；一项graphic可独立承担分区图形表达。自由线稿用于距离箭头和关系示意；示意图也必须保持闭区间端点实心、开区间空心，不混淆坐标轴与数轴。
将完整JSON对象通过submitKnowledgeNote提交。正文短、图形大、关系清晰，严禁用几段文字加图标冒充视觉手记。`;
