import { z } from 'zod';

/** 模型负责内容，应用负责排版；禁止把工具 JSON 当成正文。 */
export const TeachingReply = z.array(z.object({
  type: z.enum(['paragraph', 'heading', 'formula']),
  text: z.string().trim().min(1).max(2000),
}).strict()).min(1).max(32).superRefine((blocks, ctx) => {
  if (blocks.reduce((n, b) => n + b.text.length, 0) > 12000) ctx.addIssue({ code: 'custom', message: '回复过长' });
  blocks.forEach((block, i) => {
    if (block.type === 'heading' && block.text.length > 160) ctx.addIssue({ code: 'custom', path: [i, 'text'], message: '标题过长' });
    if (block.type === 'formula' && (block.text.length > 1500 || /\$|\\[\[\]()]/.test(block.text))) ctx.addIssue({ code: 'custom', path: [i, 'text'], message: '公式使用不带定界符的LaTeX' });
  });
});
export type TeachingReply = z.infer<typeof TeachingReply>;
/** Explicit display-math labels from text-mode providers are presentation, never a calculation. */
export function normalizeMathPresentation(text: string): string {
  return text.replace(/^formula:[ \t]*([^\n]+)$/gm, (_line, formula: string) => `$$${formula.trim()}$$`);
}
/** 文本投影供历史检索/上下文和流式预览使用，展示优先采用结构化内容。 */
export function teachingReplyText(blocks: TeachingReply): string {
  return blocks.map((block) => block.type === 'formula' ? `$$${block.text}$$` : block.type === 'heading' ? `### ${block.text}` : block.text).join('\n\n');
}

const coordinate = z.number().finite().min(-10000).max(10000);
const chainNumber = coordinate.refine((n) => String(n).length <= 12, '操作链数值过长，请选择可清晰标注的数值');
const bounds = z.object({ xMin: coordinate, xMax: coordinate, yMin: coordinate, yMax: coordinate })
  .refine((b) => b.xMax - b.xMin >= .1 && b.yMax - b.yMin >= .1, '绘图范围无效');
export const TeachingGraphic = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('quadratic'), a: z.number().finite().min(-1000).max(1000).refine((n) => Math.abs(n) >= .001), b: coordinate, c: coordinate,
    bounds, caption: z.string().min(1).max(300), revealValues: z.boolean().default(false),
    xLabel: z.string().trim().min(1).max(12).optional(), yLabel: z.string().trim().min(1).max(12).optional(),
    interval: z.object({ min: coordinate, max: coordinate, leftClosed: z.boolean(), rightClosed: z.boolean() }).refine((v) => v.min < v.max, '区间左端必须小于右端').optional() }),
  z.object({ kind: z.literal('square_area'), caption: z.string().trim().min(1).max(300),
    aLabel: z.string().regex(/^[a-zA-Z]$/).default('a'), bLabel: z.string().regex(/^[a-zA-Z]$/).default('b'),
    aSize: z.number().min(1).max(5).default(2), bSize: z.number().min(1).max(5).default(1) }).strict(),
  z.object({ kind: z.literal('geometry'), caption: z.string().min(1).max(300),
    points: z.array(z.object({ x: coordinate, y: coordinate, label: z.string().min(1).max(24) })).min(2).max(8),
    edges: z.array(z.tuple([z.number().int().min(0).max(7), z.number().int().min(0).max(7)])).min(1).max(16),
  }),
  z.object({ kind: z.literal('mapping'), caption: z.string().min(1).max(300),
    inputLabel: z.string().trim().min(1).max(12).default('输入 x'),
    outputLabel: z.string().trim().min(1).max(12).default('输出 y'),
    pairs: z.array(z.object({ input: coordinate, output: coordinate }).strict()).min(2).max(8)
      .superRefine((pairs, ctx) => {
        if (new Set(pairs.map((p) => p.input)).size !== pairs.length) ctx.addIssue({ code: 'custom', message: '函数映射的输入不能重复；不同输入可以对应同一输出' });
      }),
  }),
  z.object({ kind: z.literal('operation_chain'), caption: z.string().trim().min(1).max(300),
    nodes: z.array(z.object({
      label: z.string().trim().min(1).max(12).refine((s) => !/[\\${}\r\n]/.test(s), '节点使用简短纯文本或Unicode下标，不写LaTeX'),
      value: chainNumber.optional(),
    }).strict()).min(2).max(8),
    operations: z.array(z.object({ operator: z.enum(['add', 'subtract', 'multiply', 'divide']), operand: chainNumber }).strict()).min(1).max(7),
  }).strict(),
]).superRefine((g, ctx) => {
  if (g.kind !== 'operation_chain') return;
  if (g.operations.length !== g.nodes.length - 1) ctx.addIssue({ code: 'custom', path: ['operations'], message: '相邻节点之间恰好一次操作，操作数必须等于节点数减一' });
  if (new Set(g.nodes.map((n) => n.label)).size !== g.nodes.length) ctx.addIssue({ code: 'custom', path: ['nodes'], message: '节点标签不能重复，须能逐项引用' });
  let expected = g.nodes[0]?.value;
  for (const [i, op] of g.operations.entries()) {
    if (op.operator === 'divide' && op.operand === 0) {
      ctx.addIssue({ code: 'custom', path: ['operations', i, 'operand'], message: '不能除以零' }); expected = undefined; continue;
    }
    if (expected !== undefined) {
      expected = op.operator === 'add' ? expected + op.operand : op.operator === 'subtract' ? expected - op.operand : op.operator === 'multiply' ? expected * op.operand : expected / op.operand;
      if (!Number.isFinite(expected)) { ctx.addIssue({ code: 'custom', path: ['operations', i], message: '操作结果必须为有限数值' }); expected = undefined; }
    }
    const shown = g.nodes[i + 1]?.value;
    if (expected !== undefined && shown !== undefined && Math.abs(expected - shown) > 1e-9 * Math.max(1, Math.abs(expected), Math.abs(shown))) {
      ctx.addIssue({ code: 'custom', path: ['nodes', i + 1, 'value'], message: '节点数值与前序操作结果不一致' });
    }
    if (expected === undefined) expected = shown;
  }
});
export type TeachingGraphic = z.infer<typeof TeachingGraphic>;

export const Diagram = z.object({
  title: z.string().trim().min(1).max(160),
  graphic: TeachingGraphic.optional(),
  /** 服务端受控绘制结果，仅供显示；模型输出不能指定地址。 */
  figure: z.string().optional(),
  figureError: z.string().optional(),
  steps: z.array(z.object({
    label: z.string().trim().min(1).max(80),
    detail: z.string().trim().min(1).max(500),
    formula: z.string().trim().max(500).optional(),
  })).min(2).max(5),
  takeaway: z.string().trim().min(1).max(300).optional(),
});
export type Diagram = z.infer<typeof Diagram>;

export const Lesson = z.object({
  title: z.string().trim().min(1).max(160),
  sections: z.array(z.object({ id: z.string().regex(/^[a-zA-Z0-9_-]{1,50}$/), heading: z.string().min(1).max(160), body: z.string().min(1).max(5000) })).min(2).max(6),
  // A lesson may need several views, but one diagram per section keeps mobile reading order clear.
  diagrams: z.array(z.object({ sectionId: z.string(), content: Diagram })).min(1).max(3),
}).superRefine((value, ctx) => {
  const ids = new Set(value.sections.map((s) => s.id));
  const diagramSections = new Set(value.diagrams.map((i) => i.sectionId));
  if (ids.size !== value.sections.length || value.diagrams.some((i) => !ids.has(i.sectionId)) || diagramSections.size !== value.diagrams.length) {
    ctx.addIssue({ code: 'custom', message: '章节或图解引用无效：每节最多一幅图，且必须引用现有章节' });
  }
});
export type Lesson = z.infer<typeof Lesson>;
export interface RichNode { name?: string; type?: string; text?: string; attrs?: Record<string, string>; children?: RichNode[] }
export interface ContentBlock { kind: 'text' | 'formula'; nodes?: RichNode[]; src?: string; width?: number; height?: number; fallback?: string; failed?: boolean }
export interface LessonView {
  id: string; type: 'lesson'; version: number; publishStatus: string; subjectId: string; subjectRevisionId: string;
  subject: { text: string; tags: string[]; confirmed: boolean }; content: { lesson: Lesson };
}
