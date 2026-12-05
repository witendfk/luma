import { z } from 'zod';
import { TeachingGraphic } from '@luma/shared';

const prose = z.string().trim().min(1).max(6000);
// Compatible endpoints reject tuple items arrays. Keep the same graph data
// with homogeneous pairs at the wire boundary; renderer validates semantics.
const graphicOptions = TeachingGraphic.innerType().options;
const wireGraphic = z.union([
  graphicOptions[0], graphicOptions[1],
  graphicOptions[2].omit({ edges: true }).extend({ edges: z.array(z.array(z.number().int().min(0).max(7)).length(2)).min(1).max(16) }),
  graphicOptions[3], graphicOptions[4],
]).transform(value => TeachingGraphic.parse(value));
export const NoteElement = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('text'), text: prose, emphasis: z.enum(['normal', 'key', 'caution']).default('normal') }).strict(),
  z.object({ kind: z.literal('formula'), latex: prose }).strict(),
  z.object({ kind: z.literal('graphic'), graphic: wireGraphic }).strict(),
  z.object({ kind: z.literal('relationship'), direction: z.enum(['across', 'down']).default('across'),
    nodes: z.array(prose).min(2).max(8), links: z.array(z.object({ from: z.number().int().min(0), to: z.number().int().min(0), label: z.string().max(500).optional() }).strict()).max(16),
  }).strict(),
]);
export const KnowledgeNoteDraft = z.object({
  version: z.literal(2), title: prose, takeaway: prose, pitfall: prose,
  panels: z.array(z.object({ id: z.string().min(1).max(80), title: prose, meaning: prose,
    span: z.enum(['full', 'half']).default('full'), frame: z.enum(['open', 'green', 'amber']).default('open'),
    elements: z.array(NoteElement).min(1).max(32),
  }).strict()).min(1).max(12),
}).strict();
export const KnowledgeNote = KnowledgeNoteDraft.superRefine((note, ctx) => {
  if (new Set(note.panels.map(p => p.id)).size !== note.panels.length) ctx.addIssue({ code: 'custom', message: '分格id须唯一' });
  note.panels.forEach((panel, p) => panel.elements.forEach((element, e) => {
    if (element.kind === 'relationship' && element.links.some(link => link.from >= element.nodes.length || link.to >= element.nodes.length || link.from === link.to)) {
      ctx.addIssue({ code: 'custom', path: ['panels', p, 'elements', e], message: '关系连线必须引用不同的已有节点' });
    }
  }));
});
export type KnowledgeNote = z.infer<typeof KnowledgeNote>;
export type NoteElement = z.infer<typeof NoteElement>;
export const normalizeNoteCandidate = (raw: unknown): unknown => raw;
export const KNOWLEDGE_NOTE_PROMPT = `你是知识可视化设计师。围绕来源中实际学懂的知识点生成一张分格视觉手记。内容、分格数量、每格主题、图文顺序及关系均由你根据知识决定，不套固定栏目、例题或回答。
先识别题目与多轮学习共同指向的知识主题，围绕该主题制作知识卡片；节点objective中的“会求/会解/会计算”是考察表述，不是卡片目录。卡片标题使用知识主题，正文讲清本次实际涉及的概念、性质、条件和相互联系。只总结有来源的知识，不把主题扩写成未学内容的百科全书。生成完成的一张知识卡，不在输出中反复自我修改或讨论制作方案。
手记是知识点的汇总与理解，不是某道题的答案、解题步骤复述或学生表现报告。先从来源抽象出概念、成立条件、知识之间的联系与为什么成立，再按该知识本身组织分格。哪种内容值得出现由你判断，不机械套固定章节；不要用“第1步代入、第2步计算、第3步得答案”的解题流程撑起整张手记。
具体题目与数值只是理解证据，需要时用简短例证说明概念，不能逐题复盘或把验证题答案铺成主体。困难和纠正应提炼为可迁移的辨析，不复述聊天，不写“你已掌握/建议卷面写完整”一类评价。标题概括知识本身，而非这道题如何解。
审美沿用米白底、墨绿线稿、赭黄强调、清晰分格、舒适留白与统一标题层级。通过span选择整行或半行分格；相邻半行格并列，其他按阅读顺序排列。
只提交内容与语义结构，不填写坐标、画布高度、文字框宽高或字号。程序按真实内容自动排版，不需要估计文字占多少像素。长解释自然换行，公式独立排版；不为塞进格子截断内容或缩字。
text解释知识，emphasis标记普通、重点或提醒。所有元素中的行内数学用$...$包住的LaTeX，独立推导用formula的裸LaTeX，不用普通斜杠文本冒充公式。relationship用你生成的节点与有明确含义的连线呈现概念联系，避免只是把计算步骤换成方框；程序布置节点。graphic只用于真实支持的数学图形。每个分格选择实际需要的元素，不凑图或机械装饰。
保留来源的变量、条件与数学含义，不新增未讲内容、未授权原题答案、虚构掌握率。误区须明确区分，讲过与独立掌握分清。只通过submitKnowledgeNote提交完整JSON。`;
