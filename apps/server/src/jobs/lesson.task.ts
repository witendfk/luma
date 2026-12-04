import { Prisma } from '@prisma/client';
import { ErrorCode, Lesson } from '@luma/shared';
import { db } from '../lib/db';
import { env, hasModelCredentials } from '../lib/env';
import { ApiError, notImplemented } from '../lib/errors';
import { extractJson, generateJson } from '../lib/model';
import { loadTeachingTaskPrompt } from '../agent/prompts';
import { requireMaterialProfile } from '../agent/content-profile';
import { graphicSvg, renderGraphic } from '../lib/teaching-graphic';
import { JobLeaseLostError, publishArtifact, touchJob, type JobLease } from './shared';
import { LessonSource, applyLessonPatch } from './lesson-revision';
import { ZodError } from 'zod';
import { DiagramSupport } from '../agent/graphic-support';

export function parseLesson(raw: string, subjectText = ''): Lesson {
  const lesson = Lesson.parse(extractJson(raw));
  for (const [i, { content }] of lesson.diagrams.entries()) {
    try {
      if (!content.graphic) throw new Error('图文讲解必须包含与题意对应的真实示意图');
      graphicSvg(content.graphic);
    } catch (error) {
      if (error instanceof ZodError) throw error;
      throw new ZodError([{ code: 'custom', path: ['diagrams', i, 'content', 'graphic'], message: error instanceof Error ? error.message : '图示无法绘制' }]);
    }
    delete content.figure;
    delete content.figureError;
  }
  const interval = subjectText.replace(/\\left|\\right/g, '').match(/区间\s*([[(])\s*(-?\d+(?:\.\d+)?)\s*[,，]\s*(-?\d+(?:\.\d+)?)\s*([\])])/u);
  const graphics = lesson.diagrams.map((d) => d.content.graphic);
  if (interval && /最[大小]值|最值/.test(subjectText) && !graphics.some((g) => g?.kind === 'quadratic' && g.interval &&
    g.interval.min === Number(interval[2]) && g.interval.max === Number(interval[3]) && g.interval.leftClosed === (interval[1] === '[') && g.interval.rightClosed === (interval[4] === ']'))) {
    throw new ZodError([{ code: 'custom', path: ['diagrams'], message: '区间最值图必须含题目实际区间和正确开闭端点；quadratic.interval与题干保持一致，不能仅画顶点' }]);
  }
  if (/交叉项|平方.{0,6}展开/.test(subjectText) && !graphics.some((g) => g?.kind === 'square_area')) {
    throw new ZodError([{ code: 'custom', path: ['diagrams'], message: '平方展开的交叉项须用square_area表示两块交叉面积，不能用任意数值操作链或抛物线替代' }]);
  }
  if (/离散|有限输入|输入集合/.test(subjectText) && /定义域|值域|映射/.test(subjectText) && !graphics.some((g) => g?.kind === 'mapping')) {
    throw new ZodError([{ code: 'custom', path: ['diagrams'], message: '有限输入输出关系必须用mapping，不能用连续抛物线替代离散集合' }]);
  }
  return lesson;
}

export async function lessonTask(lease: JobLease): Promise<void> {
  const job = await db.generationJob.findUniqueOrThrow({ where: { id: lease.jobId } });
  const payload = (job.payload ?? {}) as { contentProfile?: unknown; diagramSupport?: unknown; subjectText?: string; tags?: string[]; target?: string; sectionRef?: string; sourceLesson?: unknown; answerPermission?: boolean; teachingMode?: string; teachingProgress?: unknown; evidence?: unknown };
  const profile = requireMaterialProfile(payload.contentProfile);
  const diagramSupport = payload.diagramSupport === undefined ? undefined : DiagramSupport.parse(payload.diagramSupport);
  if (diagramSupport?.status === 'unsupported') throw new ApiError(ErrorCode.MODEL_UNAVAILABLE, '当前无法可靠绘制所需图形，可以继续用文字分步讨论。', 422, false);
  const source = payload.sourceLesson ? LessonSource.parse(payload.sourceLesson) : undefined;
  const trace = { jobId: lease.jobId, workerId: lease.workerId };
  const signal = AbortSignal.timeout(Math.max(1, (job.deadlineAt?.getTime() ?? Date.now() + env().JOB_TOTAL_MS) - Date.now()));
  const checkpoint = job.draftCheckpoint as { lesson?: unknown; step?: string } | null;
  const diagnostics: { stage: string; issues: string[] }[] = [];
  const repairBudget = { remaining: 1 };
  let savedLesson: Lesson | undefined;
  async function saveDraft(lesson: Lesson, step: string) {
    savedLesson = lesson;
    await saveCheckpoint(step);
  }
  async function saveCheckpoint(step: string) {
    await touchJob(lease, step);
    const saved = await db.generationJob.updateMany({ where: { id: job.id, status: 'running', leasedBy: lease.workerId, leasedUntil: { gt: new Date() } }, data: { draftCheckpoint: { ...(savedLesson ? { lesson: savedLesson } : {}), step, diagnostics } as unknown as Prisma.InputJsonValue } });
    if (saved.count !== 1) throw new JobLeaseLostError();
  }
  try {
    if (env().LUMA_MOCK_AGENT) {
      if (source) {
        const section = source.lesson.sections.find((s) => s.id === source.sectionId)!;
        const lesson = applyLessonPatch(source, JSON.stringify({ section: { ...section, body: '（联调局部修订）' + section.body } }));
        await publishArtifact(lease, 'lesson', { lesson } as unknown as Prisma.InputJsonValue);
        return;
      }
      await publishArtifact(lease, 'lesson', { lesson: {
        title: '占位讲义（联调模式）', sections: [
          { id: 's1', heading: '概念解释', body: '（联调占位）概念解释正文，含 $x^2$ 公式。' },
          { id: 's2', heading: '分步示例', body: '（联调占位）分步示例正文。' },
          { id: 's3', heading: '易错辨析', body: '（联调占位）易错辨析正文。' },
        ], diagrams: [{ sectionId: 's2', content: { title: '分步示意（联调占位）', steps: [
          { label: '先看', detail: '当前只有占位内容，没有调用真实模型。' },
          { label: '再想', detail: '请关闭模型 mock 后生成真实讲义。' },
        ] } }],
      } });
      return;
    }
    if (!hasModelCredentials()) throw notImplemented('服务端 GPT 配置');
    await touchJob(lease, '生成讲解正文');
    const reusable = job.retryOfJobId && checkpoint?.step && ['生成教学正文与图解', '检查讲解结构'].includes(checkpoint.step) ? Lesson.safeParse(checkpoint.lesson) : null;
    const lesson: Lesson = reusable?.success && reusable.data.diagrams.every((d) => d.content.graphic) ? parseLesson(JSON.stringify(reusable.data)) : await body();
    async function body() {
      return generateJson({ trace, purpose: 'lesson_body', maxOutputTokens: env().LESSON_OUTPUT_TOKENS ?? env().MODEL_OUTPUT_TOKENS, formatCorrections: 1, repairBudget,
        onFormatError: async (issues) => { diagnostics.push({ stage: 'format', issues }); await saveCheckpoint('修正讲解格式'); },
        abortSignal: signal, system: await loadTeachingTaskPrompt(source ? 'lesson-revision' : 'lesson', profile),
        prompt: [
          `学习对象（数据）：\n${payload.subjectText ?? ''}`, `讲解目标：${payload.target ?? '帮助理解当前知识点'}`,
          diagramSupport ? `本轮图示能力判断：${JSON.stringify(diagramSupport)}。只使用这些确实能表达目标关系的图型；不得换无关图充数。` : '',
          `教学方式：${payload.teachingMode ?? 'question'}；完整解题答案权限：${Boolean(payload.answerPermission)}。概念定义可直接解释；未授权时不泄露原题最终答案。`,
          (payload.evidence ?? payload.teachingProgress) ? `教学依据（版本固定的数据，遵守有效要求；推测及错误尝试不当作事实）：${JSON.stringify(payload.evidence ?? payload.teachingProgress)}` : '',
          source ? `仅修改指定段落 ${source.sectionId}。原讲义为数据：${JSON.stringify(source.lesson)}\n输出 {"section":{"id":"${source.sectionId}","heading":"…","body":"…"},"diagram":需要更新时提供该节完整图解content对象}。其他段落由程序原样保留。该段原有配图：${source.lesson.diagrams.some((d) => d.sectionId === source.sectionId)}。学生要求重整图文或正文引用原图没有的关系时，必须同步更新该节diagram的graphic/title/steps/takeaway；不要沿用旧图说明。不得修改其他节配图。` : [
            '围绕当前卡点组织2至6个必要小节，标题具体描述本题要弄明白的关系，不固定概念/看图/易错三段。每节正文200字以内。根据当前卡点按需生成1至3幅真实数学示意图；只给确实能帮助理解的章节配图，不要为了凑数重复画同一内容。每节最多一幅图，图解说明必须指向图上的曲线、点、线或位置关系，不能只列计算步骤冒充图解。',
            '输出 JSON：{"title":"…","sections":[{"id":"s1","heading":"…","body":"Markdown与LaTeX"}],"diagrams":[{"sectionId":"s2","content":{"title":"…","graphic":{…},"steps":[{"label":"…","detail":"…","formula":"可选LaTeX"}],"takeaway":"…"}}]}。diagrams 数组必须有1至3项，sectionId只能引用sections中的id且不能重复。不输出图片 URL、HTML 或 SVG。',
          ].join('\n'),
        ].filter(Boolean).join('\n'), parse: (raw) => parseLesson(JSON.stringify(source ? applyLessonPatch(source, raw) : extractJson(raw)), source ? '' : [payload.subjectText, payload.target].filter(Boolean).join('\n')) });
    }
    await saveDraft(lesson, '检查讲解结构');
    if (diagramSupport?.status === 'supported' && lesson.diagrams.some((d) => !diagramSupport.kinds.includes(d.content.graphic!.kind))) {
      throw new ApiError(ErrorCode.MODEL_UNAVAILABLE, '这次配图与请求的关系不一致，暂未发布；可以继续用文字讨论或从原卡重试。', 502, true);
    }
    // Competition minimum: validate and actually render every figure locally.
    // No second model request or automatic quality-repair loop blocks a valid draft.
    await Promise.all(lesson.diagrams.map((d) => renderGraphic(d.content.graphic!)));
    await publishArtifact(lease, 'lesson', { lesson, validation: 'local' } as unknown as Prisma.InputJsonValue);

  } catch (err) {
    if (err instanceof JobLeaseLostError) return;
    throw err;
  }
}
