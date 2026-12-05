import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { contentProfileRules, MATH_PROFILE, requireMaterialProfile, type ContentProfileRef } from '../content-profile';

/**
 * 提示词独立维护于代码仓库，运行记录保存所用版本（设计文档 §5.1）。
 * 结构：system.md 公共规则 + 各任务规则文件；每轮按任务装配。
 */
export const PROMPT_VERSION = '0.15.7';

/**
 * 资源目录依次尝试两处，取第一个存在的：
 *   <cwd>/src/agent               工作目录是 apps/server（next start、pnpm worker）
 *   <cwd>/apps/server/src/agent   从仓库根目录或 standalone 根目录启动
 */
const AGENT_DIRS = ['src/agent', 'apps/server/src/agent'];

/**
 * 进程内缓存：生产环境里内容按 PROMPT_VERSION 视为不可变，同一文件只读一次。
 * 开发和测试环境每次重读——改完 .md 即可生效，next dev / tsx watch 都不会因为 .md 变化重启进程。
 */
const resources = new Map<string, Promise<string>>();
let agentDir: string | undefined;

function resolveAgentDir(): string {
  if (agentDir) return agentDir;
  const candidates = AGENT_DIRS.map((dir) => path.resolve(dir));
  agentDir = candidates.find((dir) => existsSync(dir));
  if (!agentDir) throw new Error(`Luma 提示词资源目录不存在，已尝试：${candidates.join('、')}`);
  return agentDir;
}

/** 读取失败时给出带完整路径的错误；失败不进缓存，下次调用会重试 */
function loadResource(file: string): Promise<string> {
  return readFile(file, 'utf8').catch((err: unknown) => {
    resources.delete(file);
    throw new Error(`Luma 提示词资源缺失或不可读：${file}`, { cause: err });
  });
}

function readResource(...segments: string[]): Promise<string> {
  const file = path.join(resolveAgentDir(), ...segments);
  if (process.env.NODE_ENV !== 'production') return loadResource(file);
  let content = resources.get(file);
  if (!content) {
    content = loadResource(file);
    resources.set(file, content);
  }
  return content;
}

export type TutoringTask = 'dialogue' | 'lesson' | 'practice';

/** Read the shipped policy and pass its actual text to GPT; no model-side file/Git access. */
export async function loadTutoringPolicy(task: TutoringTask): Promise<string> {
  const source = await readResource('skills', 'luma-tutor', 'SKILL.md');
  const start = source.indexOf('\n## 教学边界\n');
  if (start < 0) throw new Error('Luma 教学策略资源不完整，拒绝在缺失策略时继续教学');
  // Exclude discovery metadata, attribution and development links from the model instructions.
  const policy = source.slice(start).trim();
  const scope = {
    dialogue: '本次负责教学对话。诊断、路线建议、误解核实和提示递进通过当前回复组织；读写记忆使用已提供工具和teaching.operations。',
    lesson: '本次只生成已请求的图文讲义或指定段落，不与学生现场对话，不等待回答。围绕已知卡点组织解释、图示、例子和可选思考点；严格遵守任务JSON结构。',
    practice: '本次只生成已请求的正式题组，不重新摸底、不创建路线、不等待回答。依据有效卡点选择基础与变式题；参考答案按题组协议生成，由服务端控制可见性。',
  }[task];
  return ['# Luma 伴学教学策略', policy, '# 本次职责与真实能力', scope].join('\n\n');
}

export async function loadPrompt(name: string): Promise<string> {
  return readResource('prompts', `${name}.md`);
}

/** Worker tasks receive the same pedagogy with task-specific boundaries, not chat instructions. */
export async function loadTeachingTaskPrompt(name: 'lesson' | 'lesson-revision' | 'practice', profile: ContentProfileRef = MATH_PROFILE): Promise<string> {
  const task = name === 'practice' ? 'practice' : 'lesson';
  const ref = requireMaterialProfile(profile);
  const [policy, prompt, rules] = await Promise.all([loadTutoringPolicy(task), loadPrompt(name), contentProfileRules(ref)]);
  return [rules, policy, prompt, task === 'lesson' ? await loadPrompt('graphics') : ''].filter(Boolean).join('\n\n');
}

export async function loadTeachingReviewPrompt(profile: ContentProfileRef, task: 'lesson' | 'practice' = 'lesson') {
  return [await contentProfileRules(requireMaterialProfile(profile)), await loadPrompt('review'), task === 'lesson' ? await loadPrompt('graphics') : ''].filter(Boolean).join('\n\n');
}
