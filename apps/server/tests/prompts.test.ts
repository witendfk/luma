import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { contentProfileRules, MATH_PROFILE } from '../src/agent/content-profile';
import { loadPrompt, loadTeachingReviewPrompt, loadTeachingTaskPrompt, loadTutoringPolicy, PROMPT_VERSION } from '../src/agent/prompts';

const server = path.resolve(__dirname, '..');
const repo = path.resolve(server, '../..');
const sha = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');
const read = (...segments: string[]) => fs.readFileSync(path.join(server, 'src', 'agent', ...segments), 'utf8');

/** 提示词进模型请求，文本和拼接顺序都不能漂移；改了提示词文件要同步 PROMPT_VERSION */
test('提示词各入口返回的文本与磁盘原文逐字一致，拼接顺序固定', async () => {
  assert.match(PROMPT_VERSION, /^\d+\.\d+\.\d+$/);
  const names = fs.readdirSync(path.join(server, 'src/agent/prompts')).filter((file) => file.endsWith('.md'));
  assert.ok(names.length >= 5);
  for (const file of names) assert.equal(sha(await loadPrompt(file.replace(/\.md$/, ''))), sha(read('prompts', file)), file);

  // 教学策略取自 SKILL.md“教学边界”起的正文，前面加固定标题，后面接本次职责
  const skill = read('skills', 'luma-tutor', 'SKILL.md');
  const policy = skill.slice(skill.indexOf('\n## 教学边界\n')).trim();
  assert.ok(policy.length > 0);
  assert.ok((await loadTutoringPolicy('dialogue')).startsWith(`# Luma 伴学教学策略\n\n${policy}\n\n# 本次职责与真实能力\n\n本次负责教学对话。`));
  assert.ok((await loadTutoringPolicy('lesson')).startsWith(`# Luma 伴学教学策略\n\n${policy}\n\n# 本次职责与真实能力\n\n本次只生成已请求的图文讲义`));

  // 顺序：学科规则 → 教学策略 → 任务提示词 →（讲义）图示契约；练习和练习复核不带图示契约
  const [rules, teaching, lesson, graphics] = await Promise.all([contentProfileRules(MATH_PROFILE), loadTutoringPolicy('lesson'), loadPrompt('lesson'), loadPrompt('graphics')]);
  assert.equal(await loadTeachingTaskPrompt('lesson'), [rules, teaching, lesson, graphics].join('\n\n'));
  assert.equal(await loadTeachingTaskPrompt('practice'), [rules, await loadTutoringPolicy('practice'), await loadPrompt('practice')].join('\n\n'));
  assert.equal(await loadTeachingReviewPrompt(MATH_PROFILE), [rules, await loadPrompt('review'), graphics].join('\n\n'));
  assert.equal(await loadTeachingReviewPrompt(MATH_PROFILE, 'practice'), [rules, await loadPrompt('review')].join('\n\n'));
});

type NodeEnv = 'development' | 'production' | 'test';

/** 在指定工作目录和 NODE_ENV 下起一个新进程加载提示词模块，返回它打印的结果 */
function loadInFreshProcess(cwd: string, nodeEnv: NodeEnv, script: string): any {
  const entry = JSON.stringify(path.join(server, 'src/agent/prompts/index.ts'));
  const output = execFileSync(process.execPath, ['--require', require.resolve('tsx/cjs'), '-e', `const entry = ${entry};\n${script}`], {
    cwd, env: { PATH: process.env.PATH, NODE_ENV: nodeEnv }, encoding: 'utf8',
  });
  return JSON.parse(output.split('\n').find((line) => line.startsWith('__RESULT__'))!.slice('__RESULT__'.length));
}

/** 记录进程里对磁盘的全部读取：并发 3 次 + 顺序 1 次读 system，再读一个不存在的文件 */
const COUNT_READS = `
  const fs = require('node:fs');
  const reads = [];
  const original = fs.promises.readFile;
  fs.promises.readFile = async (...args) => { reads.push(String(args[0])); return original(...args); };
  const prompts = require(entry);
  (async () => {
    await Promise.all([prompts.loadPrompt('system'), prompts.loadPrompt('system'), prompts.loadPrompt('system')]);
    await prompts.loadPrompt('system');
    const out = { reads };
    try { await prompts.loadPrompt('does-not-exist'); out.missing = null; }
    catch (err) { out.missing = { message: err.message, cause: err.cause?.code }; }
    console.log('__RESULT__' + JSON.stringify(out));
  })().catch((err) => { console.error(err); process.exit(1); });
`;
const systemReads = (files: string[]) => files.filter((file) => file.endsWith(`${path.sep}system.md`)).length;

test('从仓库根目录启动时按 <cwd>/apps/server/src/agent 找到资源；生产环境同一文件只读一次；缺失时报出完整路径', () => {
  const out = loadInFreshProcess(repo, 'production', COUNT_READS);
  const agentDir = path.join(repo, 'apps', 'server', 'src', 'agent');
  // 读的是第二候选目录；四次调用只读一次
  assert.ok(out.reads.every((file: string) => file.startsWith(agentDir + path.sep)), JSON.stringify(out.reads));
  assert.equal(systemReads(out.reads), 1);
  // 失败的那次读取会出现一次：失败不进缓存
  assert.deepEqual(out.missing, { message: `Luma 提示词资源缺失或不可读：${path.join(agentDir, 'prompts', 'does-not-exist.md')}`, cause: 'ENOENT' });
});

test('开发和测试环境不缓存：每次调用都重读，改完提示词文件不需要重启进程', () => {
  for (const nodeEnv of ['development', 'test'] as const) {
    assert.equal(systemReads(loadInFreshProcess(server, nodeEnv, COUNT_READS).reads), 4, nodeEnv);
  }
});

test('两处候选目录都不存在时，报错列出尝试过的完整路径', () => {
  const out = loadInFreshProcess(os.tmpdir(), 'test', `
    require(entry).loadPrompt('system').then(
      () => console.log('__RESULT__' + JSON.stringify({ error: null })),
      (err) => console.log('__RESULT__' + JSON.stringify({ error: err.message, cwd: process.cwd() })),
    );
  `);
  assert.equal(out.error, `Luma 提示词资源目录不存在，已尝试：${path.join(out.cwd, 'src', 'agent')}、${path.join(out.cwd, 'apps', 'server', 'src', 'agent')}`);
});
