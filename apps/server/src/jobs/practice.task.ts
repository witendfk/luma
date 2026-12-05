import { Prisma } from '@prisma/client';
import { z } from 'zod';
import type { LanguageModel } from 'ai';
import type { JobModelTrace } from '../lib/model-accounting';
import { ErrorCode } from '@luma/shared';
import { db } from '../lib/db';
import { env, hasModelCredentials } from '../lib/env';
import { ApiError, notImplemented } from '../lib/errors';
import { parseReview } from './review';
import { extractJson, generateJson } from '../lib/model';
import { loadTeachingReviewPrompt, loadTeachingTaskPrompt } from '../agent/prompts';
import { requireMaterialProfile } from '../agent/content-profile';
import { JobLeaseLostError, publishArtifact, touchJob, type JobLease } from './shared';

/**
 * 题组任务（设计文档 §8.2 / §8.4）：
 * 出题 → 独立复算复核 → 共用一次格式/质量修复额度 → 再复核 → 事务内发布。
 * 作答阶段答案不下发由接口投影保证（§8.2）；发布前核验来源版本未被替换。
 */

const Practice = z.object({ exercises: z.array(z.object({
  order: z.number().int().positive().optional(), stem: z.string().trim().min(1).max(4000),
  topic: z.string().trim().min(1).max(200).default('综合'),
  difficulty: z.enum(['basic', 'variant', 'transfer']).default('basic'),
  purpose: z.string().trim().min(1).max(400).default('巩固练习'),
  answer: z.string().trim().min(1).max(4000), analysis: z.string().trim().min(1).max(8000),
})).min(2).max(3) });
export type PracticeStructure = z.infer<typeof Practice>;
interface PracticeInput {
  subjectText?: string; tags?: string[]; count?: number; difficulty?: string;
  evidence?: unknown; practiceLesson?: unknown;
  studentRequest?: { messageId: string; text: string };
}

/** Production orchestration; SDK injection is server-only for isolated tests. */
export async function generateReviewedPractice(payload: PracticeInput, opts: {
  system: string; reviewSystem: string; signal: AbortSignal; trace?: JobModelTrace; model?: LanguageModel;
  candidate?: PracticeStructure;
  onStage: (stage: string, detail?: { practice?: PracticeStructure; issues?: string[]; raw?: string }) => Promise<void>;
}): Promise<PracticeStructure> {
  const repairBudget = { remaining: 1 };
  const count = payload.count ?? 2;
  const context = [
    `学习对象：\n${payload.subjectText ?? ''}`,
    `教学依据（版本固定的数据，错误尝试不当作结论）：${JSON.stringify(payload.evidence ?? null)}`,
    ...(payload.studentRequest ? [`学生本次练习请求：${JSON.stringify(payload.studentRequest.text)}。结合已确认知识范围遵守题数、难度分配和关注点；不同题目可有不同难度。`] : []),
    ...(payload.practiceLesson ? [`来源讲义范围（只取知识范围，不照抄原题）：${JSON.stringify(payload.practiceLesson)}`] : []),
    `知识点标签：${(payload.tags ?? []).join('、') || '无'}`,
    `生成${count}道题${payload.difficulty ? `，难度侧重${payload.difficulty}` : ''}。`,
  ].join('\n');
  const format = '输出JSON：{"exercises":[{"order":1,"stem":"…","topic":"…","difficulty":"basic|variant|transfer","purpose":"…","answer":"…","analysis":"…"}]}。公式用LaTeX，条件完整、可解，答案与解析一致。';
  const parse = (raw: string) => {
    const value = Practice.parse(extractJson(raw));
    if (value.exercises.length !== count) throw new z.ZodError([{ code: 'custom', path: ['exercises'], message: `题数必须为${count}` }]);
    return { exercises: value.exercises.map((ex, i) => ({ ...ex, order: i + 1 })) };
  };
  const shared = { model: opts.model, trace: opts.trace, abortSignal: opts.signal, repairBudget,
    maxOutputTokens: env().PRACTICE_OUTPUT_TOKENS ?? env().MODEL_OUTPUT_TOKENS };
  let practice = opts.candidate ? parse(JSON.stringify(opts.candidate)) : await generateJson({ ...shared, system: opts.system, purpose: 'practice',
    prompt: `${context}\n${format}`, parse, formatCorrections: 1,
    onFormatError: async (issues, detail) => opts.onStage('修正题组格式', { issues, raw: detail.raw }) });
  for (let attempt = 0; attempt < 2; attempt++) {
    opts.signal.throwIfAborted();
    await opts.onStage(attempt ? '再次复算复核' : '复算复核', { practice });
    const review = await generateJson({ ...shared, system: opts.reviewSystem, purpose: 'practice_review',
      prompt: `${context}\n独立复算每题，检查条件完整可解、题干答案解析一致及训练范围。\n题组：${JSON.stringify(practice)}\n输出{"pass":boolean,"issues":string[]}；每个问题注明题号、具体错误与最小修复建议。`,
      parse: parseReview, formatCorrections: 1,
      onFormatError: async (issues, detail) => opts.onStage('修正题组复核格式', { practice, issues, raw: detail.raw }) });
    if (review.pass && !review.issues.length) return practice;
    const issues = review.issues.length ? review.issues : ['复核没有确认通过；重新独立求解并检查各题条件、答案及解析。'];
    await opts.onStage('记录题组问题', { practice, issues });
    if (attempt || repairBudget.remaining <= 0) throw new ApiError(ErrorCode.MODEL_UNAVAILABLE, '这组练习暂时未能完成，已有学习记录保留；可以从原卡重试。', 502, true);
    repairBudget.remaining--;
    opts.signal.throwIfAborted();
    await opts.onStage('修正题组', { practice, issues });
    practice = await generateJson({ ...shared, system: opts.system, purpose: 'practice_repair',
      prompt: `${context}\n待修复题组（不是正确答案）：${JSON.stringify(practice)}\n独立复核问题清单：${JSON.stringify(issues)}\n仅修复这些实质问题，保留原训练范围与题数，重新求解受影响题并同步修改答案和解析。必须返回完整修订题组。\n${format}`, parse });
  }
  throw new ApiError(ErrorCode.MODEL_UNAVAILABLE, '这组练习暂未完成，可以从原卡重试。', 502, true);
}

export async function practiceTask(lease: JobLease): Promise<void> {
  const job = await db.generationJob.findUniqueOrThrow({ where: { id: lease.jobId } });
  const payload = (job.payload ?? {}) as {
    contentProfile?: unknown;
    subjectText?: string;
    tags?: string[];
    count?: number;
    difficulty?: string;
    evidence?: unknown;
    practiceLesson?: unknown;
    studentRequest?: { messageId: string; text: string };
  };
  const profile = requireMaterialProfile(payload.contentProfile);

  try {
    await touchJob(lease, '生成题目');
    let practice: PracticeStructure;
    if (env().LUMA_MOCK_AGENT || !hasModelCredentials()) {
      if (!env().LUMA_MOCK_AGENT) {
        throw notImplemented('题组生成（未配置模型且未开启联调模式）');
      }
      practice = {
        exercises: [1, 2].map((order) => ({
          order,
          stem: `占位练习题 ${order}（联调模式）：求 $f(x)=x^2$ 在 $[0,1]$ 上的最小值。`,
          topic: '联调占位',
          difficulty: 'basic',
          purpose: '验证练习闭环流程',
          answer: '0（占位答案）',
          analysis: '占位解析：作答阶段不应下发本字段（§8.2 题目侧/答案侧分离投影）。',
        })),
      };
    } else {
      const checkpoint = job.draftCheckpoint as { practice?: unknown; diagnostics?: Array<{ stage: string; issues: string[]; raw?: string; rawTruncated?: boolean }> } | null;
      const parsedCandidate = Practice.safeParse(checkpoint?.practice);
      const candidate = parsedCandidate.success && parsedCandidate.data.exercises.length === (payload.count ?? 2) ? parsedCandidate.data : undefined;
      const diagnostics = [...(checkpoint?.diagnostics ?? [])];
      practice = await generateReviewedPractice(payload, {
        candidate,
        trace: { jobId: lease.jobId, workerId: lease.workerId },
        signal: AbortSignal.timeout(Math.max(1, (job.deadlineAt?.getTime() ?? Date.now() + env().JOB_TOTAL_MS) - Date.now())),
        system: await loadTeachingTaskPrompt('practice', profile),
        reviewSystem: await loadTeachingReviewPrompt(profile, 'practice'),
        onStage: async (stage, detail) => {
          await touchJob(lease, stage);
          if (detail?.issues) diagnostics.push({ stage, issues: detail.issues,
            ...(detail.raw === undefined ? {} : { raw: detail.raw.slice(0, 24000), rawTruncated: detail.raw.length > 24000 }) });
          const saved = await db.generationJob.updateMany({ where: { id: lease.jobId, status: 'running', leasedBy: lease.workerId, leasedUntil: { gt: new Date() } },
            data: { draftCheckpoint: { stage, ...(detail?.practice ? { practice: detail.practice } : {}), diagnostics } as unknown as Prisma.InputJsonValue } });
          if (saved.count !== 1) throw new JobLeaseLostError();
        },
      });
    }

    const artifactId = await publishArtifact(
      lease,
      'exercise_set',
      { count: practice.exercises.length } as Prisma.InputJsonValue,
      practice.exercises.map((ex, i) => ({
        order: ex.order ?? i + 1,
        stem: ex.stem,
        topic: ex.topic ?? '综合',
        difficulty: ex.difficulty ?? 'basic',
        purpose: ex.purpose ?? '巩固练习',
        answer: ex.answer,
        analysis: ex.analysis,
      })),
    );
    if (artifactId === null) return; // 来源已更新：任务被标记 superseded
  } catch (err) {
    if (err instanceof JobLeaseLostError) return;
    throw err;
  }
}
