import { z } from 'zod';
import { LearningVerdict } from '@luma/shared';
import type { TurnPolicy } from './policy';
import type { TaskFrame } from './types';

const Key = z.string().trim().min(1).max(40);
export const KnowledgeNoteRequest = z.object({
  studentQuote: z.string().trim().min(1).max(1200),
  objective: z.string().trim().min(2).max(240).describe('从本题考点抽象出的知识主题与范围，去掉原题数字仍可理解；不是求解任务、个人纠错过程或整章目录'),
  sourceMessageIds: z.array(z.string().min(1)).min(1).max(12).describe('knowledgeNoteSources中与该知识点相关的真实消息ID，至少一条已讲解的assistant消息；不选其他知识点、生成确认或未纠正的错稿'),
}).strict();
export const KnowledgeRecap = z.object({
  nodeId: z.string().min(1).optional().describe('多知识点时指定本次总结对应的真实节点；只有一个知识点时由服务端定位'),
  studentQuote: z.string().trim().min(1).max(1200),
  sourceMessageIds: z.array(z.string().min(1)).max(12).optional().describe('可选：同知识点此前补充理解/纠正的真实消息ID；程序自动包含该知识点作答历史和本轮消息。不要引用其他知识点或无关聊天'),
}).strict();
export const PassCriteria = z.array(z.object({
  id: Key, description: z.string().trim().min(4).max(300), requiresIndependent: z.boolean().default(true),
}).strict()).min(1).max(4).superRefine((rows, ctx) => {
  if (new Set(rows.map((r) => r.id)).size !== rows.length) ctx.addIssue({ code: 'custom', message: '验证条件ID重复' });
});
export const CheckEvaluation = z.object({ checkId: z.string().min(1),
        evaluation: LearningVerdict,
        criteriaResults: z.array(z.object({ criterionId: Key, met: z.boolean(),
          evidenceType: z.enum(['reasoning', 'application', 'comparison', 'judgment', 'self_report', 'repetition', 'unclear']),
          quote: z.string().max(1200), feedback: z.string().trim().min(1).max(400),
          sourceMessageId: z.string().min(1).optional().describe('证据在该题之前的学生作答时填真实消息ID；省略表示本轮。只引用当前题answerHistory中的消息。'),
        }).strict()).min(1).max(4),
      }).strict();
const CheckTask = z.object({
  prompt: z.string().trim().min(4).max(1200), taskKind: z.enum(['judgment', 'explanation', 'comparison', 'application']),
  criteria: PassCriteria.describe('本题专属评分条件，保留节点全部条件ID和独立作答要求，描述对应prompt的范围和条件；不能照抄节点的原题条件'),
});
const Node = z.object({
  key: Key, objective: z.string().trim().min(4).max(240),
  prerequisites: z.array(Key).max(7).default([]), criteria: PassCriteria,
  initialCheck: CheckTask.optional().describe('可选：此节点的一道短验证。整条路线仅安排一道，不与路线顶层initialCheck重复。'),
}).strict();
function checkOwners(nodes: Array<z.infer<typeof Node>>, check: z.infer<typeof CheckTask>) {
  return nodes.filter(node => node.criteria.length === check.criteria.length
    && node.criteria.every(criterion => check.criteria.some(item => item.id === criterion.id && item.requiresIndependent === criterion.requiresIndependent)));
}
export const LearningUpdate = z.discriminatedUnion('action', [
  z.object({ action: z.literal('create'), goal: z.string().trim().min(4).max(300),
    goalQuote: z.string().trim().min(2).max(600), nodes: z.array(Node).min(1).max(8),
    replaces: z.object({ routeId: z.string().min(1), expectedVersion: z.number().int().positive() }).optional(),
    initialCheck: CheckTask.extend({ nodeKey: Key.optional() }).optional(),
  }).strict(),
  z.object({ action: z.literal('update'), routeId: z.string().min(1), expectedVersion: z.number().int().positive(),
    status: z.enum(['active', 'paused', 'ended']).optional(),
    studentQuote: z.string().trim().min(2).max(600).optional(),
    node: z.object({ id: z.string().min(1), action: z.enum(['learn', 'skip', 'revisit']) }).optional(),
    check: z.discriminatedUnion('action', [
      CheckTask.extend({ action: z.literal('issue'), nodeId: z.string().min(1) }),
      CheckTask.extend({ action: z.literal('replace'), nodeId: z.string().min(1), previousCheckId: z.string().min(1).optional(), studentQuote: z.string().min(1) }),
      z.object({ action: z.literal('resume'), checkId: z.string().min(1), studentQuote: z.string().min(1) }).strict(),
      CheckEvaluation.extend({ action: z.literal('evaluate') }),
    ]).optional(),
    followupCheck: CheckTask.extend({ nodeId: z.string().min(1) }).optional(),
  }).strict(),
]).superRefine((update, ctx) => {
  if (update.action === 'create') {
    const nested = update.nodes.filter(node => node.initialCheck);
    if (update.initialCheck && !update.initialCheck.nodeKey && checkOwners(update.nodes, update.initialCheck).length !== 1) {
      ctx.addIssue({ code: 'custom', path: ['initialCheck', 'nodeKey'], message: '验证条件不能唯一对应学习节点，需要明确nodeKey' });
    }
    if (nested.length + Number(Boolean(update.initialCheck)) > 1) {
      ctx.addIssue({ code: 'custom', path: ['initialCheck'], message: '同次创建只安排一道短验证，不重复提交多个位置' });
    }
  }
  if (update.action === 'update' && update.followupCheck &&
    (update.check?.action !== 'evaluate' || ['paused', 'ended'].includes(update.status ?? ''))) {
    ctx.addIssue({ code: 'custom', path: ['followupCheck'], message: '后续短验证须与当前评价一起提交，且路线保持学习中' });
  }
}).transform(update => {
  if (update.action !== 'create') return update;
  const owner = update.nodes.find(node => node.initialCheck);
  const check = update.initialCheck
    ? { ...update.initialCheck, nodeKey: update.initialCheck.nodeKey ?? checkOwners(update.nodes, update.initialCheck)[0]!.key }
    : owner?.initialCheck ? { ...owner.initialCheck, nodeKey: owner.key } : undefined;
  return { ...update, nodes: update.nodes.map(({ initialCheck: _check, ...node }) => node),
    ...(check ? { initialCheck: check } : {}) };
});
export type LearningUpdate = z.infer<typeof LearningUpdate>;
export const LearningAssistance = z.enum(['none', 'hint', 'explanation', 'solution']);

/** Enforce the planned output, without inventing a course or adding a second planning Agent. */
export function validateLearningIntent(frame: TaskFrame, policy: TurnPolicy, update?: LearningUpdate) {
  const eligible = policy.subjectConfirmed && frame.contentProfile?.id === 'math' && !policy.allowSolution
    && !policy.focus.attemptId && !policy.focus.sectionId;
  if (frame.goals.some((goal) => goal.failure)) return null;
  if (eligible && frame.learningIntent === 'start' && update?.action !== 'create') {
    return { ok: false as const, message: '本轮已规划开始连续伴学，但未提交学习路线。请在respond.learning中提交create候选：引用本轮学生原话goalQuote，设置少量有明确目标和可观察criteria的节点。讲义或正文安排不能替代路线；已有路线则按学习数据续学，不重复创建。' };
  }
  return null;
}
