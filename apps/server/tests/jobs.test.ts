import assert from 'node:assert/strict';
import test from 'node:test';
import { db } from '../src/lib/db';
import { JobLeaseLostError, publishArtifact, touchJob, failJob } from '../src/jobs/shared';
import { replaceMethod } from './helpers/mock';
import { markExpiredLeases, stopWorker } from '../src/jobs/runner';

process.env.DATABASE_URL = 'postgresql://review:review@localhost:5432/review';
delete process.env.OPENAI_BASE_URL;

const lease = { jobId: 'job-A', workerId: 'worker-A' };

test('材料截止时间独立于长租约回收，退出仅释放本worker的任务', async (t) => {
  const writes: any[] = [];
  replaceMethod(t, db.generationJob, 'updateMany', async (args: any) => { writes.push(args); return { count: 1 }; });
  await markExpiredLeases();
  assert.equal(writes[0].where.OR[1].deadlineAt.lte instanceof Date, true);
  assert.deepEqual(writes[0].where.OR[1].status.in, ['queued', 'running']);
  assert.equal(writes[0].data.status, 'failed');
  await stopWorker();
  assert.match(writes[1].where.leasedBy, /^worker-/);
  assert.equal(writes[1].where.status, 'running');
  assert.equal(writes[1].data.error.retryable, true);
  assert.equal(writes[1].data.leasedUntil, null);
});

function fixture(t: any, patch: Record<string, unknown> = {}, latestSubject = 'subject-A') {
  const initial = {
    id: 'job-A', conversationId: 'conversation-A', subjectRevisionId: 'subject-A',
    type: 'lesson', status: 'running', leasedBy: 'worker-A', leasedUntil: new Date(Date.now() + 60_000),
    ...patch,
  };
  let job: any = { ...initial };
  const artifacts: any[] = [];
  let failCompletion = false;
  let findArtifact: (args: any) => Promise<any> = async () => null;
  let findArtifactById: () => Promise<any> = async () => null;
  const update = (state: any, { where, data }: any) => {
    const matches = state.id === where.id && state.status === where.status && state.leasedBy === where.leasedBy &&
      state.leasedUntil && state.leasedUntil > where.leasedUntil.gt;
    if (!matches || (failCompletion && data.status === 'succeeded')) return { count: 0 };
    Object.assign(state, data);
    return { count: 1 };
  };
  replaceMethod(t, db.generationJob, 'updateMany', async (args: any) => update(job, args));
  replaceMethod(t, db, '$transaction', async (callback: any) => {
    const staged = { ...job };
    const pending: any[] = [];
    let locked = false;
    const result = await callback({
      $queryRaw: async () => { locked = true; return [{ id: job.conversationId }]; },
      generationJob: {
        findUniqueOrThrow: async () => ({ ...staged }),
        updateMany: async (args: any) => { assert.equal(locked, true); return update(staged, args); },
        update: async ({ data }: any) => Object.assign(staged, data),
      },
      subjectRevision: { findFirst: async () => ({ id: latestSubject }) },
      artifact: {
        findFirst: async (args: any) => findArtifact(args),
        findUnique: async () => findArtifactById(),
        create: async ({ data }: any) => {
          const artifact = { id: 'artifact-A', ...data };
          pending.push(artifact);
          return artifact;
        },
      },
    });
    job = staged;
    artifacts.push(...pending);
    return result;
  });
  return { artifacts, get job() { return job; }, failCompletion() { failCompletion = true; },
    findArtifact(byQuery: typeof findArtifact, byId?: typeof findArtifactById) {
      findArtifact = byQuery; findArtifactById = byId ?? (async () => null);
    } };
}

for (const [name, patch] of [
  ['已取消', { status: 'cancelled' }],
  ['已失效', { status: 'superseded' }],
  ['其他 worker', { leasedBy: 'worker-B' }],
  ['租约过期', { leasedUntil: new Date(0) }],
] as const) {
  test(`${name}的任务不能续租、写失败或发布成果`, async (t) => {
    const f = fixture(t, patch);
    await assert.rejects(touchJob(lease), JobLeaseLostError);
    await failJob(lease, 'TEST', 'failure', false);
    await assert.rejects(publishArtifact(lease, 'lesson', {}), JobLeaseLostError);
    assert.equal(f.artifacts.length, 0);
    assert.equal(f.job.status, 'status' in patch ? patch.status : 'running');
  });
}

test('题目更新后旧任务标记 superseded，不发布旧版本材料', async (t) => {
  const f = fixture(t, {}, 'subject-B');
  assert.equal(await publishArtifact(lease, 'lesson', {}), null);
  assert.equal(f.job.status, 'superseded');
  assert.equal(f.artifacts.length, 0);
});

test('题组、题目及 succeeded 在同一事务中发布，重复发布被拒绝', async (t) => {
  const f = fixture(t, { type: 'exercise_set' });
  const exercises = [1, 2].map((order) => ({ order, stem: 'test', topic: 'test', difficulty: 'basic', purpose: 'test', answer: '1', analysis: 'test' }));
  assert.equal(await publishArtifact(lease, 'exercise_set', { count: 2 }, exercises), 'artifact-A');
  assert.equal(f.job.status, 'succeeded');
  assert.equal(f.artifacts[0].exercises.create.length, 2);
  await assert.rejects(publishArtifact(lease, 'exercise_set', {}), JobLeaseLostError);
  assert.equal(f.artifacts.length, 1);
});

test('完成前租约失效时，整个成果写入回滚', async (t) => {
  const f = fixture(t);
  f.failCompletion();
  await assert.rejects(publishArtifact(lease, 'lesson', {}), JobLeaseLostError);
  assert.equal(f.artifacts.length, 0);
  assert.equal(f.job.status, 'running');
});

const lesson = { title: '二次函数最值', sections: ['s1', 's2', 's3'].map((id) => ({ id, heading: id, body: '正文' })),
  diagrams: [{ sectionId: 's1', content: { title: '示意图', steps: [{ label: '看', detail: '观察' }, { label: '想', detail: '思考' }] } }] };
const sourceLesson = { artifactId: 'lesson-v1', artifactVersion: 1, sectionId: 's1', lesson };

test('局部修订只能发布在最新讲义之上：来源已被新版本覆盖时标记 superseded 并写明原因', async (t) => {
  const f = fixture(t, { payload: { sourceLesson } });
  f.findArtifact(async () => ({ id: 'lesson-v2', version: 2 }));
  assert.equal(await publishArtifact(lease, 'lesson', { lesson: { ...lesson, title: '改后' } }), null);
  assert.equal(f.job.status, 'superseded');
  assert.equal(f.job.error.code, 'SOURCE_LESSON_STALE');
  assert.match(f.job.error.message, /更新的版本/);
  assert.equal(f.artifacts.length, 0);
});

test('来源仍是最新且未被改动时，局部修订发布为下一个版本', async (t) => {
  const f = fixture(t, { payload: { sourceLesson } });
  f.findArtifact(async () => ({ id: 'lesson-v1', version: 1 }), async () => ({ version: 1, publishStatus: 'published', content: { lesson } }));
  assert.equal(await publishArtifact(lease, 'lesson', { lesson: { ...lesson, title: '改后' } }), 'artifact-A');
  assert.equal(f.job.status, 'succeeded');
  assert.equal(f.artifacts[0].version, 2);
});

test('来源讲义的内容与任务快照不一致时不发布', async (t) => {
  const f = fixture(t, { payload: { sourceLesson } });
  f.findArtifact(async () => ({ id: 'lesson-v1', version: 1 }),
    async () => ({ version: 1, publishStatus: 'published', content: { lesson: { ...lesson, title: '已被别处修改' } } }));
  assert.equal(await publishArtifact(lease, 'lesson', { lesson }), null);
  assert.equal(f.job.status, 'superseded');
  assert.equal(f.artifacts.length, 0);
});
