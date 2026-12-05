import { asSchema, type ModelMessage, type ToolSet } from 'ai';
import { ErrorCode } from '@luma/shared';
import { env, type Env } from './env';
import { ApiError } from './errors';
import { estimateTokens } from './token-budget';

export class ModelContextError extends ApiError {
  constructor(message = '本次内容整理后仍超出可用窗口，原文已保留；请拆分材料后继续。') {
    super(ErrorCode.INVALID_FORMAT, message, 400, false);
  }
}

type WindowConfig = Pick<Env, 'MODEL_CONTEXT_TOKENS' | 'CONTEXT_INPUT_TOKENS' | 'LONG_TASK_CONTEXT_INPUT_TOKENS'>;
/** One request's input AND reserved output share the same model window. */
export function modelContextWindow(kind: 'dialogue' | 'material' = 'dialogue', config: WindowConfig = env()): number {
  // Older deployments have only the application ceilings. Until an actual model
  // window is configured, use the smaller ceiling for both paths, never assume 1M.
  const fallback = Math.min(config.CONTEXT_INPUT_TOKENS, config.LONG_TASK_CONTEXT_INPUT_TOKENS);
  const modelWindow = config.MODEL_CONTEXT_TOKENS ?? fallback;
  return Math.min(modelWindow, kind === 'dialogue' ? config.CONTEXT_INPUT_TOKENS : config.LONG_TASK_CONTEXT_INPUT_TOKENS);
}

export function validateOutputReserve(tokens: number, config: { MODEL_MAX_OUTPUT_TOKENS?: number } = {}): void {
  if (!Number.isSafeInteger(tokens) || tokens < 1) throw new Error('模型输出预留无效');
  if (config.MODEL_MAX_OUTPUT_TOKENS !== undefined && tokens > config.MODEL_MAX_OUTPUT_TOKENS) {
    throw new ModelContextError('本次输出预留超出配置的模型输出能力，请调整本次任务设置。');
  }
}

export function assertContextWindow(inputTokens: number, outputTokens: number, windowTokens: number): void {
  validateOutputReserve(outputTokens);
  if (!Number.isSafeInteger(inputTokens) || inputTokens < 0 || !Number.isSafeInteger(windowTokens) || windowTokens < 1) {
    throw new Error('上下文窗口估算无效');
  }
  if (inputTokens > windowTokens - outputTokens) throw new ModelContextError();
}

/** Material output uses available model capacity rather than a fixed product quota. */
export function availableMaterialOutput(inputTokens: number, windowTokens: number,
  config: { MODEL_MAX_OUTPUT_TOKENS?: number } = env()): number {
  const remaining = windowTokens - inputTokens;
  if (!Number.isSafeInteger(remaining) || remaining < 1) throw new ModelContextError();
  const output = Math.min(remaining, config.MODEL_MAX_OUTPUT_TOKENS ?? remaining);
  validateOutputReserve(output, config);
  return output;
}

/** Images occupy context too; never tokenize their binary serialization. */
export function messageTokens(message: ModelMessage): number {
  if (message.role === 'user' && Array.isArray(message.content)) {
    return estimateTokens({ ...message, content: message.content.filter((part) => part.type !== 'image') })
      + message.content.filter((part) => part.type === 'image').length * 4096;
  }
  return estimateTokens(message);
}

/** Shared estimate for compaction, final admission, and job reservations. */
export function modelInputTokens(input: { system: string; messages?: ModelMessage[]; prompt?: string; tools?: ToolSet; images?: Uint8Array[] }): number {
  const messages: ModelMessage[] = input.messages ?? [{ role: 'user', content: input.prompt ?? '' }];
  const schemas = Object.entries(input.tools ?? {}).map(([name, tool]) => ({ name, description: tool.description, schema: asSchema(tool.inputSchema).jsonSchema }));
  return estimateTokens(input.system) + estimateTokens(schemas) + messages.reduce((sum, message) => sum + messageTokens(message), 0)
    + 512 + (input.images?.length ?? 0) * 4096;
}
