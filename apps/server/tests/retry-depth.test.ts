import assert from 'node:assert/strict';
import test from 'node:test';
import { ErrorCode } from '@luma/shared';
import { db } from '../src/lib/db';
import { assertRetryWithinDepth, jobService, MAX_RETRY_DEPTH } from '../src/services/job.service';
import { recognitionService } from '../src/services/recognition.service';
import { replaceMethod } from './helpers/mock';

// 不连库：查询和事务都换成替身
process.env.DATABASE_URL = 'postgresql://review:review@localhost:5432/review';

type JobLink = { id: string; retryOfJobId: string | null };

test('后台材料重试不创建等待运行、不取消当前教学或额外调用模型', async (t) => {
  const job = { id: 'j0', conversationId: 'c', subjectId: 's', subjectRevisionId: 'r', runId: 'original', status: 'failed', type: 'lesson',
    payload: { subjectText: '区间最值', delivery: 'background' }, error: { retryable: true }, retryOfJobId: null, draftCheckpoint: null };
  replaceMethod(t, db.generationJob, 'findFirst', async () => job);
  replaceMethod(t, db, '$transaction', async (callback: any) => callback({
    $queryRaw: async () => [],
    generationJob: { findUnique: async () => null, create: async ({ data }: any) => { assert.equal(data.runId, 'original'); return { id: 'retry' }; } },
    subjectRevision: { findFirst: async () => ({ id: 'r', confirmedAt: new Date() }) },
    agentRun: {
      findFirst: async () => ({ id: 'other-running-turn' }),
      findUnique: async () => ({ taskFrame: { goals: [], planned: true } }),
      create: () => assert.fail('不应创建新教学运行'), update: () => assert.fail('不应取消当前教学'),
    },
  }));
  replaceMethod(t, jobService, 'get', async (_user: string, id: string) => ({ id }) as any);
  assert.equal((await jobService.retry('me', 'j0')).id, 'retry');
});

test('重试链沿 retryOfJobId 往回数，最多 5 层，到顶后拒绝再重试', async () => {
  assert.equal(MAX_RETRY_DEPTH, 5);
  // j0 是原任务，j1…j5 依次是上一次失败任务的重试
  const jobs = new Map<string, JobLink>(['j1', 'j2', 'j3', 'j4', 'j5'].map((id, index) => [id, { id, retryOfJobId: `j${index}` }]));
  jobs.set('j0', { id: 'j0', retryOfJobId: null });
  let queries = 0;
  const lookup = async ({ where }: { where: { id: string } }) => { queries += 1; return jobs.get(where.id) ?? null; };
  const tx = { generationJob: { findUnique: lookup } } as unknown as typeof db;

  // 已重试 0 到 4 次的任务还能再重试一次
  for (const id of ['j0', 'j1', 'j2', 'j3', 'j4']) await assertRetryWithinDepth(tx, jobs.get(id)!);

  // 已重试 5 次的任务被拒绝；查询次数有界
  queries = 0;
  await assert.rejects(assertRetryWithinDepth(tx, jobs.get('j5')!), (err: any) =>
    err.code === ErrorCode.INVALID_FORMAT && err.status === 400 && err.message === '该任务已重试多次，请重新生成');
  assert.equal(queries, MAX_RETRY_DEPTH);

  // 链条成环时循环仍然有界
  const cycle = { generationJob: { findUnique: async ({ where }: { where: { id: string } }) => ({ retryOfJobId: where.id === 'a' ? 'b' : 'a' }) } } as unknown as typeof db;
  await assert.rejects(assertRetryWithinDepth(cycle, { retryOfJobId: 'a' }), /已重试多次/);
  // 指向的任务已被删除：按到头处理
  await assertRetryWithinDepth({ generationJob: { findUnique: async () => null } } as unknown as typeof db, { retryOfJobId: 'deleted' });
});

test('到顶的重试在开启事务前就被拦下：材料任务与图片识别共用同一上限', async (t) => {
  const job = { id: 'j5', conversationId: 'c1', status: 'failed', type: 'lesson', payload: { subjectText: '题目' }, error: { retryable: true }, retryOfJobId: 'j4' };
  // j5 → j4 → j3 → j2 → j1 → j0：已经重试了 5 次
  replaceMethod(t, db.generationJob, 'findFirst', async () => job);
  replaceMethod(t, db.generationJob, 'findUnique', async ({ where }: any) => ({ retryOfJobId: where.id === 'j1' ? 'j0' : `j${Number(where.id[1]) - 1}` }));
  let transactions = 0;
  replaceMethod(t, db, '$transaction', async () => { transactions += 1; return job; });
  const tooDeep = (err: any) => err.code === ErrorCode.INVALID_FORMAT && err.message === '该任务已重试多次，请重新生成';
  await assert.rejects(jobService.retry('u1', 'j5'), tooDeep);
  await assert.rejects(recognitionService.action('u1', 'c1', 'j5', 'retry'), tooDeep);
  assert.equal(transactions, 0);
});
