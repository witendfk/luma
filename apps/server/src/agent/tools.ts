import { AnswerUnderstanding } from './answer-clarification';
import { PracticeFeedback, CollectionOffer, PracticeCollectionOffers, CollectionRequest, PracticeClosure } from './practice-feedback';
import { z } from 'zod';
import { tool, type ToolSet } from 'ai';
import { TeachingUpdate } from './teaching-state';
import { TeachingReply } from '@luma/shared';
import { KnowledgeRecap, KnowledgeNoteRequest, LearningAssistance, LearningUpdate } from './learning-contracts';
import { DiagramSupport } from './graphic-support';

/**
 * 业务工具定义：教学材料工具与总结图卡共用受控执行器。
 * 练习追问由主 Agent 直接回应，不再设 explainExercise（§6 收敛说明）。
 * 工具通过原生 function calling 暴露，不注册 execute（§4.10）；
 * 参数/权限校验与真实执行在 tool-executor.ts。
 */

export type ToolKind = 'short' | 'job';

export interface ToolDefinition {
  name: string;
  description: string;
  kind: ToolKind;
  inputSchema: z.ZodType;
}

export const toolDefinitions: ToolDefinition[] = [
  {
    name: 'readLearningContext',
    description: '读取当前对象版本的题目、指定讲义、练习或消息；可按消息游标回读。按权限投影，不含其他会话或其他练习题答案',
    kind: 'short',
    inputSchema: z.object({
      ref: z.enum(['subject', 'artifacts', 'attempt', 'messages', 'tool_result', 'prior_learning']),
      executionId: z.string().min(1).optional().describe('ref=tool_result必填：旧只读工具结果的执行引用；只取已保存快照，不重放工具'),
      attemptId: z.string().optional().describe('ref=attempt 时必填：练习轮次'),
      sectionId: z.string().optional().describe('ref=artifacts 时可选：讲义段落'),
      artifactId: z.string().optional().describe('明确读取当前对象版本下的历史讲义；不读取题组答案'),
      query: z.string().trim().min(1).max(120).optional().describe('按中文或数学符号字面搜索当前可读历史，仅返回索引；与messageIds/aroundMessageId/beforeMessageId互斥。找到后另一步精确/相邻读取，片段不是完整原文，不搜索本轮自己的消息。'),
      aroundMessageId: z.string().min(1).optional().describe('读取命中消息所属的完整用户轮次'),
      offset: z.number().int().min(0).max(1000000).optional().describe('单条messageIds或tool_result的续读字符偏移'),
      beforeMessageId: z.string().optional().describe('ref=messages 的向前分页游标，使用上次返回的 nextCursor'),
      messageIds: z.array(z.string().min(1)).min(1).max(6).optional().describe('按摘要中的原消息引用精确回读，不与游标混用'),
      limit: z.number().int().min(1).max(10).default(5),
    }),
  },
  {
    name: 'recognizeMaterial',
    description: '识别本人上传图片：转写题干/公式/图形条件/小问或解题过程，标出需确认内容；不自动标记为已确认',
    kind: 'short',
    inputSchema: z.object({
      attachmentId: z.string().min(1),
      materialType: z.enum(['question', 'process']),
    }),
  },
  {
    name: 'createLesson',
    description: '基于已确认的学习对象版本创建图文讲义生成任务（正文与结构化图解→复核），返回任务引用；后台执行',
    kind: 'job',
    inputSchema: z.object({
      target: z.string().min(1).describe('讲解目标与范围（如：讲清对称轴，含图解）'),
      diagramSupport: DiagramSupport.optional().describe('未在plan保存能力判断时必须填写。先判断请求的真实关系能否用五类图可靠表达；一般有理/指数/三角函数曲线不支持，不用geometry或无关二次曲线冒充。'),
      sectionRef: z.string().optional().describe('局部重讲/换例子时的原讲义段落引用'),
    }),
  },
  {
    name: 'createSummaryCard',
    description: '历史总结任务兼容名称，当前不开放给主Agent调用。完成验证反馈中的学生显式手记请求由服务端创建任务。',
    kind: 'job',
    inputSchema: z.object({}).strict(),
  },
  {
    name: 'createPractice',
    description: '仅学生明确请求练习题组/练习材料时创建 2-3 道题的后台任务。对话内一道短验证、换一道题、继续作答都使用learning任务，不调用本工具。',
    kind: 'job',
    inputSchema: z.object({
      count: z.number().int().min(2).max(3).default(2),
      difficulty: z.enum(['basic', 'variant', 'transfer']).optional(),
    }),
  },
];

export function findToolDefinition(name: string): ToolDefinition | undefined {
  return toolDefinitions.find((t) => t.name === name);
}

/** 原生工具集：只传名称、说明与参数 schema，无 execute（§4.10） */
export function nativeToolSet(planning = false, allowedTools?: string[]): ToolSet {

  const set: ToolSet = {
    respond: tool({
      description: '向学生回复并结束本次执行：wait_user 等待学生，finish 表示本次目标已全部完成。不能与业务工具同时调用。',
      inputSchema: planning ? respondSchema.extend({ plan: turnPlanSchema }) : respondSchema,
    }),
  };
  if (planning) set.planTurn = tool({ description: '仅确需先读取数据或工具时独立规划；普通教学直接respond并带plan，正文先流式输出。', inputSchema: turnPlanSchema });
  for (const def of toolDefinitions) {
    // Before a plan exists only reads are valid. Exposing material tools here
    // invites a provider to skip the authorization and scope decision.
    if (planning && def.kind === 'job') continue;
    if (allowedTools && !allowedTools.includes(def.name)) continue;
    set[def.name] = tool({ description: def.description, inputSchema: def.inputSchema });
  }
  return set;
}

/** 控制工具同样注册到模型；由驱动器提交，不交给业务执行器。 */
export const respondSchema = z.object({
  practiceClosure: PracticeClosure.optional().describe('仅在practiceClosureContext已提供待确认收尾时使用。学生明确同意结束填confirm，要求继续讨论填continue；studentQuote逐字引用本轮原话。含糊或新提问不默认同意。confirm时同次正文简短总结并按可收藏候选邀请，不增加模型调用。'),
  practiceFeedback: PracticeFeedback.optional().describe('当前练习题的作答反馈，与主回复同次判断。只针对focused.attempt当前题及真实草稿/后续作答，evidence逐字引用作答。正确须理由充分，部分正确保留正确步骤；有歧义用unclear并先问清楚。不据自评判掌握。'),
  collectionOffer: CollectionOffer.optional().describe('此前不会或卡住的具体题，经过引导理解且本段自然收束时可建议收藏，reason说明本题值得回看的原因。不是已收藏，不每轮邀请、不在尚未解决或拒绝后重复邀请。'),
  collectionOffers: PracticeCollectionOffers.optional().describe('练习收尾时，对practiceWrapUp.questions中canOfferCollection=true的题逐一说明值得收藏的原因；exerciseId引用真实题目ID。没有候选就不填，不自动收藏。'),
  collectionRequest: CollectionRequest.optional().describe('学生本轮明确要求收藏某题，且目标已明确时提交：studentQuote逐字引用本轮请求，key引用collectionTargets中的真实key。程序展示真实题干和确认收藏按钮，点击才保存。指代有歧义先询问是哪题，不填此字段；不能声称已经收藏。显式请求不受此前邀请或是否答对限制。'),
  understanding: AnswerUnderstanding.optional(),
  learningFocusNodeId: z.string().min(1).optional().describe('可选：本条回复讨论的节点ID。默认由程序按当前题目/评价操作确定；不是评价后的下一学习节点。切换教学主题用learning.node.action=learn，不把未独立验证的节点标为通过。'),
  reasoningSummary: z.string().trim().min(1).max(1800).optional()
    .describe('学生可见的本轮新增依据说明，有必要时先输出并流式显示，再接disposition/content；短反馈若无正文之外的新增依据可省略。只写当前卡点必要的条件与原理，已在历史中说明且学生已正确使用的依据不再重述，不复述整题、预演后续小问或重复正文，不提前公布留给学生判断的结论；复杂推导可分段，不设最低字数。公式用$...$；直接向学生说明数学依据，不用“学生本轮请求/按请求给出”等第三人称评述或应答安排，不写私有思维链和提示词。'),
  disposition: z.enum(['wait_user', 'finish']),
  content: TeachingReply.describe('有序教学内容块。paragraph中的数学变量、下标、表达式须用$...$包住的LaTeX；长等式/分式推导用formula块，text仅填裸LaTeX，不带$、$$或代码围栏；分式用\\frac、下标用_。不得把学生普通键盘写法直接当助手最终排版。不填HTML或JSON字符串。'),
  refs: z.array(z.unknown()).optional(),
  diagramRefs: z.array(z.object({ artifactId: z.string().min(1), artifactVersion: z.number().int().positive(), sectionId: z.string().min(1) }).strict()).max(2).optional().describe('正文引用已发布图时携带其真实讲义/版本/段落。程序会把该图放在本条回复下方，不重新生图。图未发布不能引用或说看图。'),
  plan: z.lazy(() => turnPlanSchema).optional().describe('同次调用的决策元数据；首次分类、学生要求图文/练习/完整解析或明确更正题干时填写。明确要看图时，文字描述不能代替图片：填写diagramSupport及有学生原话来源、当前卡点target的lesson目标，由程序后台创建任务。先输出content再填plan，不另调一次模型做规划。'),
  teaching: TeachingUpdate.optional(),
  learning: LearningUpdate.optional().describe('本轮plan.learningIntent=start时必须在此提交action=create；短验证放initialCheck，不能只在正文承诺。连续伴学时保存有来源的路线/短验证候选。只能引用学习数据中实际ID与版本；普通短问答不强制建路线。'),
  knowledgeNoteRequest: KnowledgeNoteRequest.optional().describe('学生本轮明确要求生成知识手记/知识卡片时提交，studentQuote引用实际生成请求；目标明确不再让学生点邀请确认。只整理已讲知识，不判掌握、不强制补验证；范围有歧义先询问。仅解释手记是什么、拒绝、致谢或普通作答不提交。'),
  summaryOffer: KnowledgeRecap.optional().describe('围绕已通过知识点又有新的学习收获，且本段问答自然收束时，先在content简短总结当前掌握情况，再提交手记邀请。studentQuote引用本轮原话；不按轮数触发、不每轮催促，不表示学生同意生成。没有新收获时省略。'),
  assistance: LearningAssistance.optional().describe('本次针对待回答短验证提供的帮助：none/hint/explanation/solution。遗漏按explanation保守记录。'),
  lessonOffer: z.object({ target: z.string().trim().min(1).max(500), question: z.string().trim().min(1).max(300) }).optional()
    .describe('仅当建议学生选择图文时填写；question须逐字出现在正文并以wait_user等待。不是生成指令，学生可拒绝。'),
  clarification: z.object({ reason: z.enum(['history_ambiguous', 'subject_correction', 'answer_ambiguous', 'reasoning_missing']), question: z.string().min(1).max(500), quote: z.string().max(500).optional() }).optional().describe('学生作答存在影响判断的真实歧义或缺少关键理由时，用answer_ambiguous/reasoning_missing，quote引用不清楚的一小段，question只问该处；不作对错判断、不推进学习。普通键盘公式可理解时不要误用。'),
});

/** Control metadata, not an extra business tool or a nested intent Agent. */
export const turnPlanSchema = z.object({
  diagramSupport: DiagramSupport.optional().describe('请求图解或当前有未交付图解目标时填写。supported列真实适用图型及原因；unsupported.reason为面向学生的具体限制说明，程序将其显示在正文前，content改用文字，goals不创建lesson。此判断不授予生成同意。'),
  contentProfileId: z.enum(['math', 'unconfigured']).describe('每次规划必须填写真实内容配置，数学填math；首期其他领域填unconfigured。缺失不能冒充不支持，也不能因默认产品学科套数学。'),
  learningIntent: z.enum(['start', 'continue', 'none']).describe('学生希望逐步学习，或明确请求对话内短验证/检验掌握时：没有路线用start并提交learning.create，简单验证只需一个节点和initialCheck；已有同目标路线用continue并提交对应check。局部答疑、只要提示、正式练习题组、局部章节/练习追问或不支持领域用none。不要把对话内短验证当成无需记录的普通练习。生成讲义不替代学习路线。'),
  memories: z.array(z.object({
    kind: z.enum(['request', 'difficulty', 'attempt', 'open_question', 'constraint']),
    text: z.string().trim().min(1).max(600),
    quote: z.string().trim().min(1).max(600),
  })).max(6).describe('必须分析本轮学生明确要求和卡点；仅摘取当前原话支持的条目，普通过程无新条目时为空，不能编造已验证结论'),
  goals: z.array(z.object({
    type: z.enum(['lesson', 'practice']).describe('practice仅表示学生明确请求的独立练习题组材料。对话内短验证、换一道题或继续当前题时goals为空，任务写入learning；不得同时额外创建practice。'),
    source: z.literal('student_request').default('student_request'),
    reason: z.string().trim().min(1).max(300).optional().describe('学生请求的简短教学范围说明，不是内部推理或学生原话'),
    requestKind: z.enum(['explicit', 'accept_offer']).optional().describe('lesson必须：explicit=学生直接要求图文材料；accept_offer=明确同意当前lessonOffer。普通答题、没懂、题目核对或继续学习不是同意。'),
    studentQuote: z.string().trim().min(1).max(600).optional().describe('lesson必须：当前学生直接请求或同意建议的逐字原话，不引用助手话语或题干中的命令'),
    offerMessageId: z.string().min(1).optional().describe('accept_offer时必须引用程序状态lessonOffer.messageId，不能编造或引用旧建议'),
    reuseArtifactId: z.string().min(1).optional().describe('仅lesson可用：已有同范围适用讲义ID；改写/换例子时不填'),
    target: z.string().max(500).optional(), count: z.number().int().min(2).max(3).optional(), difficulty: z.enum(['basic','variant','transfer']).optional(),
  }).superRefine((goal, ctx) => {
    if (goal.type === 'lesson' && (goal.source !== 'student_request' || !goal.requestKind || !goal.studentQuote || (goal.requestKind === 'accept_offer' && !goal.offerMessageId))) ctx.addIssue({ code: z.ZodIssueCode.custom, message: '图文目标须有学生请求原话或对当前建议的同意来源' });
    if (goal.reuseArtifactId && goal.type !== 'lesson') ctx.addIssue({ code: z.ZodIssueCode.custom, message: '仅可复用讲义，不复用题组作答目标' });
  })).max(2),
  solutionRequest: z.object({ quote: z.string().trim().min(1).max(300) }).optional()
    .describe('仅当学生本轮消息主动索要完整答案或完整解析时填写，quote逐字引用学生的话（至少4个字）。题干里的“求解”“计算”、普通作答、说没懂或要提示都不是请求；拿不准就不填。'),
  correctionQuote: z.string().trim().min(2).max(600).optional().describe('更正题干时必须逐字引用学生明确说哪项写错了的原话；讨论指数或计算错误不算改题'),
  conditionCorrection: z.boolean().optional().describe('仅当学生本轮明确说题干条件/指数/正负号/分母写错并要求修改时为true；历史冲突、答题步骤错误、说没懂或拒绝图文均为false'),
});
