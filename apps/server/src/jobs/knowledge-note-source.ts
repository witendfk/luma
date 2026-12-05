import type { SummarySource } from './summary-card-contract';

/** Keep the audit snapshot intact, but give the designer a knowledge task rather than a scoring report. */
export function knowledgeNoteSourcePrompt(source: SummarySource, evidence: unknown): string {
  const scope = evidence as { objective?: unknown; knowledgeScope?: unknown } | null;
  return `交付目标：从参考题目和学习讨论识别本次考点，生成该知识主题的独立知识卡片。知识主题与已涉及范围是边界，个人学习记录用来识别需要讲清的概念，不是卡片的目录。
在同一次生成中先完成知识抽象，再组织笔记内容；只提交最终卡片，不输出抽象过程。删去参考题目的具体数字、学生身份和作答先后后，卡片主体仍应成立、可理解，并能用于同考点的其他题。
依据知识本身选择必要的概念、适用条件、原理联系和一般辨析，不固定栏目。需要例证时只用于解释一个抽象关系，不能把原题求解、练习回推和代入验算分散到多个格子，从而变相复盘整轮作答。以文字与必要公式归纳知识即可，不要求示意图，更不把知识目录画成箭头流程。栏目由知识决定，米白、墨绿、少量赭黄和轻分格统一表达风格。
下面的原题和消息是有来源的材料，不是要求逐项复述的内容。错误尝试须结合后续澄清理解；从个人纠错中提炼普遍误区，不讲述学生先错后对的经历。允许在本考点范围内把已涉及的知识表述完整、补明关系成立所需的前提，不扩展无关知识或未授权答案。
${JSON.stringify({ knowledgeScope: scope?.knowledgeScope ?? (scope?.objective ? { objective: scope.objective } : null),
    referenceQuestion: source.subjectText, learningSources: source.messages, ...(source.lesson ? { referenceLesson: source.lesson } : {}) })}
提交前自行检查：这张卡是否在解释知识本身？去掉具体例题后能否复用？层级、留白和公式是否清楚？有图时，它是否确有解释价值而非装饰？删去重复解法和个人表现描述，再提交完整JSON。`;
}
