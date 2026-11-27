import type { TaskFrame, TaskFrameGoal } from './types';

/** 判断是否值得建议图文归模型；是否可执行生成须有学生请求或对真实建议的同意。 */
export function selectTeachingGoals(frame: TaskFrame, planned: TaskFrameGoal[], studentText = ''): TaskFrameGoal[] {
  if (['内容已核对，请继续解答我原来的问题', '范围已核对，请生成图文讲解'].includes(studentText.trim())) studentText = '';
  const eligible = planned.flatMap((goal): TaskFrameGoal[] => {
    if (goal.type !== 'lesson') return [{ ...goal, source: goal.source ?? 'student_request' }];
    if (goal.source !== 'student_request' || !goal.studentQuote?.trim() || !studentText.includes(goal.studentQuote)) return [];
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
  return [...new Map([...eligible, ...existing].map((goal) => [goal.type, goal])).values()];
}

export function lessonGenerationAllowed(frame: TaskFrame): boolean {
  return frame.action === 'generate_lesson' || frame.goals.some((goal) => goal.type === 'lesson' && Boolean(goal.consent || goal.completedArtifactId));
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
