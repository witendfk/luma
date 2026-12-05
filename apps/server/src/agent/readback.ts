import type { TaskFrame } from './types';
import { learningRelevance } from './learning-recall';

/** A sourced general method is enough for continuation, never an exact historical quote or condition. */
export function observePriorLearning(frame: TaskFrame, text: string, records: Array<{ sourceRouteId: string; goal: string; nodes?: Array<{ objective: string }> }>): void {
  if (!frame.guidanceFirst || frame.conditionCorrection || frame.readback?.status !== 'pending') return;
  if (!/(?:接着|继续|接续|沿用|根据|按照)/u.test(text) || !/(?:上次|之前)/u.test(text)
    || /原话|第[一二三四五\d]+种|(?:条件|要求|例子|讲法|说过|讲过).{0,12}(?:什么|哪|是不是|是否)|(?:什么|哪).{0,8}(?:条件|要求|例子|讲法)/u.test(text)) return;
  const related = records.filter((record) => learningRelevance(text, [record.goal, ...(record.nodes ?? []).map((n) => n.objective)].join(' ')) >= 2);
  if (!related.length) return;
  frame.readback.status = 'read';
  frame.readback.sourceRouteIds = related.map((record) => record.sourceRouteId);
}

/** History wording is not a mandatory workflow. The model reads when facts are absent. */
export function initialReadback(_text: string, _messageId: string): TaskFrame['readback'] {
  return undefined;
}

export function observeReadback(frame: TaskFrame, results: Array<{ toolName: string; value: unknown }>): void {
  const requirement = frame.readback;
  if (!requirement || requirement.status !== 'pending') return;
  for (const result of results) {
    if (result.toolName !== 'readLearningContext') continue;
    const value = result.value as { ok?: boolean; mode?: string; hits?: Array<{id: string}>; messages?: Array<{id: string; offset?: number; text: string; complete?: boolean}> };
    if (!value.ok) continue;
    if (value.mode === 'prior_learning' && Array.isArray((value as { records?: unknown[] }).records) && (value as unknown as { records: unknown[] }).records.length) { requirement.status = 'read'; continue; }
    if (value.mode === 'search') {
      requirement.candidateMessageIds = [...new Set([...requirement.candidateMessageIds, ...(value.hits ?? []).map((m) => m.id)])].slice(0, 30);
      continue;
    }
    for (const message of value.messages ?? []) {
      if (message.id === requirement.triggerMessageId || (requirement.candidateMessageIds.length && !requirement.candidateMessageIds.includes(message.id))) continue;
      const offset = message.offset ?? 0;
      if (offset !== (requirement.ranges[message.id] ?? 0)) continue;
      requirement.ranges[message.id] = offset + message.text.length;
      if (message.complete !== false && message.text) requirement.sourceMessageIds.push(message.id);
    }
    requirement.sourceMessageIds = [...new Set(requirement.sourceMessageIds)];
    if (requirement.sourceMessageIds.length) requirement.status = 'read';
  }
}
export interface Clarification { reason: 'history_ambiguous' | 'subject_correction' | 'answer_ambiguous' | 'reasoning_missing'; question: string; quote?: string }
export function validateReadback(frame: TaskFrame, reply: { disposition: string; text: string; clarification?: Clarification }): { ok: false; message: string } | null {
  const required = frame.conditionCorrection ? 'subject_correction' : frame.readback?.status === 'pending' ? 'history_ambiguous' : null;
  if (!required) return null;
  if (reply.disposition === 'wait_user' && reply.clarification?.reason === required && reply.text.includes(reply.clarification.question)) {
    if (frame.readback) frame.readback.status = 'clarified';
    return null;
  }
  return { ok: false, message: required === 'subject_correction'
    ? '题干条件疑似更正：只能wait_user并在content明确引导修改/重新确认题干，同时填写clarification(reason=subject_correction,question=实际展示的问题)，不能继续计算或生成材料'
    : '历史指代尚无原文依据：先搜索并完整回读命中轮次；无结果或不明确时用wait_user向学生澄清，在clarification填写history_ambiguous及实际展示的问题，不能猜测历史内容' };
}
