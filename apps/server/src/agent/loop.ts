import { presentDiagram } from '../lib/teaching-graphic';
import { canReuseLesson } from './lesson-reuse';
import { Diagram } from '@luma/shared';
import { ApiError, studentFailureMessage } from '../lib/errors';
import { createHash, randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { activeControllers, RunStoppedError, withActiveRun } from './run-guard';
import type { StreamEvent } from '@luma/shared';
import { aggregateJobUsage, reserveRunModel } from '../lib/model-accounting';
import { db } from '../lib/db';
import { env } from '../lib/env';
import type { EventEmitter } from '../lib/sse';
import { nextAgentStep, type AgentStep, type ModelMessage, type ModelStepTiming, type ToolCall } from '../lib/model';
import { assembleSystem, learningData, budgetContext, ContextBudgetError } from './context';
import {
  clearFailure,
  recordFailure,
  ModelBudgetError,
  correctionAllowed,
  countersFrom,
  initialCounters,
  recordCorrection,
  settleModelRequest,
  spendDecision,
  spendToolRound,
  type RunCounters,
} from './limits';
import { mockClarify, mockGuide, mockSolution } from './mock';
import { buildPolicy } from './policy';
import { saveTeachingUpdate } from './teaching-state';
import { applyTeachingMemory, TeachingMemoryCapacityError } from './teaching-memory';
import { observeReadback, validateReadback } from './readback';
import { assistantToolCallsMessage, correctionMessage, toolResultsMessage } from './protocol';
import { executeBatch } from './tool-executor';
import { nativeToolSet } from './tools';
import { taskFrameFrom, type PendingBatch, type TaskFrame } from './types';
import { conditionCorrectionFromStudent, isScopeConfirmation, lessonGenerationAllowed, selectTeachingGoals, solutionRequestedFromStudent, validateDiagramPlan, validateDiagramReply } from './teaching-entry';
import { textOf } from './blocks';
import { prefixCacheKey, prepareContextMemory } from './context-memory';
import { CompactionError } from './compaction';
import { MATH_PROFILE, UNCONFIGURED_PROFILE } from './content-profile';
import { LearningUpdateError, saveLearningUpdate, learningRouteView, assertReplyLearningFocus } from '../services/learning-route';
import { validateLearningIntent } from './learning-contracts';
import { observeToolProgress } from './progress';
import { recordLearningCompletion } from '../services/summary-card';
import { canUseExactMathStream, learningFacts, mathDraftSystem, mathDraftTools, mathStreamSystem, mathStreamTools, createMathReviewGate, mathReviewData, mathReviewSystem, mathReviewTools, needsMathReview, validateReviewedLearning, type MathReviewRecord } from './math-review';
import { inspectStudentMath } from './math-check';
import { assertContextWindow, modelContextWindow, modelInputTokens } from '../lib/model-context';

/**
 * 驱动器（设计文档 §4.12）：唯一的循环所有者。
 * 领取租约 → 恢复点先完成工具批次 → 决策 → respond 校验提交 / 工具批次保存 → 停靠或继续。
 * 状态、协议、计数全部落库；进程崩溃后由租约过期重新领取，不精确续跑。
 */


const asJson = (value: unknown): Prisma.InputJsonValue => value as Prisma.InputJsonValue;

export async function drive(runId: string, emit?: EventEmitter, signal?: AbortSignal): Promise<void> {
  const owner = `drive-${randomUUID()}`;
  // 原子领取会话执行权与运行租约；抢不到即退出（§4.12 claim）
  const claimed = await db.agentRun.updateMany({
    where: {
      id: runId,
      status: { in: ['running', 'waiting_job'] },
      OR: [{ leaseUntil: null }, { leaseUntil: { lt: new Date() } }],
    },
    data: { status: 'running', leaseBy: owner, leaseUntil: new Date(Date.now() + env().RUN_LEASE_MS) },
  });
  if (claimed.count === 0) return;

  const controller = new AbortController();
  activeControllers.set(runId, controller);
  const onDisconnect = () => controller.abort(new Error('客户端已停止接收'));
  signal?.addEventListener('abort', onDisconnect, { once: true });
  if (signal?.aborted) onDisconnect();
  let checking = false;
  const heartbeat = setInterval(async () => {
    if (checking) return;
    checking = true;
    try {
      const current = await db.agentRun.findUnique({ where: { id: runId } });
      if (!current || current.status !== 'running' || current.leaseBy !== owner ||
        (current.deadlineAt && current.deadlineAt.getTime() <= Date.now())) {
        controller.abort(new Error('运行已停止或超时'));
        return;
      }
      const renewed = await db.agentRun.updateMany({
        where: { id: runId, status: 'running', leaseBy: owner, leaseUntil: { gt: new Date() } },
        data: { leaseUntil: new Date(Date.now() + env().RUN_LEASE_MS) },
      });
      if (renewed.count !== 1) controller.abort(new Error('执行租约失效'));
    } catch (err) {
      controller.abort(err);
    } finally { checking = false; }
  }, Math.min(1000, Math.max(20, Math.floor(env().RUN_LEASE_MS / 3))));
  let partialText = '';
  let partialThinking = '';
  let partialMessageId: string | undefined;
  let savedAt = 0, savedLength = 0, savedThinkingLength = 0;
  async function savePartial(text: string) {
    await withActiveRun(runId, owner, async (tx) => {
      const content = { blocks: [{ type: 'text', text }], ...(partialThinking ? { reasoningSummary: partialThinking } : {}) };
      if (partialMessageId) await tx.message.update({ where: { id: partialMessageId }, data: { content } });
      else {
        const run = await tx.agentRun.findUniqueOrThrow({ where: { id: runId } });
        const row = await tx.message.create({ data: { conversationId: run.conversationId, subjectId: run.subjectId,
          subjectRevisionId: run.subjectRevisionId, runId, role: 'assistant', status: 'incomplete', content } });
        partialMessageId = row.id;
      }
    });
    savedAt = Date.now(); savedLength = text.length; savedThinkingLength = partialThinking.length;
  }
  async function resetPartial() {
    if (partialMessageId) await withActiveRun(runId, owner, (tx) => tx.message.deleteMany({ where: { id: partialMessageId, status: 'incomplete' } }));
    if (partialText) emit?.({ type: 'text.reset', runId });
    emit?.({ type: 'thinking.reset', runId });
    partialText = ''; partialThinking = ''; partialMessageId = undefined; savedLength = 0; savedThinkingLength = 0;
  }
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const initial = await db.agentRun.findUnique({ where: { id: runId } });
    timeout = setTimeout(() => controller.abort(new Error('本轮运行超时')),
      Math.max(1, (initial?.deadlineAt?.getTime() ?? Date.now() + env().TURN_TOTAL_MS) - Date.now()));
    for (; ;) {
      controller.signal.throwIfAborted();
      const run = await db.agentRun.findUnique({ where: { id: runId } });
      if (!run || !['running', 'waiting_job'].includes(run.status) || run.leaseBy !== owner) return;
      // assertActive：取消、时限、预算（取消由状态条件检查实现）
      if (run.deadlineAt && run.deadlineAt.getTime() < Date.now()) {
        await failRun(runId, 'LIMIT', '本轮运行超时，可重试', true, emit, owner);
        return;
      }
      await db.agentRun.updateMany({
        where: { id: runId, leaseBy: owner },
        data: { leaseUntil: new Date(Date.now() + env().RUN_LEASE_MS) },
      });

      const counters = countersFrom(run.counters);
      counters.background = aggregateJobUsage(await db.generationJob.findMany({ where: { runId }, select: { counters: true } }));
      const protocol = ((run.protocol ?? []) as ModelMessage[]).slice();
      const taskFrame = taskFrameFrom(run.taskFrame);
      const conversation = await db.conversation.findUnique({
        where: { id: run.conversationId },
        select: { userId: true },
      });
      if (!conversation) {
        await failRun(runId, 'INTERNAL', '会话不存在', false, emit, owner);
        return;
      }
      const policy = await buildPolicy({
        conversationId: run.conversationId,
        subjectId: run.subjectId,
        action: taskFrame.action,
        solutionRequested: taskFrame.solutionRequested,
        focus: taskFrame.focus,
      });
      if (taskFrame.contentProfile?.id === 'unconfigured') policy.allowedTools = policy.allowedTools.filter((name) => !['createLesson', 'createPractice', 'createSummaryCard'].includes(name));

      // 恢复点：先完成已有工具批次，不能重发模型请求跳过旧结果（§4.12）
      if (run.pendingBatch) {
        const batch = run.pendingBatch as unknown as PendingBatch;
        const outcome = await executeBatch(
          { userId: conversation.userId, conversationId: run.conversationId, runId, leaseOwner: owner, policy, counters },
          batch,
        );

        if (outcome.kind === 'waiting' && taskFrame.backgroundMaterials) {
          markGoalsStarted(taskFrame, outcome.jobs);
          taskFrame.goals.forEach((g) => { g.background = true; });
          protocol.push(toolResultsMessage(outcome.jobs.map((j) => ({ toolCallId: j.toolCallId,
            toolName: batch.items.find((i) => i.toolCallId === j.toolCallId)!.toolName,
            value: { ok: true, status: 'queued', jobId: j.jobId, instruction: '材料后台生成中，先给不依赖图片的简短引导并respond结束，不等待或宣称已生成' } }))));
          await withActiveRun(runId, owner, (tx) => tx.agentRun.update({ where: { id: runId }, data: { pendingBatch: Prisma.DbNull,
            waitingJobIds: [], taskFrame: asJson(taskFrame), protocol: asJson(protocol), counters: asJson(counters) } }));
          for (const job of outcome.jobs) emit?.({ type: 'job.created', runId, jobId: job.jobId, artifactId: job.artifactId, artifactType: job.artifactType as 'lesson' | 'exercise_set' });
          continue;
        }
        if (outcome.kind === 'waiting') {
          // 长工具进入 waiting_job：释放前台连接，不保持模型空转（§4.5）
          markGoalsStarted(taskFrame, outcome.jobs);
          await withActiveRun(runId, owner, async (tx) => tx.agentRun.update({
            where: { id: runId },
            data: {
              status: 'waiting_job', waitingJobIds: outcome.jobIds, taskFrame: asJson(taskFrame),
              counters: asJson(counters), leaseBy: null, leaseUntil: null
            },
          }));
          for (const job of outcome.jobs) {
            if (job.artifactId) {
              emit?.({ type: 'artifact.updated', runId, subjectId: run.subjectId, subjectRevisionId: run.subjectRevisionId!, artifactId: job.artifactId, artifactType: job.artifactType as 'lesson' | 'exercise_set' | 'summary_card', status: 'generating' });
            }
            emit?.({ type: 'job.created', runId, jobId: job.jobId, artifactId: job.artifactId, artifactType: (job.artifactType as 'lesson' | 'exercise_set' | 'summary_card') ?? null });
          }
          emit?.({ type: 'run.waiting', runId, waiting: 'job', jobIds: outcome.jobIds });
          return; // 不保持调用栈或模型连接
        }

        // 全部结果就绪：按 toolCallId 补回结果，才允许下一次决策（§4.13）
        const noProgress = observeToolProgress(counters, batch.decisionId, batch.items, outcome.results);
        protocol.push(toolResultsMessage(outcome.results));
        const quotaFailure = outcome.results.map((result) => result.value as { ok?: boolean; code?: string; message?: string })
          .find((value) => value?.ok === false && value.code === 'MODEL_QUOTA');
        if (quotaFailure) {
          await withActiveRun(runId, owner, (tx) => tx.agentRun.update({ where: { id: runId },
            data: { pendingBatch: Prisma.DbNull, waitingJobIds: [], protocol: asJson(protocol), counters: asJson(counters) } }));
          await failRun(runId, 'MODEL_QUOTA', studentFailureMessage('MODEL_QUOTA', quotaFailure.message), false, emit, owner);
          return;
        }
        observeReadback(taskFrame, outcome.results);
        mergeGoalCompletions(taskFrame, outcome.results);
        for (const r of outcome.results) {
          const value = r.value as { ok?: boolean; code?: string };
          if (value?.ok === false) {
            const input = batch.items.find((item) => item.toolCallId === r.toolCallId)?.input;
            const key = createHash('sha256').update(JSON.stringify([r.toolName, input, value.code])).digest('hex');
            if (recordFailure(counters, key)) {
              await withActiveRun(runId, owner, (tx) => tx.agentRun.update({ where: { id: runId }, data: { counters: asJson(counters) } }));
              await failRun(runId, 'NO_PROGRESS', '相同工具连续失败，已停止自动尝试，请调整输入后重试', false, emit, owner); return;
            }
          } else clearFailure(counters);
        }
        await withActiveRun(runId, owner, (tx) => tx.agentRun.update({
          where: { id: runId },
          data: {
            pendingBatch: Prisma.DbNull,
            waitingJobIds: [],
            protocol: asJson(protocol),
            taskFrame: asJson(taskFrame),
            counters: asJson(counters),
          },
        }));
        if (noProgress) {
          await failRun(runId, 'NO_PROGRESS', '多次工具调用没有获得新信息，已停止自动尝试；请补充信息后继续', false, emit, owner);
          return;
        }
        for (const r of outcome.results) {
          const value = r.value as { ok?: boolean };
          emit?.({ type: 'tool.finished', runId, toolExecutionId: r.toolCallId, ok: value?.ok !== false });
        }
        continue;
      }

      if (run.status === 'waiting_job') {
        // 等待态但没有 pendingBatch：状态不一致，交还调度器
        await db.agentRun.updateMany({
          where: { id: runId, leaseBy: owner },
          data: { status: 'waiting_job', leaseBy: null, leaseUntil: null },
        });
        return;
      }

      // ---- 决策步骤 ----
      if (!spendDecision(counters)) {
        await failRun(runId, 'LIMIT', '本轮决策步数已达保护上限', false, emit, owner);
        return;
      }
      const planning = !taskFrame.planned;
      let tools = nativeToolSet(planning, lessonGenerationAllowed(taskFrame) ? policy.allowedTools : policy.allowedTools.filter((name) => name !== 'createLesson'));
      const [facts, baseSystem] = await Promise.all([
        learningData(policy, conversation.userId, run.conversationId, taskFrame, runId),
        assembleSystem(policy, taskFrame),
      ]);
      const requestMessage = run.userMessageId ? await db.message.findUnique({ where: { id: run.userMessageId }, select: { content: true } }) : null;
      const studentText = textOf(requestMessage?.content);
      const acknowledgement = /^(?:我懂了|懂了|明白了)[。！!\s]*$/.test(studentText.trim());
      const factData = learningFacts(facts);
      const withRoute = Boolean((factData?.learningRoute as { currentNodeId?: string } | undefined)?.currentNodeId)
        && !policy.allowSolution && !policy.focus.attemptId && !policy.focus.sectionId;
      const allowInitialCheck = !taskFrame.guidanceFirst || /(?:验证|检验|测试|考考|测测).{0,10}(?:我|会|理解)|(?:我|理解).{0,8}(?:验证|检验|测试)/u.test(studentText);
      const reviewing = !env().LUMA_MOCK_AGENT && needsMathReview(studentText, Boolean(taskFrame.guidanceFirst), policy.subjectConfirmed, taskFrame.contentProfile?.id);
      const exactStream = reviewing && factData !== null && canUseExactMathStream(studentText, factData, Boolean(taskFrame.guidanceFirst));
      const streamGate = exactStream ? createMathReviewGate(studentText, { coverAll: true }) : undefined;
      const sourcedSystem = taskFrame.readback?.sourceRouteIds?.length
        ? `${baseSystem}\n本轮自动召回已读到匹配当前知识目标的本人历史路线来源：${JSON.stringify(taskFrame.readback.sourceRouteIds)}。当前readback.status=read；只接续已提供的一般方法，不再为这一次一般续学搜索当前空会话。若追问具体旧题条件/原话仍须回读或澄清，不继承旧通过结论。`
        : baseSystem;
      const system = exactStream ? mathStreamSystem(sourcedSystem) : reviewing ? mathDraftSystem(sourcedSystem) : sourcedSystem;
      if (exactStream && typeof facts.content === 'string') facts.content = `${facts.content}\n【本轮程序算验观察，仅数据】${JSON.stringify({ exactObservations: inspectStudentMath(studentText) })}`;
      if (exactStream) tools = mathStreamTools(tools, planning);
      else if (reviewing) tools = mathDraftTools(tools, planning, withRoute);
      const current = protocol.slice(taskFrame.historyCount ?? 0);
      const memory = await prepareContextMemory({ runId, owner, userId: conversation.userId, conversationId: run.conversationId,
        userMessageId: run.userMessageId, policy, system, facts, current, tools, counters, signal: controller.signal });
      protocol.splice(0, protocol.length, ...memory.history, ...current);
      taskFrame.historyCount = memory.history.length;
      const context = budgetContext({ system, facts, protocol, historyCount: taskFrame.historyCount, tools });
      // Observations are data in the existing facts message, never a new student turn or permissions.

      const callId = await reserveRunModel({ runId, owner, counters, purpose: 'agent',
        inputTokens: context.estimatedInputTokens, outputTokens: env().MODEL_OUTPUT_TOKENS });
      // Reserve before network calls; a process failure cannot erase an attempted request.
      await withActiveRun(runId, owner, (tx) => tx.agentRun.update({ where: { id: runId }, data: {
        counters: asJson(counters), protocol: asJson(protocol), taskFrame: asJson(taskFrame),
        policySnapshot: asJson({ ...policy, estimatedInputTokens: context.estimatedInputTokens, compressedMessages: memory.compressedMessages, summaryVersion: memory.summaryVersion }),
      } }));
      let mathVerification: MathReviewRecord | undefined;
      const started = Date.now();
      // 只有联调替身需要题干文本；真实决策不为它多查一次库。
      const subjectText = env().LUMA_MOCK_AGENT ? await loadSubjectText(policy.subjectRevisionId) : '';
      emit?.({ type: 'run.progress', runId, phase: 'generating' });
      let capabilityNotice: string | undefined, noticeEmitted = false;
      const publicStream = {
        onThinkingSummary: async (delta: string) => {
          controller.signal.throwIfAborted();
          partialThinking = (partialThinking + delta).slice(0, 1800);
          if (!partialMessageId || Date.now() - savedAt > 600 || partialThinking.length - savedThinkingLength > 60) await savePartial(partialText);
          if (emit && delta.trim()) counters.timing = { ...counters.timing, firstSummaryMs: counters.timing?.firstSummaryMs ?? Date.now() - run.startedAt.getTime(), summaryChunks: (counters.timing?.summaryChunks ?? 0) + 1 };
          emit?.({ type: 'thinking.summary', runId, delta });
        },
        onText: async (delta: string) => {
          if (capabilityNotice && !noticeEmitted) { delta = `${capabilityNotice}\n\n${delta}`; noticeEmitted = true; }
          controller.signal.throwIfAborted(); partialText += delta;
          if (emit) {
            if (!partialMessageId || Date.now() - savedAt > 600 || partialText.length - savedLength > 300) await savePartial(partialText);
            if (delta.trim() && !counters.timing?.firstTeachingEmittedAt) counters.timing = { ...counters.timing, firstTeachingEmittedAt: Date.now(), firstTeachingMs: Date.now() - run.startedAt.getTime() };
            if (delta) counters.timing = { ...counters.timing, textChunks: (counters.timing?.textChunks ?? 0) + 1 };
            emit({ type: 'text.delta', runId, delta });
          }
        },
        onReset: async () => { noticeEmitted = false; await resetPartial(); },
      };
      const modelTiming: ModelStepTiming = {};
      let step = await nextAgentStep({ purpose: 'agent', allowInitialCheck, requirePlan: planning, requireLearningFocus: withRoute, timing: modelTiming, system, messages: context.messages, tools, forceRespond: acknowledgement,
        cacheKey: prefixCacheKey(conversation.userId, run.conversationId), abortSignal: controller.signal,
        ...(!reviewing || exactStream ? publicStream : {}),
        ...(streamGate ? { respondGate: streamGate.validate } : {}),
        mock: planning ? { kind: 'plan', plan: { contentProfileId: 'math', learningIntent: 'none', goals: [], memories: [] }, calls: [{ toolCallId: `plan_${randomUUID()}`, toolName: 'planTurn', input: { contentProfileId: 'math', learningIntent: 'none', goals: [], memories: [] } }] }
          : env().LUMA_MOCK_AGENT ? mockStep(policy, taskFrame, subjectText) : undefined,
      });
      settleModelRequest(counters, callId, step.usage);
      counters.calls.push({ purpose: 'agent', model: env().LUMA_MOCK_AGENT ? 'mock' : env().LUMA_MODEL_ID,
        attempt: counters.modelRequests.agent!, durationMs: Date.now() - started, timing: modelTiming,
        inputTokens: step.usage?.inputTokens ?? null, outputTokens: step.usage?.outputTokens ?? null,
        cachedInputTokens: step.usage?.cachedInputTokens ?? null,
        ...(step.kind === 'issue' ? { error: step.code } : {}) });
      await withActiveRun(runId, owner, (tx) => tx.agentRun.update({ where: { id: runId }, data: { counters: asJson(counters) } }));
      controller.signal.throwIfAborted();

      if (exactStream && step.kind === 'respond') mathVerification = streamGate?.record;
      if (reviewing && !exactStream && step.kind === 'respond') {
        const draft = step;
        const support = draft.plan?.diagramSupport ?? taskFrame.diagramSupport;
        capabilityNotice = support?.status === 'unsupported' ? support.reason : undefined;
        const reviewSystem = mathReviewSystem(await assembleSystem(policy, taskFrame, true)) + (capabilityNotice ? '\n本轮图示能力限制由程序单独显示在正文前。你的content从替代文字说明开始，不重复候选中有关绘图能力的整段限制，不声称创建/生成图文。' : ''), reviewTools = mathReviewTools(withRoute);
        const messages: ModelMessage[] = [...context.messages, mathReviewData(studentText, draft)];
        // One correction inside the review only. Never replay material tools or expose the draft on failure.
        for (let attempt = 0; attempt < 2; attempt++) {
          const estimate = modelInputTokens({ system: reviewSystem, messages, tools: reviewTools });
          assertContextWindow(estimate, env().MODEL_OUTPUT_TOKENS, modelContextWindow());
          const reviewCallId = await reserveRunModel({ runId, owner, counters, purpose: 'math_review', inputTokens: estimate, outputTokens: env().MODEL_OUTPUT_TOKENS });
          const gate = createMathReviewGate(studentText), reviewStarted = Date.now();
          const reviewTiming: ModelStepTiming = {};
          const reviewed = await nextAgentStep({ purpose: 'math_review', allowInitialCheck, requireLearningFocus: withRoute, timing: reviewTiming, forceRespond: true, system: reviewSystem, messages, tools: reviewTools,
            cacheKey: prefixCacheKey(conversation.userId, run.conversationId), abortSignal: controller.signal,
            respondGate: (raw, final) => gate.validate(raw, final), ...publicStream });
          settleModelRequest(counters, reviewCallId, reviewed.usage);
          counters.calls.push({ purpose: 'math_review', model: env().LUMA_MODEL_ID, attempt: counters.modelRequests.math_review!,
            durationMs: Date.now() - reviewStarted, timing: reviewTiming, inputTokens: reviewed.usage?.inputTokens ?? null,
            outputTokens: reviewed.usage?.outputTokens ?? null, cachedInputTokens: reviewed.usage?.cachedInputTokens ?? null,
            ...(reviewed.kind === 'issue' ? { error: `${reviewed.code}:${reviewed.message.slice(0, 500)}` } : {}) });
          const accepted = validateReviewedLearning(gate.record, reviewed);
          await withActiveRun(runId, owner, (tx) => tx.agentRun.update({ where: { id: runId }, data: { counters: asJson(counters) } }));
          controller.signal.throwIfAborted();
          if (accepted && reviewed.kind === 'respond') {
            mathVerification = gate.record;
            // The reviewer cannot grant new material/solution permissions via a new plan.
            step = { ...reviewed, plan: draft.plan,
              // Route creation describes the main teaching goal, not a pass.
              // Preserve it when the reply-only reviewer omits metadata; never
              // inherit an unreviewed evaluation of a student's understanding.
              learning: reviewed.learning ?? (draft.learning?.action === 'create' ? draft.learning : undefined) };
            break;
          }
          noticeEmitted = false; await resetPartial();
          if (reviewed.kind === 'issue' && !reviewed.code.startsWith('PROTOCOL')) {
            await failRun(runId, reviewed.code, reviewed.message, reviewed.retryable, emit, owner);
            return;
          }
          const protocolFailure = reviewed.kind === 'issue' && reviewed.code.startsWith('PROTOCOL');
          if (attempt === 0 && (protocolFailure || reviewed.kind !== 'issue')) {
            if (reviewed.kind === 'issue' && reviewed.rejectedCalls?.length) messages.push(assistantToolCallsMessage(reviewed.rejectedCalls),
              toolResultsMessage(reviewed.rejectedCalls.map((call) => ({ toolCallId: call.toolCallId, toolName: call.toolName,
                value: { ok: false, code: reviewed.code, message: reviewed.message, instruction: '此候选未发布。只修正具体错误并再次调用respond，不改变原题系数或学生当前学习焦点。' } }))));
            messages.push(correctionMessage(reviewed.kind === 'issue' ? reviewed.message : '核验结论与学习评价不一致或未调用respond；只修正回复，不执行业务工具。'));
            continue;
          }
          await failRun(runId, 'MATH_REVIEW', '这次还不能确认解答是否成立，已有题目和作答已保留；可以继续讨论具体一步。', true, emit, owner);
          return;
        }
      }

      // Capability feedback is a real server status, not model thinking. Keep it
      // independent of the reviewer's wording rather than retrying a paid request
      // just to copy an already saved limitation byte-for-byte.
      if (capabilityNotice && step.kind === 'respond') step = { ...step,
        content: [{ type: 'paragraph', text: capabilityNotice }, ...(step.content ?? [{ type: 'paragraph', text: step.text }])],
        text: `${capabilityNotice}\n\n${step.text}` };

      if (step.kind === 'plan' || (step.kind === 'respond' && step.plan)) {
        if (step.kind === 'plan' && !planning) { await failRun(runId, 'PROTOCOL', '本轮目标已记录，不能重复规划', false, emit, owner); return; }
        const plan = step.plan!;
        const diagramIssue = validateDiagramPlan(taskFrame, plan);
        if (diagramIssue) {
          await resetPartial();
          if (!correctionAllowed(counters)) { await failRun(runId, 'PROTOCOL', '这次图解暂未完成，原问题已保留；可以继续用文字讨论。', true, emit, owner); return; }
          recordCorrection(counters); protocol.push(correctionMessage(diagramIssue.message));
          await withActiveRun(runId, owner, (tx) => tx.agentRun.update({ where: { id: runId }, data: { counters: asJson(counters), protocol: asJson(protocol) } }));
          continue;
        }
        taskFrame.diagramSupport = plan.diagramSupport ?? taskFrame.diagramSupport;
        taskFrame.contentProfile = plan.contentProfileId === 'math' ? MATH_PROFILE : UNCONFIGURED_PROFILE;
        taskFrame.learningIntent = plan.learningIntent;
        const request = run.userMessageId ? await db.message.findUnique({ where: { id: run.userMessageId }, select: { content: true } }) : null;
        const requestText = textOf(request?.content);
        // A scope-confirmation button may continue an original explicit request, but never creates one.
        // Only the student's own words count: the button text and the recognized problem text are never a request.
        const studentWords = taskFrame.guidanceFirst && isScopeConfirmation(requestText) ? await loadStudentRequest(run.subjectRevisionId) : requestText;
        const goals = policy.subjectConfirmed && taskFrame.contentProfile.id === 'math' ? selectTeachingGoals(taskFrame, plan.goals, studentWords) : [];
        taskFrame.conditionCorrection = conditionCorrectionFromStudent(studentWords, plan);
        taskFrame.memoryCandidates = plan.memories;
        taskFrame.planned = true; taskFrame.goals = taskFrame.conditionCorrection ? [] : goals;
        taskFrame.solutionRequested = !taskFrame.conditionCorrection && policy.subjectConfirmed && solutionRequestedFromStudent(studentWords, plan);
        taskFrame.kind = goals.length ? 'material' : taskFrame.solutionRequested ? 'solution' : 'chat';
        if (step.kind === 'plan') protocol.push(assistantToolCallsMessage(step.calls), toolResultsMessage([{ toolCallId: step.calls[0]!.toolCallId, toolName: 'planTurn',
          value: { ok: true, contentProfile: taskFrame.contentProfile, learningIntent: taskFrame.learningIntent, goals: taskFrame.goals, solutionRequested: taskFrame.solutionRequested,
            lessonAdvice: '只有已核验学生请求/同意的lesson才可执行。若建议图解，请在正文询问并在respond.lessonOffer记录，等待学生决定；学生拒绝或只作答则继续引导。' } }]));
        await withActiveRun(runId, owner, async (tx) => {
          if (run.subjectRevisionId && run.userMessageId && taskFrame.memoryCandidates?.length) {
            taskFrame.memoryWrite = await applyTeachingMemory(tx, {
              revisionId: run.subjectRevisionId, userMessageId: run.userMessageId, messageId: run.userMessageId, policy,
              operations: taskFrame.memoryCandidates.map((m) => ({ ...m, action: 'add' as const, source: 'student' as const })),
            });
          }
          await tx.toolExecution.create({ data: { runId, decisionId: `${runId}:d${counters.decisions}`, toolCallId: step.kind === 'plan' ? step.calls[0]!.toolCallId : `${runId}:inline-plan:${counters.decisions}`,
            tool: 'planTurn', batchOrder: 0, status: 'succeeded', resultRef: asJson({ contentProfile: taskFrame.contentProfile, learningIntent: taskFrame.learningIntent, goals, solutionRequested: taskFrame.solutionRequested }), durationMs: Date.now() - started } });
          await tx.agentRun.update({ where: { id: runId }, data: { taskFrame: asJson(taskFrame), protocol: asJson(protocol) } });
        });
        if (step.kind === 'plan') continue;
        Object.assign(policy, await buildPolicy({ conversationId: run.conversationId, subjectId: run.subjectId, action: taskFrame.action, solutionRequested: taskFrame.solutionRequested, focus: taskFrame.focus }));
      }
      // Reading facts is allowed before classifying the new turn; it cannot grant material/answer permissions.
      const readingBeforePlan = step.kind === 'tool_calls' && step.calls.length > 0 && step.calls.every((call) => call.toolName === 'readLearningContext');
      if (planning && step.kind !== 'issue' && step.kind !== 'respond' && !readingBeforePlan) { await resetPartial(); await failRun(runId, 'PROTOCOL', '目标决策未完成，请重试', true, emit, owner); return; }

      if (step.kind === 'respond') {
        if (!env().LUMA_MOCK_AGENT && policy.subjectConfirmed && taskFrame.contentProfile?.id === 'math'
          && step.learning?.action === 'update' && step.learning.check?.action === 'evaluate'
          && step.learning.check.evaluation === 'pass' && mathVerification?.studentVerdict !== 'correct') {
          await resetPartial();
          await failRun(runId, 'MATH_REVIEW', '目前的作答还不足以确认已经掌握，已有记录保留；可以继续解释你的依据。', true, emit, owner);
          return;
        }
        if (taskFrame.backgroundMaterials && !taskFrame.conditionCorrection && taskFrame.readback?.status !== 'pending') {
          const pending = taskFrame.goals.filter((g) => !g.startedJobId && !g.completedArtifactId && !g.failure);
          if (pending.length) {
            taskFrame.goals.forEach((g) => { g.background = true; });
            await withActiveRun(runId, owner, (tx) => tx.agentRun.update({ where: { id: runId }, data: { taskFrame: asJson(taskFrame) } }));
            const materialPolicy = await buildPolicy({ conversationId: run.conversationId, subjectId: run.subjectId,
              action: taskFrame.action, solutionRequested: taskFrame.solutionRequested, focus: taskFrame.focus });
            const queued = await executeBatch({ userId: conversation.userId, conversationId: run.conversationId, runId, leaseOwner: owner, policy: materialPolicy, counters }, {
              decisionId: `${runId}:delivery`, items: pending.map((g) => ({ toolCallId: `${runId}:delivery:${g.type}`,
                toolName: g.type === 'lesson' ? 'createLesson' : 'createPractice',
                input: g.type === 'lesson' ? { target: g.target ?? '围绕当前卡点讲解', ...(taskFrame.focus?.sectionId ? { sectionRef: taskFrame.focus.sectionId } : {}) }
                  : { count: g.count ?? 2, difficulty: g.difficulty ?? 'basic' } })) });
            if (queued.kind === 'waiting') {
              markGoalsStarted(taskFrame, queued.jobs);
              for (const job of queued.jobs) emit?.({ type: 'job.created', runId, jobId: job.jobId, artifactId: job.artifactId, artifactType: job.artifactType as 'lesson' | 'exercise_set' });
            } else {
              mergeGoalCompletions(taskFrame, queued.results);
              for (const result of queued.results) if ((result.value as { ok?: boolean }).ok === false) {
                const goal = taskFrame.goals.find((g) => g.type === (result.toolName === 'createLesson' ? 'lesson' : 'practice'));
                if (goal) goal.failure = true;
              }
            }
          }
        }
        const requiresEvidence = taskFrame.conditionCorrection || taskFrame.readback?.status === 'pending';
        const validation = validateDiagramReply(taskFrame, step.text) ?? (requiresEvidence && step.learning ? { ok: false as const, message: '先回读/澄清或确认题干更正，不得同时保存学习路线或验证结果' } : validateReadback(taskFrame, step) ?? (requiresEvidence ? { ok: true as const } : validateLearningIntent(taskFrame, policy, step.learning) ?? await validateRespond(step.disposition, taskFrame)));
        if (!validation.ok) {
          // finish 条件不满足：协议校正，有限次（§4.11）
          await resetPartial();
          if (correctionAllowed(counters)) {
            recordCorrection(counters);
            protocol.push(correctionMessage(validation.message));
            await withActiveRun(runId, owner, (tx) => tx.agentRun.update({
              where: { id: runId },
              data: { protocol: asJson(protocol), counters: asJson(counters) },
            }));
            continue;
          }
          await failRun(runId, 'PROTOCOL', validation.message, true, emit, owner);
          return;
        }

        // 结构化正文校验后保存；text仅为历史上下文的兼容投影。
        const blocks: unknown[] = [{ type: 'text', text: step.text }];
        for (const goal of taskFrame.goals) {
          if (goal.completedArtifactId) {
            blocks.push({ type: 'artifact', artifactId: goal.completedArtifactId, artifactType: goal.type === 'lesson' ? 'lesson' : goal.type === 'summary_card' ? 'summary_card' : 'exercise_set', status: 'published' });
          }
        }
        if (!policy.subjectConfirmed && policy.subjectRevisionId) {
          const subject = await db.subjectRevision.findUnique({ where: { id: policy.subjectRevisionId } });
          if (subject) {
            blocks.push({ type: 'clarification', subjectRevisionId: subject.id, version: subject.version, text: step.text, tags: subject.tags });
          }
        }

        const inlineDiagrams: import('@luma/shared').Diagram[] = [];
        for (const ref of step.diagramRefs ?? []) {
          const artifact = await db.artifact.findFirst({ where: { id: ref.artifactId, version: ref.artifactVersion, type: 'lesson',
            subjectRevisionId: policy.subjectRevisionId ?? '', conversationId: run.conversationId, publishStatus: 'published' } });
          const origin = artifact?.jobId ? await db.generationJob.findUnique({ where: { id: artifact.jobId }, select: { payload: true } }) : null;
          if (!artifact || !canReuseLesson(policy, origin?.payload)) continue;
          const raw = (artifact.content as { lesson?: { diagrams?: Array<{ sectionId: string; content: unknown }> } }).lesson?.diagrams?.find((d) => d.sectionId === ref.sectionId)?.content;
          const diagram = Diagram.safeParse(raw);
          if (diagram.success) inlineDiagrams.push(await presentDiagram(diagram.data));
        }
        const nextStatus = step.disposition === 'finish' ? 'completed' : 'waiting_user';
        let route: Awaited<ReturnType<typeof saveLearningUpdate>> = null;
        let completion: Awaited<ReturnType<typeof recordLearningCompletion>> = null;
        try { await withActiveRun(runId, owner, async (tx) => {
          const data = { content: { blocks, ...(step.reasoningSummary ? { reasoningSummary: step.reasoningSummary } : partialThinking ? { reasoningSummary: partialThinking } : {}), ...(inlineDiagrams.length ? { inlineDiagrams } : {}), ...(step.content ? { reply: step.content } : {}), focus: taskFrame.focus ?? {}, containsSolution: policy.allowSolution,
            ...(mathVerification ? { mathVerification } : {}),
            ...(step.learningFocusNodeId ? { learningFocusNodeId: step.learningFocusNodeId } : {}),
            ...(policy.subjectConfirmed && step.lessonOffer ? { lessonOffer: step.lessonOffer } : {}),
            learningAssistance: policy.allowSolution ? 'solution' : step.assistance ?? 'explanation' } as Prisma.InputJsonValue, status: 'complete' as const };
          const savedMessage = partialMessageId ? await tx.message.update({ where: { id: partialMessageId }, data })
          : await tx.message.create({ data: { conversationId: run.conversationId, subjectId: run.subjectId, role: 'assistant',
            runId, subjectRevisionId: run.subjectRevisionId, ...data } });
          if (run.subjectRevisionId && taskFrame.action !== 'generate_summary_card') route = await saveLearningUpdate(tx, { revisionId: run.subjectRevisionId, conversationId: run.conversationId,
            userId: conversation.userId, runId, userMessageId: run.userMessageId, messageId: savedMessage.id,
            policy, profile: taskFrame.contentProfile ?? MATH_PROFILE, update: step.learning, assistance: step.assistance });
          if (withRoute && run.subjectRevisionId && step.learning?.action !== 'create') {
            assertReplyLearningFocus(route ?? await learningRouteView(tx, run.subjectRevisionId), step.learningFocusNodeId);
          }
          if (run.subjectRevisionId && taskFrame.action !== 'generate_summary_card') taskFrame.memoryWrite = await saveTeachingUpdate(tx, { revisionId: run.subjectRevisionId, userMessageId: run.userMessageId,
            messageId: savedMessage.id, policy, update: step.teaching,
            candidates: taskFrame.memoryCandidates?.map((m) => ({ ...m, action: 'add' as const, source: 'student' as const })) });
          if (run.subjectRevisionId && route && step.learning?.action === 'update' && step.learning.check?.action === 'evaluate' && step.learning.check.evaluation === 'pass') {
            completion = await recordLearningCompletion(tx, { runId, messageId: savedMessage.id, conversationId: run.conversationId,
              revisionId: run.subjectRevisionId, subjectId: run.subjectId, userId: conversation.userId,
              checkId: step.learning.check.checkId, profile: taskFrame.contentProfile ?? MATH_PROFILE });
            if (completion) await tx.message.update({ where: { id: savedMessage.id }, data: {
              content: { ...data.content as object, learningCompletion: completion } as Prisma.InputJsonValue } });
          }
          await updateStage(tx, run.conversationId, policy, taskFrame);
          await tx.agentRun.update({
            where: { id: runId },
            data: {
              status: nextStatus, finishedAt: new Date(), counters: asJson({ ...counters, timing: { ...counters.timing, replyCompletedAt: Date.now() } }),
              usage: step.usage ? asJson(step.usage) : undefined, pendingBatch: Prisma.DbNull, waitingJobIds: [], taskFrame: asJson(taskFrame)
            },
          });
          await tx.conversation.update({ where: { id: run.conversationId }, data: { lastActiveAt: new Date() } });
        }); } catch (error) {
          if (!(error instanceof LearningUpdateError)) throw error;
          await resetPartial();
          if (!correctionAllowed(counters)) { await failRun(runId, 'PROTOCOL', error.message, true, emit, owner); return; }
          recordCorrection(counters);
          protocol.push(correctionMessage(`学习进度未保存：${error.message}。修正learning候选，不得声称已保存或已通过。`));
          await withActiveRun(runId, owner, (tx) => tx.agentRun.update({ where: { id: runId }, data: { protocol: asJson(protocol), counters: asJson(counters) } }));
          continue;
        }
        if (route) emit?.({ type: 'route.updated', runId, route });
        if (completion) emit?.(completion);
        if (!partialText) emit?.({ type: 'text.delta', runId, delta: step.text });
        partialText = ''; partialMessageId = undefined;
        if (nextStatus === 'completed') {
          emit?.({ type: 'run.completed', runId, stage: policy.stage });
        } else {
          emit?.({ type: 'run.waiting', runId, waiting: 'user', jobIds: [] });
        }
        return;
      }

      if (step.kind === 'tool_calls') {
        if (!spendToolRound(counters)) {
          await failRun(runId, 'LIMIT', '工具往返次数已达保护上限', false, emit, owner);
          return;
        }
        const decisionId = `${runId}:d${counters.decisions}`;
        // 先保存 assistant 工具调用消息与批次，再产生业务副作用（§4.12）
        protocol.push(assistantToolCallsMessage(step.calls));
        const items: PendingBatch['items'] = step.calls.map((c: ToolCall) => ({ toolCallId: c.toolCallId, toolName: c.toolName, input: c.input }));
        await withActiveRun(runId, owner, async (tx) => {
          for (const [idx, item] of items.entries()) {
            await tx.toolExecution.create({
              data: {
                runId,
                decisionId,
                toolCallId: item.toolCallId,
                tool: item.toolName,
                batchOrder: idx,
                status: 'pending',
                idempotencyKey: `${runId}:${decisionId}:${item.toolCallId}`,
                paramsDigest: { input: item.input } as Prisma.InputJsonValue,
              },
            });
          }
          await tx.agentRun.update({
            where: { id: runId },
            data: { pendingBatch: asJson({ decisionId, items } satisfies PendingBatch), protocol: asJson(protocol), counters: asJson(counters) },
          });
        });
        for (const item of items) {
          emit?.({ type: 'tool.started', runId, toolExecutionId: item.toolCallId, tool: item.toolName });
        }
        continue;
      }

      if (step.kind === 'issue' && !step.code.startsWith('PROTOCOL')) {
        await failRun(runId, step.code, step.message, step.retryable, emit, owner); return;
      }
      // issue：有限校正，不可恢复则失败终止（§4.12 handleModelIssue）
      if (correctionAllowed(counters)) {
        recordCorrection(counters);
        if (step.rejectedCalls?.length) protocol.push(assistantToolCallsMessage(step.rejectedCalls),
          toolResultsMessage(step.rejectedCalls.map((call) => ({ toolCallId: call.toolCallId, toolName: call.toolName,
            value: { ok: false, code: step.code, message: step.message, instruction: '此候选未执行或保存；按字段错误修正后重新respond，不改变学生目标或编造状态。' } }))));
        protocol.push(correctionMessage(step.message));
        await withActiveRun(runId, owner, (tx) => tx.agentRun.update({
          where: { id: runId },
          data: { protocol: asJson(protocol), counters: asJson(counters) },
        }));
        continue;
      }
      await failRun(runId, step.code, step.message, step.retryable, emit, owner);
      return;
    }
  } catch (err) {
    if (err instanceof ApiError && err.code === 'MODEL_QUOTA') {
      await failRun(runId, err.code, err.message, false, emit, owner);
    } else if (err instanceof ModelBudgetError) {
      await failRun(runId, 'LIMIT', err.message, false, emit, owner);
    } else if (err instanceof CompactionError) {
      // Running out of room for verbatim facts is not fixed by retrying the model.
      await failRun(runId, 'CONTEXT_COMPACTION', err.message, !err.capacity, emit, owner);
    } else if (err instanceof ContextBudgetError || err instanceof TeachingMemoryCapacityError) {
      await failRun(runId, 'CONTEXT_LIMIT', err.message, false, emit, owner);
    } else if (signal?.aborted) {
      const stopped = await db.agentRun.updateMany({
        where: { id: runId, status: 'running', leaseBy: owner },
        data: { status: 'cancelled', finishedAt: new Date() },
      });
      if (stopped.count) emit?.({ type: 'run.cancelled', runId });
    } else if (err instanceof RunStoppedError) {
      await failRun(runId, 'RUN_INTERRUPTED', err.message, true, emit, owner);
    } else {
      if (!controller.signal.aborted) console.error(`[drive] 运行 ${runId} 异常`, err);
      await failRun(runId, controller.signal.aborted ? 'LIMIT' : 'INTERNAL',
        controller.signal.aborted ? '本轮运行已停止或超时，可重试' : '运行异常，可重试', true, emit, owner);
    }
  } finally {
    if (partialMessageId && (partialText || partialThinking)) await db.message.updateMany({ where: { id: partialMessageId, status: 'incomplete' }, data: {
      content: { blocks: [{ type: 'text', text: partialText }], ...(partialThinking ? { reasoningSummary: partialThinking } : {}) },
    } });
    clearInterval(heartbeat);
    clearTimeout(timeout);
    signal?.removeEventListener('abort', onDisconnect);
    if (activeControllers.get(runId) === controller) activeControllers.delete(runId);
    // 释放仍归属本执行者的租约
    await db.agentRun.updateMany({
      where: { id: runId, leaseBy: owner },
      data: { leaseBy: null, leaseUntil: null },
    });
  }
}

/** 终态失败：条件更新，迟到执行者无权覆盖取消/完成状态（§4.13） */
export async function failRun(
  runId: string,
  code: string,
  message: string,
  retryable: boolean,
  emit?: EventEmitter,
  owner?: string,
): Promise<void> {
  const studentMessage = code === 'PROTOCOL'
    ? '这次教学状态没有保存成功，请点击“重新生成这次回复”再试。'
    : message;
  const updated = await db.agentRun.updateMany({
    where: { id: runId, status: { in: ['running', 'waiting_job'] }, ...(owner ? { leaseBy: owner } : {}) },
    data: { status: 'failed', error: { code, message: studentMessage, retryable }, finishedAt: new Date() },
  });
  if (updated.count > 0) {
    emit?.({ type: 'run.failed', runId, error: { code, message: studentFailureMessage(code, studentMessage), retryable } });
  }
}

async function loadSubjectText(subjectRevisionId: string | null): Promise<string> {
  if (!subjectRevisionId) return '';
  const subject = await db.subjectRevision.findUnique({ where: { id: subjectRevisionId } });
  return (subject?.content as { text?: string } | null)?.text ?? '';
}

/** 拍题时学生自己输入的文字存在 studentRequest；纯文字题的 content.text 本身就是学生原话。识别出的题干不算。 */
async function loadStudentRequest(subjectRevisionId: string | null): Promise<string> {
  if (!subjectRevisionId) return '';
  const content = (await db.subjectRevision.findUnique({ where: { id: subjectRevisionId }, select: { content: true } }))?.content as { text?: unknown; studentRequest?: unknown } | null;
  if (typeof content?.studentRequest === 'string') return content.studentRequest;
  return typeof content?.text === 'string' ? content.text : '';
}

/** respond 终态校验（§4.11）：finish 必须满足目标成果已真实存在 */
async function validateRespond(
  disposition: 'wait_user' | 'finish',
  taskFrame: TaskFrame,
): Promise<{ ok: true } | { ok: false; message: string }> {
  if (disposition === 'wait_user' && taskFrame.goals.some((g) => g.failure)) return { ok: true };
  const uncompleted = taskFrame.goals.filter((g) => !g.completedArtifactId && !g.background);
  if (uncompleted.length > 0) {
    const name = (t: 'lesson' | 'practice' | 'summary_card') => (t === 'lesson' ? '图文讲义' : t === 'summary_card' ? '总结图卡' : '同类题组');
    return { ok: false, message: `respond.finish 前提不满足：${uncompleted.map((g) => name(g.type)).join('、')} 尚未完成（任务排队不是完成）。请等待工具结果，或改用 wait_user。` };
  }
  return { ok: true };
}

function markGoalsStarted(
  taskFrame: TaskFrame,
  jobs: Array<{ toolCallId: string; jobId: string; artifactType: string }>,
): void {
  for (const job of jobs) {
    const goal = taskFrame.goals.find((g) => g.type === (job.artifactType === 'lesson' ? 'lesson' : job.artifactType === 'summary_card' ? 'summary_card' : 'practice') && !g.completedArtifactId);
    if (goal) goal.startedJobId = job.jobId;
  }
}

function mergeGoalCompletions(
  taskFrame: TaskFrame,
  results: Array<{ toolCallId: string; toolName: string; value: unknown }>,
): void {
  for (const r of results) {
    const v = r.value as { ok?: boolean; artifactId?: string; status?: string; type?: string } | undefined;
    if (v?.ok === false) {
      const type = r.toolName === 'createLesson' ? 'lesson' : r.toolName === 'createPractice' ? 'practice' : r.toolName === 'createSummaryCard' ? 'summary_card' : null;
      for (const goal of taskFrame.goals) if (goal.type === type && !goal.completedArtifactId) goal.failure = true;
    }
    if (!v?.ok || !v.artifactId) continue;
    // 工具结果用材料枚举（lesson/exercise_set），TaskFrame 目标用 lesson/practice —— 在此统一
    const goalType = v.type === 'lesson' ? 'lesson' : v.type === 'summary_card' ? 'summary_card' : 'practice';
    for (const goal of taskFrame.goals) {
      if (goal.type === goalType && !goal.completedArtifactId && v.status === 'published') {
        goal.completedArtifactId = v.artifactId;
      }
    }
  }
}

async function updateStage(tx: Prisma.TransactionClient, conversationId: string, policy: { stage: string; subjectConfirmed: boolean; subjectId: string }, taskFrame: TaskFrame): Promise<void> {
  let stage: string = policy.stage;
  if (taskFrame.goals.some((g) => g.type === 'lesson' && g.completedArtifactId) || taskFrame.kind === 'solution') {
    stage = 'explaining';
  } else if (taskFrame.goals.some((g) => g.type === 'practice' && g.completedArtifactId)) {
    stage = 'practicing';
  } else if (policy.stage === 'clarifying' && policy.subjectConfirmed) {
    stage = 'guiding';
  }
  await tx.learningProgress.upsert({
    where: { subjectId: policy.subjectId },
    update: { version: { increment: 1 }, stage: stage as never },
    create: { conversationId, subjectId: policy.subjectId, stage: stage as never },
  });
}

/** 联调脚本（无模型凭据时）：按运行状态给确定性步骤，保证协议与恢复路径可端到端验证 */
function mockStep(
  policy: { subjectConfirmed: boolean; subjectRevisionId: string | null },
  taskFrame: TaskFrame,
  subjectText: string,
): AgentStep {
  if (taskFrame.readback?.status === 'pending') return { kind: 'tool_calls', calls: [{ toolCallId: `mock_${randomUUID()}`, toolName: 'readLearningContext', input: { ref: 'messages', limit: 5 } }] };
  const pendingGoal = taskFrame.goals.find((g) => !g.completedArtifactId && !g.failure);
  if (pendingGoal && policy.subjectConfirmed) {
    const call: ToolCall =
      pendingGoal.type === 'lesson'
        ? { toolCallId: `mock_${randomUUID().slice(0, 8)}`, toolName: 'createLesson', input: { target: pendingGoal.target ?? '按已确认范围生成讲义' } }
        : pendingGoal.type === 'summary_card' ? { toolCallId: `mock_${randomUUID().slice(0, 8)}`, toolName: 'createSummaryCard', input: {} }
        : { toolCallId: `mock_${randomUUID().slice(0, 8)}`, toolName: 'createPractice', input: { count: pendingGoal.count ?? 2 } };
    return { kind: 'tool_calls', calls: [call] };
  }
  if (taskFrame.goals.some((g) => g.failure)) return { kind: 'respond', disposition: 'wait_user', text: '材料任务未完成，请调整输入后重试。', refs: [] };
  if (taskFrame.goals.length > 0 && policy.subjectConfirmed) {
    const parts = taskFrame.goals.map((g) =>
      g.type === 'lesson' ? '图文讲义已生成，可在成果里查看' : '同类题组已生成，可以开始作答',
    );
    return {
      kind: 'respond',
      disposition: 'finish',
      text: `（联调模式）${parts.join('；')}。继续追问随时说。`,
      refs: [],
    };
  }
  if (taskFrame.kind === 'solution') {
    return { kind: 'respond', disposition: 'wait_user', text: mockSolution(), refs: [] };
  }
  if (!policy.subjectConfirmed) {
    return { kind: 'respond', disposition: 'wait_user', text: mockClarify(subjectText), refs: [] };
  }
  return { kind: 'respond', disposition: 'wait_user', text: mockGuide(''), refs: [] };
}

export { initialCounters };
