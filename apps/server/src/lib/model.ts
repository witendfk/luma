import { readUnderstanding, normalizeUnderstanding, partialClarificationQuestion, deferAnswerJudgment, type AnswerUnderstanding } from '../agent/answer-clarification';
import { createOpenAI } from '@ai-sdk/openai';
import { ErrorCode, teachingReplyText, type TeachingReply } from '@luma/shared';
import { generateText, stepCountIs, streamText, tool, type LanguageModel, type ModelMessage, type ToolSet } from 'ai';
import { env, hasModelCredentials } from './env';
import { accountJobModel, type JobModelTrace } from './model-accounting';
import { ApiError, TemporaryModelError, isTemporaryModelFailure, modelQuotaFailure } from './errors';
import { partialRespondSummary, partialRespondText } from '../agent/respond-stream';
import { respondSchema, turnPlanSchema } from '../agent/tools';
import { modelInputTokens, modelContextWindow, validateOutputReserve, assertContextWindow } from './model-context';
import { ZodError, z } from 'zod';
import { modelFetch, observeModelFetch, type ModelTransportObserver } from './model-fetch';
import { publicTeachingSummary } from '../agent/public-summary';
import { TeachingUpdate } from '../agent/teaching-state';
import { MemoryOperation } from '../agent/teaching-memory';
import { LearningUpdate } from '../agent/learning-contracts';
import { replyIntents, type ReplyIntent } from '../agent/reply-policy';

/**
 * 统一模型调用层（设计文档 §4.10 / §4.14）。
 * SDK 每次只生成一个模型步骤（stopWhen 1 步、maxRetries 0），工具经原生 function calling
 * 暴露但不注册 execute；循环、状态、执行与恢复由项目运行时（agent/loop.ts）负责。
 * 主循环记录调用用量；底层隐式重试关闭，避免绕过统一计数。
 */

/** Compatibility for unambiguous metadata placement; never invent a value. */
export function normalizeRespondCandidate(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const result = { ...raw } as Record<string, unknown>;
  if (result.learning === null) delete result.learning;
  const plan = result.plan;
  if (plan && typeof plan === 'object' && !Array.isArray(plan)) {
    for (const key of ['learning', 'teaching'] as const) {
      if (result[key] === undefined && key in plan) result[key] = (plan as Record<string, unknown>)[key];
    }
  }
  return result;
}

/** Optional records are independent: a bad memory must not discard a valid check. */
export function parseReplyRecords(raw: unknown) {
  const candidate = normalizeRespondCandidate(raw);
  const warnings: string[] = [];
  let learningIncomplete = false;
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return { candidate, warnings, learningIncomplete };
  const value = { ...candidate } as Record<string, unknown>;
  for (const key of ['practiceFeedback', 'practiceClosure', 'knowledgeNoteRequest', 'collectionOffer', 'collectionOffers', 'collectionRequest'] as const) {
    if (value[key] !== undefined) {
      const parsed = respondSchema.shape[key].safeParse(value[key]);
      if (parsed.success) value[key] = parsed.data;
      else { delete value[key]; warnings.push(`${key}: invalid optional record`); }
    }
  }
  if (value.summaryOffer !== undefined) {
    const parsed = respondSchema.shape.summaryOffer.safeParse(value.summaryOffer);
    if (parsed.success) value.summaryOffer = parsed.data;
    else { delete value.summaryOffer; warnings.push('summaryOffer: invalid optional invitation'); }
  }
  if (value.teaching !== undefined) {
    let teaching = value.teaching;
    if (teaching && typeof teaching === 'object' && !Array.isArray(teaching)) {
      const fields = { ...teaching } as Record<string, unknown>;
      if (Array.isArray(fields.operations)) {
        fields.operations = fields.operations.filter((operation, index) => {
          const parsed = MemoryOperation.safeParse(operation);
          if (parsed.success) return true;
          warnings.push(`teaching.operations.${index}: ${parsed.error.issues.map(issue => issue.message).join('; ')}`);
          return false;
        });
      }
      teaching = fields;
    }
    const parsed = TeachingUpdate.safeParse(teaching);
    if (parsed.success) value.teaching = parsed.data;
    else { delete value.teaching; warnings.push(`teaching: ${parsed.error.message}`); }
  }
  if (value.learning !== undefined) {
    const parsed = LearningUpdate.safeParse(value.learning);
    if (parsed.success) value.learning = parsed.data;
    else {
      delete value.learning;
      learningIncomplete = true;
      warnings.push(`learning: ${parsed.error.message}`);
    }
  }
  return { candidate: value, warnings, learningIncomplete };
}

export interface TokenUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cachedInputTokens?: number;
}

export interface ToolCall {
  toolCallId: string;
  toolName: string;
  input: unknown;
}

export type RespondDisposition = 'wait_user' | 'finish';

/** Offsets from adapter entry, in ms. They overlap; publicCallbackMs is accumulated await time. */
export interface ModelStepTiming {
  requestStartedMs?: number;
  responseHeadersMs?: number;
  firstByteMs?: number;
  firstToolInputMs?: number;
  toolInputChunks?: number;
  responseInputChunks?: number;
  textCharacters?: number;
  toolInputCharacters?: number;
  reasoningCharacters?: number;
  publishEligibleMs?: number;
  reviewAcceptedMs?: number;
  firstSummaryMs?: number;
  firstTextMs?: number;
  streamFinishedMs?: number;
  publicCallbackMs?: number;
}

export type AgentStep =
  | { kind: 'plan'; plan: import('zod').infer<typeof turnPlanSchema>; calls: ToolCall[]; usage?: TokenUsage }
  | { kind: 'respond'; knowledgeNoteRequest?: import('zod').infer<typeof import('../agent/learning-contracts').KnowledgeNoteRequest>; practiceClosure?: { action: 'confirm' | 'continue'; studentQuote: string }; practiceFeedback?: import('../agent/practice-feedback').PracticeFeedback; collectionOffer?: { reason: string }; collectionOffers?: Array<{ exerciseId: string; reason: string }>; collectionRequest?: { studentQuote: string; key: string }; understanding?: AnswerUnderstanding; metadataIncomplete?: boolean; learningIncomplete?: boolean; recordWarnings?: string[]; metadataError?: string; replyIntent?: ReplyIntent; learningFocusNodeId?: string; reasoningSummary?: string; plan?: import('zod').infer<typeof turnPlanSchema>; diagramRefs?: Array<{ artifactId: string; artifactVersion: number; sectionId: string }>; disposition: RespondDisposition; text: string; content?: TeachingReply; summaryOffer?: import('zod').infer<typeof import('../agent/learning-contracts').KnowledgeRecap>; lessonOffer?: { target: string; question: string }; clarification?: import('../agent/readback').Clarification; refs: unknown[]; teaching?: z.infer<typeof import('../agent/teaching-state').TeachingUpdate>; learning?: import('../agent/learning-contracts').LearningUpdate; assistance?: 'none' | 'hint' | 'explanation' | 'solution'; usage?: TokenUsage }
  | { kind: 'tool_calls'; calls: ToolCall[]; usage?: TokenUsage }
  | { kind: 'issue'; code: string; retryable: boolean; message: string; rejectedCalls?: ToolCall[]; usage?: TokenUsage };

export interface NextStepOptions {
  /** 服务端模型依赖；测试可注入 SDK 模型替身，客户端不可指定。 */
  model?: LanguageModel;
  system: string;
  messages: ModelMessage[];
  tools: ToolSet;
  abortSignal?: AbortSignal;
  /** Silence limit for streaming; the caller still supplies the absolute run/job deadline. */
  idleTimeoutMs?: number;
  /** 无模型凭据时的脚本化决策（联调模式，由驱动器按状态生成） */
  mock?: AgentStep;
  /** 用途标记，进入调用记录 */
  purpose: string;
  /** Server-owned diagnostics only; never include request/response bodies or private reasoning. */
  timing?: ModelStepTiming;
  /** Server-controlled output allowance for one structured material call. */
  maxOutputTokens?: number;
  /** Server-controlled window; independent of cumulative request accounting. */
  contextWindowTokens?: number;
  cacheKey?: string;
  /** Reply-only control utterances cannot select an unrelated business tool. */
  forceRespond?: boolean;
  /** A planned first response must not silently skip classification/permissions metadata. */
  requirePlan?: boolean;
  requireReplyIntent?: boolean;
  understandBeforeReply?: boolean;
  shouldPublish?: (raw: string, final?: boolean) => boolean;
  /** First problem guidance must not append a second, unrequested task. */
  allowInitialCheck?: boolean;
  onText?: (delta: string) => Promise<void>;
  onThinkingSummary?: (delta: string) => Promise<void>;
  onReset?: () => Promise<void>;
  /** Server-owned review header gate. Pending/rejected candidates never emit public content. */
  respondGate?: (raw: string, final?: boolean) => { ok: boolean; pending?: boolean; message?: string };
}

export function getModel(observer?: ModelTransportObserver) {
  const e = env();
  if (!hasModelCredentials()) {
    throw new ApiError(ErrorCode.INTERNAL, '模型未配置（OPENAI_API_KEY）', 500);
  }
  const openai = createOpenAI({
    apiKey: e.OPENAI_API_KEY,
    fetch: observer ? observeModelFetch(modelFetch(e.LUMA_MODEL_PROXY_URL), observer) : modelFetch(e.LUMA_MODEL_PROXY_URL),
    ...(e.OPENAI_BASE_URL ? { baseURL: e.OPENAI_BASE_URL } : {}),
  });
  // GLM OpenAI-compatible endpoints expose /chat/completions, not OpenAI's
  // newer /responses endpoint. The provider's default model factory selects
  // Responses API, so explicitly use the Chat Completions adapter.
  return openai.chat(e.LUMA_MODEL_ID);
}

/** 一次模型步骤：单步协议适配（§4.10），归一化为 respond / tool_calls / issue */
export async function nextAgentStep(opts: NextStepOptions): Promise<AgentStep> {
  const timingStarted = performance.now();
  function mark(key: Exclude<keyof ModelStepTiming, 'publicCallbackMs'>) {
    if (opts.timing && opts.timing[key] === undefined) opts.timing[key] = Math.round(performance.now() - timingStarted);
  }
  async function publish(kind: 'firstSummaryMs' | 'firstTextMs', delta: string, callback?: (delta: string) => Promise<void>) {
    if (!callback) return;
    if (delta.trim()) mark(kind);
    const started = performance.now();
    try { await callback(delta); }
    finally { if (opts.timing) opts.timing.publicCallbackMs = (opts.timing.publicCallbackMs ?? 0) + performance.now() - started; }
  }
  if (!opts.model && env().LUMA_MOCK_AGENT) {

    // 联调脚本：由驱动器按运行状态给定的确定性步骤
    await new Promise((r) => setTimeout(r, 200));
    return opts.mock ?? { kind: 'issue', code: 'NO_MOCK', retryable: false, message: '未配置模型且无联调脚本' };
  }

  if (!opts.model && !hasModelCredentials()) return { kind: 'issue', code: 'MODEL_NOT_CONFIGURED', retryable: false, message: '服务端尚未配置 GPT' };
  const plainService = opts.purpose === 'service_help' && Object.keys(opts.tools).length === 0 && !opts.requirePlan;
  const plainTeaching = opts.purpose === 'agent' && !opts.respondGate;
  const naturalText = (text: string) => Boolean(text.trim()) && !/^[\s]*[\[\{<`]/.test(text);
  let rawText = '', streamed = '', streamedThinking = '', args = '', respondId: string | undefined;
  let publicTextMode = false;
  let callsStarted = 0, disabled = false, gateFailure: string | undefined;
  async function reset() { if (streamed || streamedThinking) await opts.onReset?.(); streamed = ''; streamedThinking = ''; disabled = true; }
  async function issue(code: string, message: string, usage?: TokenUsage): Promise<AgentStep> {
    if (code.startsWith('PROTOCOL')) await reset(); return { kind: 'issue', code, message, usage, retryable: !['MODEL_NOT_CONFIGURED','MODEL_AUTH','MODEL_QUOTA','MODEL_POLICY'].includes(code) };
  }
  async function publishRespond(raw: string) {
    if (disabled || (opts.shouldPublish && !opts.shouldPublish(raw))) return;
    if (opts.understandBeforeReply) {
      const question = partialClarificationQuestion(raw);
      if (question !== null) {
        if (question.startsWith(streamed) && question.length > streamed.length) {
          await publish('firstTextMs', question.slice(streamed.length), opts.onText); streamed = question;
        }
        return;
      }
      const understanding = readUnderstanding(raw);
      if (!understanding) return;
      if (understanding.status === 'needs_clarification') {
        if (!streamed) { await publish('firstTextMs', understanding.question, opts.onText); streamed = understanding.question; }
        return;
      }
    }
    mark('publishEligibleMs');
    if (opts.respondGate) {
      const gate = opts.respondGate(raw);
      if (!gate.ok) { if (!gate.pending) { gateFailure = gate.message ?? '数学核验未通过'; disabled = true; } return; }
      mark('reviewAcceptedMs');
    }
    const summary = partialRespondSummary(raw);
    if (summary) {
      const visible = publicTeachingSummary(summary.slice(0, 1800));
      if (visible.length > streamedThinking.length && visible.startsWith(streamedThinking)) {
        await publish('firstSummaryMs', visible.slice(streamedThinking.length), opts.onThinkingSummary); streamedThinking = visible;
      }
    }
    const text = partialRespondText(raw);
    if (text !== null && text.startsWith(streamed) && text.length > streamed.length) {
      await publish('firstTextMs', text.slice(streamed.length), opts.onText); streamed = text;
    }
  }
  function upstreamIssue(error: unknown): Promise<AgentStep> {
    const failure = error as { statusCode?: number; responseBody?: string; cause?: { code?: string } };
    let providerCode: string | undefined;
    let parameterHints: string[] | undefined;
    try {
      const providerError = JSON.parse(failure?.responseBody ?? '{}')?.error;
      const value = providerError?.code;
      if (typeof value === 'string' && /^[a-zA-Z_0-9-]{1,64}$/.test(value)) providerCode = value;
      if (typeof providerError?.message === 'string') parameterHints = ['reasoning_effort', 'max_tokens', 'tool_stream', 'items', 'prefixItems', 'parameters', 'tools', 'thinking', 'tool_choice', 'required', 'oneOf', 'anyOf', 'additionalProperties']
        .filter((key) => providerError.message.includes(key));
    } catch { /* Never print provider bodies, credentials or student content. */ }
    const status = failure?.statusCode;
    const cause = failure?.cause?.code;
    console.warn('[model] step failed', { purpose: opts.purpose, status, providerCode, parameterHints,
      networkCode: typeof cause === 'string' && /^[A-Z_0-9]{1,64}$/.test(cause) ? cause : undefined });
    const quota = modelQuotaFailure(error);
    if (quota) return issue(quota.code, quota.message);
    if (isTemporaryModelFailure(error)) return issue(`UPSTREAM_TEMPORARY_${status}`, '暂时没有完成这次回复，已有对话保留，可稍后重试');
    if (status === 401 || (status === 403 && !providerCode)) return issue('MODEL_AUTH', '模型服务拒绝访问，请检查服务端授权');
    if (status === 403) return issue('MODEL_POLICY', '模型服务拒绝了本次请求，原对话已保留');
    return issue(ErrorCode.MODEL_UNAVAILABLE, '模型连接中断，请重试');
  }

  const outputTokens = opts.maxOutputTokens ?? (opts.model ? 4096 : env().MODEL_OUTPUT_TOKENS);
  validateOutputReserve(outputTokens, opts.model ? {} : env());
  const window = opts.contextWindowTokens ?? (opts.model ? 300000 : modelContextWindow(['agent', 'math_review'].includes(opts.purpose) ? 'dialogue' : 'material'));
  assertContextWindow(modelInputTokens(opts), outputTokens, window);
  const idle = new AbortController();
  const idleMs = opts.idleTimeoutMs ?? (opts.model ? 90000 : env().MODEL_REQUEST_MS);
  let idleTimer: ReturnType<typeof setTimeout>;
  const touchStream = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => idle.abort(new Error('MODEL_STREAM_IDLE')), idleMs);
  };
  touchStream();
  const requestSignal = opts.abortSignal ? AbortSignal.any([opts.abortSignal, idle.signal]) : idle.signal;
  const result = streamText({
    model: opts.model ?? getModel(opts.timing ? {
      requestStarted: () => mark('requestStartedMs'), responseHeaders: () => mark('responseHeadersMs'), firstByte: () => mark('firstByteMs'),
    } : undefined),
    system: opts.system,
    messages: opts.messages,
    tools: plainService ? undefined : opts.tools,
    toolChoice: plainService ? undefined : opts.forceRespond ? { type: 'tool', toolName: 'respond' } : 'required',
    stopWhen: stepCountIs(1),
    maxRetries: 0,
    onError: () => { /* Upstream errors may contain headers; only sanitized issues leave this adapter. */ },
    abortSignal: requestSignal,
    maxOutputTokens: outputTokens,
    providerOptions: { openai: { parallelToolCalls: false, strictJsonSchema: false, store: false,
      ...(['agent', 'math_review', 'service_help'].includes(opts.purpose) && env().LUMA_MODEL_REASONING_EFFORT ? { reasoningEffort: env().LUMA_MODEL_REASONING_EFFORT } : {}),
      ...(opts.purpose === 'knowledge_note_design' ? { reasoningEffort: 'low' } : {}),
      ...(opts.cacheKey ? { promptCacheKey: opts.cacheKey } : {}) } },
  });

  try {
    for await (const part of result.fullStream) {
      requestSignal.throwIfAborted();
      // Provider keepalives and hidden reasoning must not extend a student-visible stall forever.
      if ((part.type === 'tool-input-delta' && part.delta.trim()) || (part.type === 'text-delta' && part.text.trim()) || part.type === 'tool-call') touchStream();
      switch (part.type) {
        case 'tool-input-start':
          callsStarted++;
          if (callsStarted > 1) await reset();
          else if (part.toolName === 'respond') { respondId = part.id; publicTextMode = Boolean(plainTeaching && streamed && rawText); }
          break;
        case 'tool-input-delta':
          if (opts.timing) opts.timing.toolInputCharacters = (opts.timing.toolInputCharacters ?? 0) + part.delta.length;
          if (opts.timing) opts.timing.toolInputChunks = (opts.timing.toolInputChunks ?? 0) + 1;
          if (part.delta.trim()) mark('firstToolInputMs');
          if (part.id === respondId) {
            args += part.delta;
            if (!disabled && !publicTextMode && (opts.onText || opts.onThinkingSummary)) {
              if (opts.timing) opts.timing.responseInputChunks = (opts.timing.responseInputChunks ?? 0) + 1;
              await publishRespond(args);
            }
          }
          break;
        case 'text-delta': {
          if (opts.timing) opts.timing.textCharacters = (opts.timing.textCharacters ?? 0) + part.text.length;
          rawText += (part as { text?: string }).text ?? (part as { delta?: string }).delta ?? '';
          if (plainService || (plainTeaching && !callsStarted && naturalText(rawText))) {
            await publish('firstTextMs', rawText.slice(streamed.length), opts.onText); streamed = rawText;
          }
          break;
        }
        case 'reasoning-delta':
          if (opts.timing) opts.timing.reasoningCharacters = (opts.timing.reasoningCharacters ?? 0) + part.text.length;
          break;
        case 'error':
          return upstreamIssue(part.error);
        default:
          break;
      }
    }
  } catch (err) {
    return upstreamIssue(err);
  } finally {
    clearTimeout(idleTimer!);
    mark('streamFinishedMs');
    if (opts.timing?.publicCallbackMs !== undefined) opts.timing.publicCallbackMs = Math.round(opts.timing.publicCallbackMs);
  }

  let usage: TokenUsage | undefined;
  try {
    const u = await result.usage;
    if (u) usage = modelUsage(u);
  } catch {
    usage = undefined; // 流中途失败用量未知，保留 unknown（§4.14）
  }

  // A syntactically complete call can still come from an incomplete generation.
  // Check the provider's finish marker before returning any executable candidate.
  let finishReason: string;
  try { finishReason = await result.finishReason; }
  catch { return issue(ErrorCode.MODEL_UNAVAILABLE, '模型未完整结束，请重试', usage); }
  if (finishReason === 'length') return issue('MODEL_TRUNCATED', '本次回复达到输出上限，未提交完整结果；请缩小问题范围后重试', usage);
  if (finishReason === 'content-filter') {
    await reset();
    return { kind: 'issue', code: 'MODEL_REFUSED', retryable: false, message: '模型未能处理本次请求，请调整问题后继续', usage };
  }
  if (!['stop', 'tool-calls'].includes(finishReason)) return issue(ErrorCode.MODEL_UNAVAILABLE, '模型未完整结束，请重试', usage);

  if (plainService) {
    if (finishReason !== 'stop' || !rawText.trim() || callsStarted) return issue('PROTOCOL_SERVICE_REPLY', '服务问答必须返回完整正文', usage);
    return { kind: 'respond', disposition: 'wait_user', text: rawText, content: [{ type: 'paragraph', text: rawText }], refs: [], assistance: 'none', usage };
  }

  let calls: ToolCall[];
  try {
    const raw = await result.toolCalls;
    calls = (raw as Array<{ toolCallId: string; toolName: string; input: unknown }>).map((c) => ({
      toolCallId: c.toolCallId,
      toolName: c.toolName,
      input: c.input,
    }));
  } catch {
    calls = [];
  }

  if (calls.length === 0 && plainTeaching && !callsStarted && finishReason === 'stop' && naturalText(rawText)) {
    // A valid natural-language answer is not a failed business operation. It
    // cannot authorize tools or grades without their structured metadata.
    return { kind: 'respond', metadataIncomplete: true, disposition: 'wait_user', text: rawText,
      content: [{ type: 'paragraph', text: rawText }], refs: [], usage };
  }
  if (calls.length === 0) {
    // 普通无工具最终文本 = 协议不合约（§4.11）
    return issue('PROTOCOL_NO_TOOL', rawText.trim() ? `模型返回了普通文本；必须通过 respond 或业务工具结束本步（首字符类型=${/^[\s]*[{[]/.test(rawText) ? 'json_like' : 'prose'}，工具调用起始数=${callsStarted}）` : `模型未返回任何工具调用（工具调用起始数=${callsStarted}）`, usage);
  }

  const respondCalls = calls.filter((c) => c.toolName === 'respond');
  if (respondCalls.length > 0 && calls.length > 1) {
    // respond 与业务工具混用：不执行终止，返回协议校正（§4.11）
    return issue('PROTOCOL_MIXED', 'respond 不能与其他工具在同一步调用', usage);
  }
  if (respondCalls.length === 1) {
    const replySchema = respondSchema.extend({ replyIntent: z.enum(replyIntents).optional() });
    const base = opts.requirePlan ? replySchema.extend({ plan: turnPlanSchema }) : replySchema;
    const schema = base;
    let original = respondCalls[0]!.input;
    // SDK schema parsing strips unknown nesting. Validate the complete wire
    // candidate ourselves so misplaced metadata can be recovered before stripping.
    if (respondCalls[0]!.toolCallId === respondId && args) {
      try { original = JSON.parse(args); } catch { /* The SDK candidate remains authoritative. */ }
    }
    // Some providers place reply metadata inside plan. Restore only known fields;
    // the same schema and downstream source/permission checks still apply.
    const records = parseReplyRecords(original);
    const candidate = records.candidate;
    const understanding = candidate && typeof candidate === 'object' && 'understanding' in candidate
      ? normalizeUnderstanding(candidate.understanding) : undefined;
    const parsed = schema.safeParse(understanding ? { ...candidate as object, understanding } : candidate);
    if (!parsed.success) {
      const issues = parsed.error.issues.slice(0, 8).map((entry) => ({ path: entry.path.join('.'), code: entry.code, message: entry.message }));
      console.warn('[model] invalid respond', { purpose: opts.purpose, issues });
      const body = respondSchema.pick({ content: true, disposition: true, understanding: true, clarification: true }).safeParse(candidate);
      if (body.success) {
        // A complete public reply must not be replayed just to repair bookkeeping.
        // No malformed metadata can authorize a material job or learning update.
        const text = publicTextMode ? rawText : teachingReplyText(body.data.content);
        const assistance = z.enum(['none', 'hint', 'explanation', 'solution']).safeParse((candidate as { assistance?: unknown }).assistance);
        return deferAnswerJudgment({ kind: 'respond', ...body.data, text,
          content: publicTextMode ? [{ type: 'paragraph', text }] : body.data.content,
          // Records were independently parsed above; a bad optional plan or
          // display field must not erase valid learning evidence.
          learning: (candidate as { learning?: import('../agent/learning-contracts').LearningUpdate }).learning,
          assistance: assistance.success ? assistance.data : undefined,
          learningIncomplete: records.learningIncomplete, recordWarnings: records.warnings,
          disposition: 'wait_user', metadataIncomplete: true, metadataError: JSON.stringify(issues), refs: [], usage });
      }
      const failure = await issue('PROTOCOL_RESPOND', `respond参数校验失败：${JSON.stringify(issues)}`, usage);
      return { ...failure as Extract<AgentStep, { kind: 'issue' }>, rejectedCalls: respondCalls };
    }
    if (opts.respondGate) {
      const gate = opts.respondGate(JSON.stringify(respondCalls[0]!.input), true);
      if (gateFailure || !gate.ok) {
        const failure = await issue('PROTOCOL_MATH_REVIEW', gateFailure ?? gate.message ?? '数学核验未通过', usage);
        return { ...failure as Extract<AgentStep, { kind: 'issue' }>, rejectedCalls: respondCalls };
      }
      mark('reviewAcceptedMs');
    }
    let input = parsed.data;
    if (input.understanding?.status === 'needs_clarification' || ['answer_ambiguous','reasoning_missing'].includes(input.clarification?.reason ?? '')) {
      const clarified = deferAnswerJudgment({ ...input, kind:'respond', text:'', refs: input.refs ?? [] });
      input = { ...input, ...clarified };
    }
    const replyIntent = (input as { replyIntent?: ReplyIntent }).replyIntent;
    if (opts.shouldPublish && !opts.shouldPublish(JSON.stringify(respondCalls[0]!.input), true)) await reset();
    else if (opts.shouldPublish) mark('publishEligibleMs');
    if (opts.allowInitialCheck === false && input.learning?.action === 'create') delete input.learning.initialCheck;
    if (input.reasoningSummary) input.reasoningSummary = publicTeachingSummary(input.reasoningSummary, true).trim() || undefined;
    // Task wording is published by the driver only after its learning transaction commits.
    if (['answer_ambiguous', 'reasoning_missing'].includes(input.clarification?.reason ?? '') &&
      input.clarification && !teachingReplyText(input.content).includes(input.clarification.question)) {
      input.content.push({ type: 'paragraph', text: input.clarification.question });
    }
    // Some providers emit public prose then repeat it in a respond tool. Keep the
    // already streamed channel; the tool still supplies business metadata.
    if (publicTextMode) input.content = [{ type: 'paragraph', text: rawText }];
    const text = teachingReplyText(input.content);
    if (!disabled && input.reasoningSummary?.startsWith(streamedThinking) && input.reasoningSummary.length > streamedThinking.length) {
      await publish('firstSummaryMs', input.reasoningSummary.slice(streamedThinking.length), opts.onThinkingSummary);
      streamedThinking = input.reasoningSummary;
    }
    if (!disabled && opts.onText && text.startsWith(streamed) && text.length > streamed.length) {
      await publish('firstTextMs', text.slice(streamed.length), opts.onText); streamed = text;
    } else if (streamed && text !== streamed) await reset();
    if (input.lessonOffer && (input.disposition !== 'wait_user' || !text.includes(input.lessonOffer.question))) return issue('PROTOCOL_RESPOND', '图文建议须在正文提出并等待学生决定', usage);
    return { kind: 'respond', learningIncomplete: records.learningIncomplete, recordWarnings: records.warnings, understanding: input.understanding, replyIntent, learningFocusNodeId: input.learningFocusNodeId, reasoningSummary: input.reasoningSummary, plan: input.plan, diagramRefs: input.diagramRefs, disposition: input.disposition, text, content: input.content, summaryOffer: input.summaryOffer, knowledgeNoteRequest: input.knowledgeNoteRequest, practiceClosure: input.practiceClosure, practiceFeedback: input.practiceFeedback, collectionOffer: input.collectionOffer, collectionOffers: input.collectionOffers, collectionRequest: input.collectionRequest, lessonOffer: input.lessonOffer, clarification: input.clarification, refs: Array.isArray(input.refs) ? input.refs : [], teaching: input.teaching, learning: input.learning, assistance: input.assistance, usage };
  }

  const planning = calls.filter((c) => c.toolName === 'planTurn');
  if (planning.length) {
    const parsed = turnPlanSchema.safeParse(planning[0]!.input);
    if (calls.length !== 1 || !parsed.success) return issue('PROTOCOL_PLAN', 'planTurn 必须独立调用并包含合法目标', usage);
    return { kind: 'plan', plan: parsed.data, calls, usage };
  }
  return { kind: 'tool_calls', calls, usage };
}

/** 任务内部一次性生成（讲义正文/复核/出题，§8.4）：与主 Agent 循环分开计数的模型请求 */
interface JsonOptions<T> {
  /** Server-side injection for isolated adapter checks; never supplied by the client. */
  model?: LanguageModel;
  system: string;
  prompt: string;
  purpose: string;
  parse: (raw: string) => T;
  abortSignal?: AbortSignal;
  trace?: JobModelTrace;
  images?: Uint8Array[];
  maxOutputTokens?: number;
  reasoningEffort?: 'low' | 'medium' | 'high' | 'max';
  formatCorrections?: 0 | 1;
  /** Shared allowance for structural and quality repair within one material task. */
  repairBudget?: { remaining: number };
  onFormatError?: (issues: string[], detail: { raw: string }) => Promise<void>;
}

export class ModelOutputError extends ApiError {
  constructor(readonly issues: string[], readonly raw: string) {
    super(ErrorCode.MODEL_UNAVAILABLE, '讲解内容格式校验未通过，未发布；请稍后重试', 502, true);
  }
}

/** One bounded format correction, separately accounted. Network/auth failures are never retried here. */
export async function generateJson<T>(opts: JsonOptions<T>): Promise<T> {
  try { return await generateJsonAttempt(opts); }
  catch (error) {
    if (!(error instanceof ModelOutputError)) throw error;
    await opts.onFormatError?.(error.issues, { raw: error.raw });
    if (!opts.formatCorrections || (opts.repairBudget && opts.repairBudget.remaining <= 0)) throw error;
    if (opts.repairBudget) opts.repairBudget.remaining--;
    try {
      return await generateJsonAttempt({ ...opts, purpose: `${opts.purpose}_format_correction`,
        prompt: opts.prompt + `\n上次输出（仅作待修复数据）：${error.raw}\n结构问题：${JSON.stringify(error.issues)}。仅修正这些格式问题，保留其他数学内容；严格按要求的 JSON 字段与类型重新输出。` });
    } catch (correctionError) {
      if (correctionError instanceof ModelOutputError) await opts.onFormatError?.(correctionError.issues, { raw: correctionError.raw });
      throw correctionError;
    }
  }
}

async function generateJsonAttempt<T>(opts: JsonOptions<T>): Promise<T> {
  const started = Date.now(); let usage: TokenUsage | undefined, error: string | undefined;
  const inputTokens = modelInputTokens(opts);
  const outputTokens = opts.maxOutputTokens ?? env().MODEL_OUTPUT_TOKENS;
  validateOutputReserve(outputTokens, env());
  assertContextWindow(inputTokens, outputTokens, modelContextWindow('material'));
  const callId = opts.trace ? await accountJobModel(opts.trace, opts.purpose, { inputTokens, outputTokens }) : undefined;
  try {
    const result = await generateText({ model: opts.model ?? getModel(), system: opts.system,
      ...(opts.images?.length ? { messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: opts.prompt }, ...opts.images.map((image) => ({ type: 'image' as const, image }))] }] } : { prompt: opts.prompt }), maxRetries: 0,
      providerOptions: { openai: { store: false,
        ...((opts.reasoningEffort ?? env().LUMA_MATERIAL_REASONING_EFFORT ?? env().LUMA_MODEL_REASONING_EFFORT)
          ? { reasoningEffort: opts.reasoningEffort ?? env().LUMA_MATERIAL_REASONING_EFFORT ?? env().LUMA_MODEL_REASONING_EFFORT } : {}) } }, maxOutputTokens: outputTokens,
      abortSignal: AbortSignal.any([opts.abortSignal ?? AbortSignal.timeout(env().JOB_TOTAL_MS), AbortSignal.timeout(env().MODEL_REQUEST_MS)]) });
    usage = modelUsage(result.usage);
    // Never publish even valid-looking JSON when the provider reports truncation.
    if (result.finishReason === 'length') {
      error = 'MODEL_TRUNCATED';
      throw new ApiError(ErrorCode.MODEL_UNAVAILABLE, '材料生成达到输出上限，草稿未发布；请缩小范围后重试', 502, true);
    }
    if (result.finishReason !== 'stop') {
      error = 'MODEL_INCOMPLETE';
      throw new ApiError(ErrorCode.MODEL_UNAVAILABLE, '材料未完整生成，未发布；请调整范围后重试', 502, true);
    }
    try { return opts.parse(result.text); }
    catch (parseError) {
      // Preserve bounded schema explanations: "custom" alone gives the repair model no actionable constraint.
      const issues = parseError instanceof ZodError ? parseError.issues.slice(0, 8).map((issue) => `${issue.path.join('.')}:${issue.code}:${issue.message.slice(0, 200)}`)
        : [parseError instanceof SyntaxError ? 'invalid_json' : 'invalid_material_structure'];
      error = `MODEL_OUTPUT:${issues.join(',')}`;
      throw new ModelOutputError(issues, result.text);
    }
  } catch (err) {
    error ??= 'MODEL_UNAVAILABLE';
    if (err instanceof ApiError) throw err;
    const quota = modelQuotaFailure(err);
    if (quota) { error = quota.code; throw quota; }
    if (isTemporaryModelFailure(err)) throw new TemporaryModelError();
    throw new ApiError(ErrorCode.MODEL_UNAVAILABLE, '模型调用失败，请检查网络或服务端模型配置后重试', 502, true);
  } finally {
    if (opts.trace && callId) await accountJobModel(opts.trace, opts.purpose, { callId, durationMs: Date.now() - started, usage, error });
  }
}

export function modelUsage(raw: { inputTokens?: number; outputTokens?: number; totalTokens?: number; cachedInputTokens?: number }): TokenUsage {
  return { inputTokens: raw.inputTokens, outputTokens: raw.outputTokens, totalTokens: raw.totalTokens,
    ...(raw.cachedInputTokens === undefined ? {} : { cachedInputTokens: raw.cachedInputTokens }) };
}

/** A rejected completion can still carry billable usage. */
export class IncompleteSummaryError extends ApiError {
  constructor(readonly usage: TokenUsage) {
    super(ErrorCode.MODEL_UNAVAILABLE, '长对话摘要未完整生成，原对话及已有摘要保留，可重试', 502, true);
  }
}

/** Compression is a visible, accounted model request, not an invisible SDK retry. */
export async function summarizeContext(opts: { model?: LanguageModel; system: string; prompt: string; maxOutputTokens: number; abortSignal: AbortSignal; cacheKey: string }) {
  validateOutputReserve(opts.maxOutputTokens, env());
  assertContextWindow(modelInputTokens(opts), opts.maxOutputTokens, modelContextWindow());
  try {
    const result = await generateText({ model: opts.model ?? getModel(), system: opts.system, prompt: opts.prompt,
      maxRetries: 0, maxOutputTokens: opts.maxOutputTokens, abortSignal: opts.abortSignal,
      providerOptions: { openai: { store: false, promptCacheKey: opts.cacheKey } } });
    if (result.finishReason !== 'stop') throw new IncompleteSummaryError(modelUsage(result.usage));
    return { raw: result.text, usage: modelUsage(result.usage) };
  } catch (error) {
    if (error instanceof IncompleteSummaryError) throw error;
    const quota = modelQuotaFailure(error);
    if (quota) throw quota;
    throw new ApiError(ErrorCode.MODEL_UNAVAILABLE, '长对话摘要生成失败，原对话已保留，可重试', 502, true);
  }
}

/** 从模型输出中提取 JSON（容忍 ```json 围栏与前后说明文字） */
export function extractJson(raw: string): unknown {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) throw new SyntaxError('输出中没有 JSON');
  return JSON.parse(raw.slice(start, end + 1));
}

/** 原生工具定义：只传名称/说明/参数 schema，不注册 execute（§4.10） */
export function nativeTool(def: { name: string; description: string; inputSchema: z.ZodTypeAny }) {
  return tool({ description: def.description, inputSchema: def.inputSchema });
}

export { stepCountIs };
export type { ModelMessage, ToolSet };
