import { z } from 'zod';
import { TeachingGraphic } from '@luma/shared';

const prose = z.string().trim().min(1).max(6000).superRefine((text, ctx) => {
  const controls = [...text].some(char => {
    const code = char.charCodeAt(0);
    return code < 32 && ![9, 10, 13].includes(code);
  });
  const brokenInline = [...text.matchAll(/\$([^$]*)\$/g)].some(match => /[\n\r\t]/.test(match[1]!));
  if (controls || brokenInline) ctx.addIssue({ code: 'custom',
    message: '公式含被JSON误转义的换行、制表或控制字符；正确转义LaTeX反斜杠，行内公式不要跨行，不改数学内容。' });
});
// Compatible endpoints reject tuple items arrays. Keep the same graph data
// with homogeneous pairs at the wire boundary; renderer validates semantics.
const graphicOptions = TeachingGraphic.innerType().options;
const wireGraphic = z.union([
  graphicOptions[0], graphicOptions[1],
  graphicOptions[2].omit({ edges: true }).extend({ edges: z.array(z.array(z.number().int().min(0).max(7)).length(2)).min(1).max(16) }),
  graphicOptions[3], graphicOptions[4],
]).transform((value, ctx) => {
  const result = TeachingGraphic.safeParse(value);
  if (result.success) return result.data;
  // Forward diagnostics through the enclosing panel/element path for a targeted repair.
  for (const issue of result.error.issues) ctx.addIssue(issue);
  return z.NEVER;
});
export const NoteElement = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('text'), text: prose, emphasis: z.enum(['normal', 'key', 'caution']).default('normal') }).strict(),
  z.object({ kind: z.literal('formula'), latex: prose }).strict(),
  z.object({ kind: z.literal('graphic'), graphic: wireGraphic.describe('仅支持五类TeachingGraphic。relationship是与text/formula/graphic平级的元素，不能放在graphic.kind中。operation_chain每对相邻节点须有一次数值操作，operations数=nodes数−1；符号一般关系使用平级relationship，不用具体operand冒充变量。') }).strict(),
  z.object({ kind: z.literal('relationship'), direction: z.enum(['across', 'down']).default('across'),
    nodes: z.array(prose).min(2).max(8), links: z.array(z.object({ from: z.number().int().min(0), to: z.number().int().min(0), label: z.string().max(500).optional(),
      connector: z.enum(['arrow', 'line', 'none']).default('line').describe('有方向或推导含义才用arrow；一般联系用line，对比可用none，程序不自动添加箭头。'),
    }).strict()).max(16),
  }).strict(),
]);
export const KnowledgeNoteDraft = z.object({
  version: z.literal(2), title: prose, takeaway: prose, pitfall: prose.optional().describe('仅有必要且不与正文重复时提供简短提醒；可省略，不强制凑误区'),
  panels: z.array(z.object({ id: z.string().min(1).max(80), title: prose, meaning: prose,
    span: z.enum(['full', 'half']).default('full'), frame: z.enum(['open', 'green', 'amber']).default('open'),
    elements: z.array(NoteElement).min(1).max(32).describe('优先简洁文字与必要公式；图形和关系图均为可选，分格无需有图'),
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
export function normalizeNoteCandidate(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const note = raw as Record<string, unknown>;
  if (!Array.isArray(note.panels)) return raw;
  return { ...note, panels: note.panels.map(panel => {
    if (!panel || typeof panel !== 'object' || !Array.isArray(panel.elements)) return panel;
    return { ...panel, elements: panel.elements.map((element: unknown) => {
      if (!element || typeof element !== 'object' || Array.isArray(element)) return element;
      const wrapped = element as Record<string, unknown>;
      // This is only an equivalent container spelling. Never infer missing
      // nodes/links, change formulas, or discard conflicting sibling fields.
      if (wrapped.kind !== 'graphic' || Object.keys(wrapped).some(key => !['kind', 'graphic'].includes(key))) return element;
      const nested = wrapped.graphic as { kind?: string } | null;
      if (nested?.kind !== 'relationship') return element;
      const relationship = NoteElement.safeParse(nested);
      return relationship.success ? relationship.data : element;
    }) };
  }) };
}
/** Increment when the meaning of the delivered card changes; old artifacts remain historical. */
export const KNOWLEDGE_NOTE_POLICY_VERSION = 'knowledge-note-editorial-v4';
export const KNOWLEDGE_NOTE_PROMPT = `你是知识可视化设计师。交付一张能够脱离原题使用的知识卡片，主题来自题目实际考点和本次学习范围。内容、分格数量、每格主题、组织顺序和内容形式由你按知识决定，不能套固定栏目、例题、题型脚本或回答模板。
先把题目、讲解和个人纠错抽象为知识，再设计卡片。学习范围不是求解任务列表，考察目标中的“会求、会解、会计算”不是分格目录；个人经历只帮助选择解释重点。用知识主题命名，用一般表述组织主体；主体用精炼文字和必要公式解释知识；有解释价值时才用示意图，不能默认以原题数值作主图。
通用验收标准：拿掉原题的具体数值和学生作答经历，主要内容仍然成立、完整可理解，并能帮助处理同知识点的其他问题。卡片应讲清这个知识的含义及必要前提、为什么成立、与相关概念的联系及有价值的辨析；按实际知识选择，不强制每项独占一格，不凑齐固定章节。必要的概念解释、符号条件和一般化推理可以补明，但不得扩展整章、引入无关知识或泄露未授权答案。
例证只能辅助说明一个知识关系。不要把原题解答、练习回推、验算或不同数值变式拆成多格，不用“短例证、迁移、检验”等名称掩盖完整解题过程。误区写成一般辨析，不重复原题数字，不叙述学生如何答错、纠正或掌握。不输出学生表现报告。
审美定位：安静、清晰、有层次的知识笔记。保留米白纸感底色、墨绿标题、深色正文、少量赭黄重点及轻分格。阅读顺序是主题标题、简短核心概括、按知识组织的内容分格；同一结论只解释一次，首段、正文和提醒不重复堆叠。
视觉参考是结构清楚的分格知识手记：大标题与简短概括建立主题，大小分格形成疏密变化，短标题、公式、对比和必要的小图自然配合。绿色细线框用于主要内容，赭黄少量强调辨析，开放分格形成呼吸。用span选择整行和半行，独立知识模块可以双栏排布，较长解释整行；不把每段文字都装进同样的大框，不凑固定格数或栏目。不规定画布比例、宽高或文字框尺寸，内容完整性优先，长内容自然展开。
手记不是图解或流程图。文字与公式组织清楚即可成为完整手记，不强制图形。必要的小图、对比和有明确含义的箭头可帮助理解，但不把概念机械拆成一串彩色流程框。小节编号可用于导航，轻量标记可提示内容类型，不装饰堆砌。
以留白、短标题、段落距离、少量加重和一致的公式排版建立秩序。提醒可省略；确有必要时简短点出使用边界，不罗列整段个人错误经历。内容精炼但不省略使结论成立的必要前提，不以固定字数或缩小字号换取短卡。
只提交内容与语义结构，不填写坐标、画布高度、文字框宽高或字号。程序按真实内容自然排版；不为塞进格子截断内容或缩字。
text解释知识，emphasis标记普通、重点或提醒。所有元素中的行内数学用$...$包住的LaTeX，独立推导用formula的裸LaTeX。JSON中的LaTeX反斜杠按JSON规范转义，不能把命令变成换行、制表或控制字符，行内公式不跨行。relationship的节点和带明确含义的连线表现知识联系，connector选择arrow、line或none，区分等同、推导、条件或应用，不能把不同数学对象画成等同。符号、变量、任意次数或省略号表达的一般关系使用relationship，节点和连线标签可写行内公式。operation_chain只用于数值操作，operations必须恰好比nodes少一个，不能省略中间操作或用具体数值冒充未知变量。graphic只用于实际支持的图形；选择确有解释价值的图，不把具体运算步骤换成方框冒充概念图。
不生成第二次评价或掌握率。只通过submitKnowledgeNote提交最终完整JSON。`;
