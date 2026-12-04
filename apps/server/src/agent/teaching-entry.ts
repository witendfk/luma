import type { TaskFrame, TaskFrameGoal } from './types';

/** 只核对范围的按钮文案：它本身既不是请求，也不是同意。 */
const SCOPE_CONFIRMATIONS = ['内容已核对，请继续解答我原来的问题', '范围已核对，请生成图文讲解'];
export const isScopeConfirmation = (text: string): boolean => SCOPE_CONFIRMATIONS.includes(text.trim());

/**
 * 引文必须逐字出自学生原话，且至少 4 个字，或者就是学生的整条消息。
 * 中文句子常常没有标点，所以不要求分句边界；靠长度挡住“谢”“好”“谢谢”这类片段，
 * 而整条消息就是“好”或“图解”时仍然算数。
 */
export function verbatimQuote(text: string, quote: string | undefined, minLength = 4): boolean {
  const value = quote?.trim();
  if (!value) return false;
  return value === text.trim() || (value.length >= minLength && text.includes(value));
}

/** 解析权限只来自学生本轮原话里的逐字引文；题干转写、按钮文案和模型自述都不算。 */
export function solutionRequestedFromStudent(studentText: string, plan: { solutionRequest?: { quote?: unknown } } | undefined): boolean {
  if (isScopeConfirmation(studentText)) return false;
  const quote = plan?.solutionRequest?.quote;
  return typeof quote === 'string' && verbatimQuote(studentText, quote) && explicitSolutionIntent(quote) && explicitSolutionIntent(studentText);
}

/** Conservative explicit requests only; a teaching request or quoted self-assessment is never an answer grant. */
export function explicitSolutionIntent(text: string): boolean {
  let requested = false;
  for (const clause of text.split(/[。！？?!；;，,\n]/u)) {
    if (/(?:不要|不用|不想|不需要|别|先不|不必|不看).{0,12}(?:答案|解析|解答|完整步骤|直接告诉)/u.test(clause)) requested = false;
    else if (/(?:直接|完整|全部).{0,8}(?:答案|解析|解答|解法|推导|步骤)|(?:给我|告诉我|看看|看下|看一下|要看|想看|展示|写出|提供|看).{0,8}(?:答案|解析)|(?:最终)?(?:答案|结果)(?:到底)?(?:是多少|是什么)/u.test(clause)) requested = true;
  }
  return requested;
}

/** 判断是否值得建议图文归模型；是否可执行生成须有学生请求或对真实建议的同意。 */
export function selectTeachingGoals(frame: TaskFrame, planned: TaskFrameGoal[], studentText = ''): TaskFrameGoal[] {
  if (isScopeConfirmation(studentText)) studentText = '';
  const eligible = planned.flatMap((goal): TaskFrameGoal[] => {
    if (goal.type !== 'lesson') return [{ ...goal, source: goal.source ?? 'student_request' }];
    if (goal.source !== 'student_request' || !verbatimQuote(studentText, goal.studentQuote)) return [];
    if (goal.requestKind === 'accept_offer') {
      if (!frame.lessonOffer || goal.offerMessageId !== frame.lessonOffer.messageId) return [];
      return [{ ...goal, target: frame.lessonOffer.target,
        consent: { kind: 'accept_offer', quote: goal.studentQuote, offerMessageId: frame.lessonOffer.messageId } }];
    }
    if (goal.requestKind !== 'explicit') return [];
    return [{ ...goal, consent: { kind: 'explicit', quote: goal.studentQuote } }];
  });
  // Explicit UI actions are preplanned by the server; never preserve a legacy autonomous goal as consent.
  const existing = frame.goals.filter((goal) => goal.type !== 'lesson' || goal.consent || frame.action === 'generate_lesson');
  return [...new Map([...eligible, ...existing].map((goal) => [goal.type, goal])).values()]
    .filter((goal) => goal.type !== 'lesson' || goal.completedArtifactId || frame.diagramSupport?.status !== 'unsupported');
}

export function lessonGenerationAllowed(frame: TaskFrame): boolean {
  return frame.diagramSupport?.status !== 'unsupported' && (frame.action === 'generate_lesson' || frame.goals.some((goal) => goal.type === 'lesson' && Boolean(goal.consent || goal.completedArtifactId)));
}

export function validateDiagramPlan(frame: TaskFrame, plan: { diagramSupport?: TaskFrame['diagramSupport']; goals: TaskFrameGoal[] }) {
  const requested = [...frame.goals, ...plan.goals].some((g) => g.type === 'lesson' && !g.completedArtifactId && !g.failure && !g.startedJobId);
  if (requested && !plan.diagramSupport && !frame.diagramSupport) return { ok: false as const,
    message: '图解目标还没有能力判断。请在plan.diagramSupport说明真实所需关系是否属于五类图；不能可靠绘制时用unsupported，先在正文说明并改用文字，不创建lesson目标。' };
  return null;
}

export function validateDiagramReply(frame: TaskFrame, text: string) {
  if (frame.diagramSupport?.status === 'unsupported' && !text.includes(frame.diagramSupport.reason)) return { ok: false as const,
    message: '本轮图示不能可靠绘制。请在正文逐字说明plan.diagramSupport.reason中的具体限制，随后用文字解释当前关系，不声称已开始生成或已交付图文。' };
  return null;
}

export const FIRST_GUIDANCE = '这是当前已确认对象的首次教学回复。核对只确认输入，不是请求讲义或答案。先理解学生原始困惑和已有尝试，给予针对性简短解释或提示，在有价值处留一个自然问题；不重复摸底、不强迫猜答案。学生直接要求图解时照常生成，直接概念提问可解释必要概念。后续仍卡住时可以建议图文，但必须先询问并等待学生同意；不得以教学判断直接创建讲义，也不固定问答轮数。';

/** Only the latest completed assistant turn in the same learning focus can offer consent. */
export function readLessonOffer(messageId: string, content: unknown, focus: TaskFrame['focus']): TaskFrame['lessonOffer'] {
  const value = content as { lessonOffer?: { target?: unknown; question?: unknown }; focus?: TaskFrame['focus'] } | null;
  if (!value?.lessonOffer || !['artifactId', 'artifactVersion', 'sectionId', 'attemptId', 'exerciseId'].every((key) =>
    value.focus?.[key as keyof NonNullable<TaskFrame['focus']>] === focus?.[key as keyof NonNullable<TaskFrame['focus']>])) return undefined;
  const { target, question } = value.lessonOffer;
  return typeof target === 'string' && typeof question === 'string' ? { messageId, target, question } : undefined;
}

/** A correction needs an explicit present-tense source, not a model boolean or mention of exponents. */
export function conditionCorrectionFromStudent(text: string, plan: { conditionCorrection?: boolean; correctionQuote?: string }): boolean {
  const quote = plan.correctionQuote;
  return !!plan.conditionCorrection && !!quote && verbatimQuote(text, quote) &&
    /(?:题干|题目|条件|指数|正负号|分母|原题|刚才|我).{0,24}(?:写错|打错|输错|看错|漏写|漏了|应[该为]|改成|更正)|(?:写错|打错|输错|更正).{0,24}(?:题干|题目|条件|指数|分母)/u.test(quote);
}
