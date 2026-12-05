import type { ExplicitAction } from '@luma/shared';

/** 任务记录与协议相关内部类型（设计文档 §4.3 / §4.11） */

/** TaskFrame：学生目标与已验证成果，记录可核验的工作进展，不是模型思维链 */
export interface TaskFrameGoal {
  type: 'lesson' | 'practice' | 'summary_card';
  source?: 'student_request' | 'teaching_decision';
  reason?: string;
  requestKind?: 'explicit' | 'accept_offer';
  studentQuote?: string;
  offerMessageId?: string;
  /** 仅服务端在核对原话/建议来源后写入，模型不能直接提交授权。 */
  consent?: { kind: 'explicit' | 'accept_offer' | 'action'; quote?: string; offerMessageId?: string };
  reuseArtifactId?: string;
  target?: string;
  count?: number;
  difficulty?: 'basic' | 'variant' | 'transfer';
  /** 已登记的材料任务（deferred 时记录） */
  startedJobId?: string;
  /** 只能由真实工具结果证明完成（§4.11） */
  completedArtifactId?: string;
  failure?: boolean;
  background?: boolean;
}

export interface TaskFrame {
  practiceSubmission?: boolean;
  practiceDraftVersion?: number;
  practiceWrapUp?: import('../services/practice-wrap-up').PracticeWrapUp;
  /** 首次已确认教学回复；重试保留，确认前的澄清不算教学。 */
  guidanceFirst?: boolean;
  backgroundMaterials?: boolean;
  lessonOffer?: { messageId: string; target: string; question: string };
  diagramSupport?: import('./graphic-support').DiagramSupport;
  learningIntent?: 'start' | 'continue' | 'none';
  contentProfile?: import('./content-profile').ContentProfileRef;
  memoryCandidates?: Array<{kind: 'request' | 'difficulty' | 'attempt' | 'open_question' | 'constraint'; text: string; quote: string}>;
  conditionCorrection?: boolean;
  readback?: { reason: 'history_reference'; status: 'pending' | 'read' | 'clarified'; triggerMessageId: string;
    sourceMessageIds: string[]; sourceRouteIds?: string[]; candidateMessageIds: string[]; ranges: Record<string, number> };
  memoryWrite?: { accepted: string[]; rejected: Array<{index: number; code: string}> };
  /** chat=自由输入；solution=主动查看解析；material=含材料生成目标 */
  kind: 'chat' | 'solution' | 'material';
  /** Explicit buttons are preplanned; free text uses one control decision in the same driver. */
  planned?: boolean;
  historyCount?: number;
  solutionRequested?: boolean;
  action?: ExplicitAction;
  practiceMode?: 'ensure';
  focus?: {
    artifactId?: string;
    artifactVersion?: number;
    sectionId?: string;
    attemptId?: string;
    exerciseId?: string;
  };
  goals: TaskFrameGoal[];
}

export function taskFrameFrom(json: unknown): TaskFrame {
  const base: TaskFrame = { kind: 'chat', goals: [] };
  if (!json || typeof json !== 'object') return base;
  const src = json as Partial<TaskFrame>;
  return {
    practiceSubmission: src.practiceSubmission,
    practiceDraftVersion: src.practiceDraftVersion,
    practiceWrapUp: src.practiceWrapUp,
    guidanceFirst: src.guidanceFirst,
    backgroundMaterials: src.backgroundMaterials,
    lessonOffer: src.lessonOffer,
    diagramSupport: src.diagramSupport,
    learningIntent: src.learningIntent,
    contentProfile: src.contentProfile,
    memoryWrite: src.memoryWrite,
    conditionCorrection: src.conditionCorrection,
    memoryCandidates: src.memoryCandidates,
    readback: src.readback,
    kind: src.kind ?? 'chat',
    planned: src.planned ?? true,
    historyCount: src.historyCount ?? 0,
    solutionRequested: src.solutionRequested ?? false,
    action: src.action,
    practiceMode: src.practiceMode,
    focus: src.focus,
    goals: Array.isArray(src.goals) ? src.goals : [],
  };
}

/** pendingBatch 持久化结构（§4.12） */
export interface PendingBatch {
  decisionId: string;
  items: Array<{ toolCallId: string; toolName: string; input: unknown }>;
}
