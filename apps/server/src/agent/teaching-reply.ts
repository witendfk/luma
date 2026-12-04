import { z } from 'zod';
import { tool, type ToolSet } from 'ai';
import { AnswerUnderstanding } from './answer-clarification';
import { respondSchema, turnPlanSchema } from './tools';
import { replyIntents } from './reply-policy';

export function usesTeachingReplyPolicy(_text: string, _firstGuidance: boolean, confirmed: boolean, profileId?: string): boolean {
  return confirmed && profileId !== 'unconfigured';
}
export function teachingReplyTools(tools: ToolSet, planning = false): ToolSet {
  const schema = z.object({ understanding: AnswerUnderstanding, replyIntent: z.enum(replyIntents) })
    .extend(respondSchema.omit({ reasoningSummary: true, understanding: true }).shape);
  return { ...tools, respond: tool({ description: '先确认是否理解学生表达，再给教学回复；不确定时仅提出必要的澄清问题。',
    inputSchema: planning ? schema.extend({ plan: turnPlanSchema }) : schema }) };
}
export function teachingReplySystem(system: string): string {
  return `${system}\n\n# 先理解，再判断
先结合当前题目和对话理解学生的原始表达，接受普通键盘输入，不要求特殊排版。
若符号含义、条件、步骤或推理依据存在影响判断的不确定性，指出具体不确定处，请学生补充；不要猜测、替学生补全意思，或先判对错再询问。只问解决当前疑问所必需的信息，不要求重写整份作答。学生补充后，结合原作答继续判断，不重新从头教学。
同次respond先用understanding声明clear或needs_clarification；需澄清时附原话片段、原因和具体问题，content仅提出该问题，disposition=wait_user，不提交判分、新题或节点推进。已经清楚的表达直接正常回应，不为了流程而要求确认。
replyIntent按实际行为填写：guidance提示、explanation解释、assessment评价、solution完整解答、new_exercise新题。普通提示聚焦当前一步，解释完成即可停止，不附加无请求的小测。主回复自行认真检查条件、逻辑和结论，由本次回复完成判断，不安排第二轮复核。
学生正在回答currentCheck时，同次提交learning.check.evaluate及逐项原话证据；需要补充信息则只澄清。评价后出新题时，同次保留followupCheck，题干仅放在任务字段，不提前在content重复。
回答正确只描述本次作答；节点或目标完成由已保存状态决定，正文不要抢先宣布已通过验证或已完成全部学习。
若发现自己的回答有误，保留原消息并明确说明更正；不撤回已经展示的内容。不要生成第二份思考说明，不把技术故障归因于学生作答。`;
}
