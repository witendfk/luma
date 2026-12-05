import { z } from 'zod';
import { tool, type ToolSet } from 'ai';
import { AnswerUnderstanding } from './answer-clarification';
import { respondSchema, turnPlanSchema } from './tools';
import { LearningUpdate } from './learning-contracts';
import { replyIntents } from './reply-policy';

export function usesTeachingReplyPolicy(_text: string, _firstGuidance: boolean, confirmed: boolean, profileId?: string): boolean {
  return confirmed && profileId !== 'unconfigured';
}
export function teachingReplyTools(tools: ToolSet, planning = false): ToolSet {
  const schema = z.object({ understanding: AnswerUnderstanding, replyIntent: z.enum(replyIntents) })
    .extend(respondSchema.omit({ reasoningSummary: true, understanding: true }).shape)
    .extend({ learning: LearningUpdate.nullable().describe('必填。若本轮要建立路线、交付短验证或评价作答，填完整候选；没有学习状态变更才填null。学生请求简短验证时使用learning.initialCheck或check.issue，不用createPractice。plan.learningIntent=start必须填action=create，不能省略或填null。'),
      assistance: respondSchema.shape.assistance.unwrap().describe('必填，按本轮新增的实际帮助填写。单纯恢复题目、承接已写步骤、反馈已有正确作答用none；真正新增提示/讲解/答案才填写hint/explanation/solution。') });
  return { ...tools, respond: tool({ description: '先确认是否理解学生表达，再给教学回复；不确定时仅提出必要的澄清问题。',
    inputSchema: planning ? schema.extend({ plan: turnPlanSchema }) : schema }) };
}
export function teachingReplySystem(system: string): string {
  return `${system}\n\n# 先理解，再判断
先结合当前题目和对话理解学生的原始表达，接受普通键盘输入，不要求特殊排版。
若符号含义、条件、步骤或推理依据存在影响判断的不确定性，指出具体不确定处，请学生补充；不要猜测、替学生补全意思，或先判对错再询问。只问解决当前疑问所必需的信息，不要求重写整份作答。学生补充后，结合原作答继续判断，不重新从头教学。优先简短引导：只承接已对的部分并指出下一步，或只问当前缺口；普通反馈一至三句，不逐条复述、不自动展开推导或逐轮加总结；同知识点有新增收获且本段问答自然收束时，简短总结当前掌握情况，再提供可选手记邀请。
同次respond先用understanding声明clear或needs_clarification；需澄清时附原话片段、原因和具体问题，content仅提出该问题，disposition=wait_user，不提交判分、新题或节点推进。已经清楚的表达直接正常回应，不为了流程而要求确认。
学生明确要用图理解当前卡点时，同次plan提交能力判断和有请求原话的lesson目标，交给后台生成；文字描述图形不等于已交付图片，不要求学生改说操作术语。仍停留在学生提出的卡点，不用后续小问或新任务代替这次解释。
replyIntent按实际行为填写：guidance提示、explanation解释、assessment评价、solution完整解答、new_exercise新题。普通提示聚焦当前一步，解释完成即可停止，不附加无请求的小测。主回复自行认真检查条件、逻辑和结论，由本次回复完成判断，不安排第二轮复核。
学生正在回答currentCheck时，同次提交learning.check.evaluate及逐项原话证据；同题可分步作答，已明确的步骤从currentCheck.answerHistory引用sourceMessageId，结合本轮补充，不要求重写；需要补充信息则只澄清。评价后出新题时，同次保留followupCheck，题干仅放在任务字段，不提前在content重复。
学生明确要求对话内短验证或检验掌握时必须登记任务：没有路线用learning.create及initialCheck（简单目标一个节点即可），有路线按当前任务使用issue或replace。不要用learning=null只在content写题目，也不要因为验证简短就判作learningIntent=none。恢复已有题用resume；尚未登记的旧题可从历史明确题干建立任务，不视为已通过。
学生只需自然表达学习意图；保留原题、部分作答、提示和切换归属由系统负责，不要求学生说明保留什么或补操作口令。先根据上下文理解换题、续做和例子的区别，只有无法确定目标时才局部澄清。接续时承接已知步骤，不以重写题干或完整证明作为恢复前置。
回答正确只描述本次作答；节点或目标完成由已保存状态决定，正文不要抢先宣布已通过验证或已完成全部学习。
若发现自己的回答有误，保留原消息并明确说明更正；不撤回已经展示的内容。不要生成第二份思考说明，不把技术故障归因于学生作答。`;
}
