import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { PrismaClient } from '@prisma/client';
import { MockLanguageModelV2, convertArrayToReadableStream } from 'ai/test';
import { loadWorkerEnv } from '../../src/worker/load-env';

loadWorkerEnv();
// Exercise the production driver and database. Only the external model is a
// deterministic boundary: this proves orchestration, not model intelligence.
process.env.LUMA_MOCK_AGENT = '0';
delete process.env.OPENAI_API_KEY;
delete process.env.LUMA_IMAGE_API_KEY;

const criteria = [
  { id: 'domain', description: '说明定义域关于原点对称', requiresIndependent: true },
  { id: 'parity', description: '根据相反数代入关系判断奇偶性', requiresIndependent: true },
];
const task = (prompt: string) => ({ prompt, taskKind: 'explanation', criteria });
const plan = (learningIntent = 'continue') => ({ contentProfileId: 'math', learningIntent, goals: [], memories: [] });
const evidence = (id: string, quote: string, met = true) => ({ criterionId: id, met, quote, evidenceType: 'reasoning', feedback: met ? '说明清楚' : '尚未作答' });

test('对话教学需求流程（真实服务与隔离数据库，仅替换外部模型）', async t => {
  // A private schema prevents the running development worker from claiming
  // test jobs. No test can accidentally issue a paid background model call.
  const schema = `flow_${randomUUID().replaceAll('-', '')}`;
  const url = new URL(process.env.DATABASE_URL!);
  const admin = new PrismaClient();
  await admin.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`);
  url.searchParams.set('schema', schema);
  process.env.DATABASE_URL = url.toString();
  try {
    execFileSync(process.execPath, [require.resolve('prisma/build/index.js'), 'db', 'push', '--skip-generate', '--schema', 'prisma/schema.prisma'],
      { env: process.env, stdio: 'pipe' });
  } catch {
    await admin.$executeRawUnsafe(`DROP SCHEMA "${schema}" CASCADE`);
    await admin.$disconnect();
    throw new Error('隔离测试schema初始化失败');
  }
  const { db } = await import('../../src/lib/db');
  const { conversationService } = await import('../../src/services/conversation.service');
  const { runService } = await import('../../src/services/run.service');
  const { drive } = await import('../../src/agent/loop');
  const { learningRouteView } = await import('../../src/services/learning-route');
  const { textOf } = await import('../../src/agent/blocks');

  const user = await db.user.create({ data: { openid: `dev:flow-${randomUUID()}` } });
  try {
    let conversation = await conversationService.create(user.id, { initialText: '我想练一下函数奇偶性', subjectType: 'question' });
    let lastRunId = '';
    async function route() {
      const detail = await conversationService.get(user.id, conversation.id);
      return (await learningRouteView(db, detail.subject!.id))!;
    }
    async function turn(student: string, reply: Record<string, unknown>, body: string, options: { jobs?: number; deferred?: boolean } = {}) {
      const started = await runService.startRun(user.id, conversation.id, { requestId: randomUUID(), text: student });
      lastRunId = started.run.id;
      const input = JSON.stringify({ understanding: { status: 'clear' }, disposition: 'wait_user',
        replyIntent: 'guidance', assistance: 'none', plan: plan(), content: [{ type: 'paragraph', text: body }], ...reply });
      const model = new MockLanguageModelV2({ doStream: async () => ({ stream: convertArrayToReadableStream([
        { type: 'stream-start' as const, warnings: [] },
        { type: 'tool-input-start' as const, id: 'reply', toolName: 'respond' },
        ...Array.from({ length: Math.ceil(input.length / 17) }, (_, index) => ({ type: 'tool-input-delta' as const, id: 'reply', delta: input.slice(index * 17, index * 17 + 17) })),
        { type: 'tool-input-end' as const, id: 'reply' },
        { type: 'tool-call' as const, toolCallId: 'reply', toolName: 'respond', input },
        { type: 'finish' as const, finishReason: 'tool-calls' as const, usage: { inputTokens: 20, outputTokens: 20, totalTokens: 40 } },
      ]) }) });
      const events: any[] = [];
      await drive(started.run.id, event => { events.push(event); }, undefined, { model });
      const run = await db.agentRun.findUniqueOrThrow({ where: { id: started.run.id } });
      assert.ok(['waiting_user', 'completed'].includes(run.status), JSON.stringify(run.error));
      if (!options.deferred) assert.equal((run.counters as any).pendingLearning, undefined, '成功对话不能遗留待保存记录');
      if (!options.deferred) assert.equal((run.counters as any).learningFailure, undefined, '流程有保存缺陷必须让用例失败');
      assert.equal(model.doStreamCalls.length, 1, '不得为了记录重生成正文');
      assert.ok(events.some(event => event.type === 'text.delta'), '正文需要流式输出');
      const message = await db.message.findFirstOrThrow({ where: { runId: run.id, role: 'assistant' } });
      assert.ok(textOf(message.content).includes(body), '已展示正文保留');
      assert.equal((message.content as any).learningRecord?.status === 'pending', Boolean(options.deferred));
      assert.equal(await db.generationJob.count({ where: { conversationId: conversation.id } }), options.jobs ?? 0, '仅授权材料请求才可生成任务');
      return { started, run, message, events };
    }
    await t.test('AC-06/16/22/27/28 分步作答、澄清、换题返回、完成与主动手记', async () => {
    const start = await turn('我想练一下函数奇偶性', { plan: plan('start'), learning: { action: 'create', goal: '用定义判断奇偶性',
      goalQuote: '练一下函数奇偶性', nodes: [{ key: 'parity', objective: '用定义判断奇偶性', criteria }], initialCheck: { nodeKey: 'parity', ...task('判断h(x)=x³+x的奇偶性，并说明理由。') } } }, '试试这道。');
    let state = await route();
    const a = state.nodes[0]!.check!.id, nodeId = state.nodes[0]!.id;
    assert.ok(textOf(start.message.content).includes('判断h(x)='), '承诺验证必须同时交付可见题干');
    const partial = await turn('定义域是所有实数，正负数成对，后面还没想好', { learning: { action: 'update', routeId: state.id, expectedVersion: state.version,
      check: { action: 'evaluate', checkId: a, evaluation: 'insufficient_evidence', criteriaResults: [evidence('domain', '定义域是所有实数，正负数成对'), evidence('parity', '', false)] } } }, '定义域这一步对了，接着想。');
    state = await route();
    const beforeClarification = state.version;
    await turn('把它换一下就一样了', { understanding: { status: 'needs_clarification', reason: 'answer_ambiguous', quote: '它', question: '你说的“它”指什么？' }, learning: null }, '你说的“它”指什么？');
    assert.equal((await route()).version, beforeClarification, '澄清不得偷偷判错、通过或污染帮助记录');
    await turn('换一题', { replyIntent: 'new_exercise', learning: { action: 'update', routeId: state.id, expectedVersion: state.version,
      check: { action: 'replace', nodeId, studentQuote: '换一题', ...task('判断m(x)=x²+x的奇偶性，并说明理由。') } } }, '好，试试这道。');
    state = await route();
    const b = state.nodes[0]!.check!.id;
    assert.notEqual(a, b);
    assert.equal(state.nodes[0]!.pausedChecks?.[0]?.id, a);
    await turn('正负数都能取，代进去是x平方减x，两种都不相同，所以非奇非偶', { replyIntent: 'assessment', learning: { action: 'update', routeId: state.id, expectedVersion: state.version,
      check: { action: 'evaluate', checkId: b, evaluation: 'pass', criteriaResults: [evidence('domain', '正负数都能取'), evidence('parity', '代进去是x平方减x，两种都不相同，所以非奇非偶')] } } }, '判断和理由都对。');
    state = await route();
    assert.equal(state.nodes[0]!.check!.evaluation, 'pass');
    assert.equal(state.nodes[0]!.status, 'learning', '旧题未完，不宣布全部完成');
    const bAnswer = await db.message.findUniqueOrThrow({ where: { id: partial.started.run.userMessageId! } });
    assert.equal((bAnswer.content as any).learningCheckId, a, '原先部分作答不能随换题改归属');
    await turn('继续刚才那道', { learning: { action: 'update', routeId: state.id, expectedVersion: state.version,
      check: { action: 'resume', checkId: a, studentQuote: '继续刚才那道' } } }, '接着你刚才的步骤往下想。');
    state = await route();
    assert.equal(state.nodes[0]!.check!.id, a);
    const completed = await turn('代进去是负x立方减x，正好整体变号，所以是奇函数', { replyIntent: 'assessment', learning: { action: 'update', routeId: state.id, expectedVersion: state.version,
      check: { action: 'evaluate', checkId: a, evaluation: 'pass', criteriaResults: [
        evidence('domain', '定义域是所有实数，正负数成对'), // Provider may omit the redundant source ID.
        evidence('parity', '正好整体变号，所以是奇函数'),
      ] } } }, '代入和比较关系都正确。');
    state = await route();
    assert.equal(state.nodes[0]!.status, 'checked');
    const saved = await db.learningCheckEvaluation.findFirstOrThrow({ where: { runId: lastRunId } });
    assert.ok(saved.answerSnapshot.includes('定义域是所有实数'));
    assert.ok(saved.answerSnapshot.includes('整体变号'));
    assert.ok(!saved.answerSnapshot.includes('非奇非偶'), '不能混入另一题作答');
    assert.ok(completed.events.some(event => event.type === 'learning.completed'), '有效通过后才展示手记入口');
    assert.ok((completed.message.content as any).learningCompletion);
    const reopened = await conversationService.get(user.id, conversation.id);
    assert.equal(reopened.learningRoute?.nodes[0]?.status, 'checked', '重进恢复相同进度');
    const count = await db.learningCheckEvaluation.count({ where: { checkId: a } });
    const replayEvents: any[] = [];
    await runService.replay(lastRunId, event => { replayEvents.push(event); });
    assert.equal(await db.learningCheckEvaluation.count({ where: { checkId: a } }), count, '重连不重复判分');
    assert.equal(await db.generationJob.count({ where: { conversationId: conversation.id } }), 0, '未选择手记不自动排队');
    const { requestSummaryCard } = await import('../../src/services/summary-card');
    const completion = (completed.message.content as any).learningCompletion;
    const requested = await requestSummaryCard(user.id, conversation.id, completion.id);
    await requestSummaryCard(user.id, conversation.id, completion.id);
    assert.equal(await db.generationJob.count({ where: { conversationId: conversation.id, type: 'summary_card' } }), 1,
      '主动选择才生成手记，重复点击只创建一个任务');
    assert.ok(requested);
    });

    await t.test('AC-22/27 手记后台生成时学习下一知识点，保留原节点与手记来源', async () => {
      const before = await route(), firstNode = before.nodes[0]!;
      const oldNode = await db.learningRouteNode.findUniqueOrThrow({ where: { id: firstNode.id } });
      const pendingJob = await db.generationJob.findFirstOrThrow({ where: { conversationId: conversation.id, type: 'summary_card' } });
      const sourceBefore = JSON.stringify(pendingJob.payload);
      const nextCriteria = [{ id: 'meaning', description: '解释新知识的含义', requiresIndependent: true }];
      const next = await turn('刚才说的新题还没有看到，题目是什么？', { plan: plan('start'), learning: {
        action: 'create', goal: '理解新的知识', goalQuote: '新题还没有看到，题目是什么',
        nodes: [{ key: 'next_topic', objective: '解释新的知识', prerequisites: [oldNode.key], criteria: nextCriteria }],
        initialCheck: { nodeKey: 'next_topic', prompt: '请解释新知识与之前内容的关系。', taskKind: 'explanation', criteria: nextCriteria },
      } }, '继续看看这个问题。', { jobs: 1 });
      const after = await route();
      assert.equal(after.id, before.id);
      assert.equal(after.nodes[0]!.id, firstNode.id);
      assert.equal(after.nodes[0]!.status, 'checked');
      assert.equal(after.nodes.length, 2);
      assert.equal(after.currentNodeId, after.nodes[1]!.id);
      assert.ok(textOf(next.message.content).includes('请解释新知识'));
      assert.equal(JSON.stringify((await db.generationJob.findUniqueOrThrow({ where: { id: pendingJob.id } })).payload), sourceBefore,
        '继续学习不修改正在生成的知识手记来源');
      assert.ok(!(next.run.counters as any).pendingLearning);
    });

    await t.test('AC-06/25/27 错答、提示后纠正、可选字段异常、暂停恢复', async () => {
    // A second independent requirement path: receiving help is not a database
    // error; wrong -> clarification -> helped correction can keep learning.
    conversation = await conversationService.create(user.id, { initialText: '练一下奇偶性', subjectType: 'question' });
    await turn('练一下奇偶性', { plan: plan('start'), learning: { action: 'create', goal: '用定义判断奇偶性', goalQuote: '练一下奇偶性',
      nodes: [{ key: 'parity', objective: '用定义判断奇偶性', criteria }], initialCheck: { nodeKey: 'parity', ...task('判断p(x)=x³+2x的奇偶性。') } } }, '试试这道。');
    let state = await route();
    const helpedCheck = state.nodes[0]!.check!.id;
    const failedAnswer = await turn('正负数都可以取，但我觉得是偶函数，因为次数很大', { assistance: 'hint', replyIntent: 'assessment',
      learning: { action: 'update', routeId: state.id, expectedVersion: state.version, check: { action: 'evaluate', checkId: helpedCheck,
        evaluation: 'needs_review', criteriaResults: [evidence('domain', '正负数都可以取'), evidence('parity', '是偶函数，因为次数很大', false)] } } },
      '次数大小不能决定奇偶性，试着代入相反数比较。');
    assert.equal((await route()).nodes[0]!.status, 'needs_review');
    assert.equal(failedAnswer.events.some(e => e.type === 'learning.completed'), false);
    state = await route();
    const corrected = await turn('负x代进去整体变号，所以是奇函数', { replyIntent: 'assessment',
      // Invalid optional display metadata must not erase a valid evaluation.
      plan: { ...plan(), goals: [{ type: 'lesson' }] },
      learning: { action: 'update', routeId: state.id, expectedVersion: state.version, check: { action: 'evaluate', checkId: helpedCheck,
        evaluation: 'pass', criteriaResults: [evidence('domain', '正负数都可以取'), evidence('parity', '整体变号，所以是奇函数')] } } },
      '这次比较关系对了。');
    const correctedRecord = await db.learningCheckEvaluation.findFirstOrThrow({ where: { runId: corrected.run.id } });
    assert.equal(correctedRecord.evaluation, 'insufficient_evidence', '有提示的正确回答应保存，不能误判独立通过');
    assert.equal(corrected.events.some(e => e.type === 'learning.completed'), false);
    state = await route();
    const beforePause = state.version;
    await turn('先停一下', { learning: { action: 'update', routeId: state.id, expectedVersion: beforePause,
      status: 'paused', studentQuote: '先停一下' } }, '好，下次接着学。');
    assert.equal((await route()).status, 'paused');
    state = await route();
    await turn('接着学', { learning: { action: 'update', routeId: state.id, expectedVersion: state.version,
      status: 'active', studentQuote: '接着学' } }, '从刚才的比较继续。');
    assert.equal((await route()).status, 'active');
    });

    await t.test('AC-08 自然请求用图解释当前卡点，无需操作口令或先完成后续题目', async () => {
      conversation = await conversationService.create(user.id, { initialText: 'a+b=4，为什么相等时乘积最大', subjectType: 'question' });
      const text = '等号是a=b=2吧。但我还是不直观，为什么两个数相等时乘积最大？能用图给我讲一下吗？第二问先不急。';
      const requested = await turn(text, { learning: null, assistance: 'explanation', plan: { ...plan('none'),
        diagramSupport: { status: 'supported', kinds: ['quadratic'], reason: '以乘积关于其中一个变量的二次函数呈现最大值' },
        goals: [{ type: 'lesson', source: 'student_request', requestKind: 'explicit', studentQuote: '能用图给我讲一下吗？', target: '定和时乘积为何在两数相等时最大' }] } },
      '用图看乘积怎样变化，我们先停在这个问题。', { jobs: 1 });
      assert.ok(requested.events.some(e => e.type === 'job.created'));
      assert.equal(requested.run.status, 'waiting_user', '后台图文不阻塞学生继续问');
      assert.equal(await db.learningRoute.count({ where: { subjectRevision: { conversationId: conversation.id } } }), 0,
        '局部图解不强制创建课程或先回答另一问');
      const job = await db.generationJob.findFirstOrThrow({ where: { conversationId: conversation.id } });
      assert.equal(job.type, 'lesson');
      assert.ok(JSON.stringify(job.payload).includes('定和时乘积为何在两数相等时最大'));
      assert.deepEqual((job.payload as any).studentRequest, { messageId: requested.run.userMessageId, text },
        '生成范围保留学生完整原话，不依赖模型摘要是否漏掉暂不讨论的要求');
    });

    await t.test('AC-10 自然题组请求先保存规划再排队，提前工具调用不产生任务且可纠正', async () => {
      for (const earlyCall of [false, true]) {
        conversation = await conversationService.create(user.id, { initialText: '用基本不等式求最值', subjectType: 'question' });
        const student = '我想再做两道练习，一道基础的，一道有点变化的。';
        const started = await runService.startRun(user.id, conversation.id, { requestId: randomUUID(), text: student });
        let calls = 0;
        const model = new MockLanguageModelV2({ doStream: async options => {
          calls++;
          assert.ok(!options.tools?.some(tool => ['createPractice', 'createLesson', 'createSummaryCard'].includes(tool.name)),
            '规划前不向模型开放生成工具');
          assert.equal(await db.generationJob.count({ where: { runId: started.run.id } }), 0, '规划保存前没有生成副作用');
          const premature = earlyCall && calls === 1;
          const toolName = premature ? 'createPractice' : 'respond';
          const input = JSON.stringify(premature ? { count: 2, difficulty: 'variant' } : {
            understanding: { status: 'clear' }, disposition: 'wait_user', replyIntent: 'guidance', assistance: 'none',
            content: [{ type: 'paragraph', text: '练习正在准备，你可以做好后再一起看。' }],
            plan: { ...plan('none'), goals: [{ type: 'practice', count: 2, difficulty: 'variant', studentQuote: student }] },
          });
          return { stream: convertArrayToReadableStream([
            { type: 'stream-start' as const, warnings: [] },
            { type: 'tool-input-start' as const, id: `call-${calls}`, toolName },
            { type: 'tool-input-delta' as const, id: `call-${calls}`, delta: input },
            { type: 'tool-input-end' as const, id: `call-${calls}` },
            { type: 'tool-call' as const, toolCallId: `call-${calls}`, toolName, input },
            { type: 'finish' as const, finishReason: 'tool-calls' as const, usage: { inputTokens: 20, outputTokens: 20, totalTokens: 40 } },
          ]) };
        } });
        const events: any[] = [];
        await drive(started.run.id, event => { events.push(event); }, undefined, { model });
        const run = await db.agentRun.findUniqueOrThrow({ where: { id: started.run.id } });
        assert.equal(run.status, 'waiting_user', JSON.stringify(run.error));
        assert.equal(calls, earlyCall ? 2 : 1);
        assert.equal((run.taskFrame as any).planned, true);
        assert.equal((run.taskFrame as any).goals[0].type, 'practice');
        const jobs = await db.generationJob.findMany({ where: { runId: run.id } });
        assert.equal(jobs.length, 1, '纠正后恰好创建一个题组');
        assert.equal(jobs[0]!.type, 'exercise_set');
        assert.equal((jobs[0]!.payload as any).count, 2);
        assert.equal((jobs[0]!.payload as any).difficulty, 'variant');
        assert.equal((jobs[0]!.payload as any).studentRequest.text, student, '完整难度分配原话到达任务');
        const executions = await db.toolExecution.findMany({ where: { runId: run.id }, orderBy: { createdAt: 'asc' } });
        assert.deepEqual(executions.map(item => item.tool), ['planTurn', 'createPractice'], '先规划落库，再生成');
        assert.equal(events.filter(event => event.type === 'job.created').length, 1);
        assert.ok(!events.some(event => event.type === 'run.failed'));
        await runService.replay(run.id, () => {});
        assert.equal(await db.generationJob.count({ where: { runId: run.id } }), 1, '重连不重复生成');
      }
    });

    await t.test('AC-08/09/17 图文建议拒绝不生成、同意后台生成、失败原卡重试与旧版本隔离', async () => {
      conversation = await conversationService.create(user.id, { initialText: '二次函数的对称轴怎么理解', subjectType: 'knowledge' });
      const offer = await turn('我不太懂', { learning: null, lessonOffer: { target: '二次函数对称轴', question: '要不要用图看看？' } }, '要不要用图看看？');
      const diagramSupport = { status: 'supported', kinds: ['quadratic'], reason: '用抛物线显示对称关系' };
      await turn('先不用', { learning: null, plan: { ...plan('none'), diagramSupport, goals: [] } }, '好，我们先用文字看。');
      assert.equal(await db.generationJob.count({ where: { conversationId: conversation.id } }), 0);
      const currentOffer = await turn('我还是不太懂', { learning: null, lessonOffer: { target: '二次函数对称轴', question: '要不要换成图看看？' } }, '要不要换成图看看？');
      const accepted = await turn('好，用图看看', { learning: null, plan: { ...plan('none'), diagramSupport,
        goals: [{ type: 'lesson', source: 'student_request', requestKind: 'accept_offer', studentQuote: '好，用图看看', offerMessageId: currentOffer.message.id }] } },
        '图文正在准备，你可以继续问。', { jobs: 1 });
      assert.ok(accepted.events.some(e => e.type === 'job.created'));
      assert.equal(accepted.run.status, 'waiting_user', '材料生成不占住前台对话');
      const job = await db.generationJob.findFirstOrThrow({ where: { conversationId: conversation.id } });
      const count = await db.agentRun.count({ where: { conversationId: conversation.id } });
      await conversationService.get(user.id, conversation.id);
      await conversationService.get(user.id, conversation.id);
      assert.equal(await db.agentRun.count({ where: { conversationId: conversation.id } }), count, '刷新不可重发模型');
      await turn('对称轴左右的点有什么关系', { learning: null }, '到对称轴距离相同的两个点，函数值相同。', { jobs: 1 });
      const { failJob, publishArtifact } = await import('../../src/jobs/shared');
      const { jobService } = await import('../../src/services/job.service');
      const { subjectService } = await import('../../src/services/subject.service');
      const lease = { jobId: job.id, workerId: 'test-worker' };
      await db.generationJob.update({ where: { id: job.id }, data: { status: 'running', leasedBy: lease.workerId, leasedUntil: new Date(Date.now() + 60000) } });
      await failJob(lease, 'MODEL_UNAVAILABLE', '这次图文暂未完成', true);
      const failedView = await conversationService.get(user.id, conversation.id);
      assert.ok(failedView.materialTasks?.some(task => task.jobId === job.id && task.status === 'failed'), '生成失败必须结束加载并可恢复');
      const retry = await jobService.retry(user.id, job.id);
      assert.equal((await jobService.retry(user.id, job.id)).id, retry.id, '重试去重');
      assert.equal(await db.agentRun.count({ where: { conversationId: conversation.id } }), count + 1, '材料重试不创建教学回复');
      const detail = await conversationService.get(user.id, conversation.id);
      await subjectService.update(user.id, conversation.id, { action: 'update', expectedRevision: detail.subject!.version, content: { text: '改看y=x²+1' } });
      await db.generationJob.update({ where: { id: retry.id }, data: { status: 'running', leasedBy: lease.workerId, leasedUntil: new Date(Date.now() + 60000) } });
      assert.equal(await publishArtifact({ ...lease, jobId: retry.id }, 'lesson', {}), null, '旧版本任务不得发布');
      assert.equal(await db.artifact.count({ where: { conversationId: conversation.id } }), 0);
      assert.ok(offer.message.id);
    });

    await t.test('AC-17/28 断流和主动停止保留已输出，重进及显式重试不重复学生消息', async () => {
      conversation = await conversationService.create(user.id, { initialText: '请给一点提示', subjectType: 'question' });
      async function interrupted(mode: 'disconnect' | 'cancel') {
        const started = await runService.startRun(user.id, conversation.id, { requestId: randomUUID(), text: '请给一点提示' });
        const model = new MockLanguageModelV2({ doStream: async () => ({ stream: convertArrayToReadableStream([
          { type: 'stream-start' as const, warnings: [] },
          { type: 'text-start' as const, id: 'text' },
          { type: 'text-delta' as const, id: 'text', delta: '先看定义域，' },
          { type: 'text-delta' as const, id: 'text', delta: '再代入相反数。' },
          { type: 'text-end' as const, id: 'text' },
          { type: 'finish' as const, finishReason: 'stop' as const, usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 } },
        ]) }) });
        const abort = new AbortController(), events: any[] = [];
        let cancelled: Promise<unknown> | undefined;
        await drive(started.run.id, event => {
          events.push(event);
          if (event.type === 'text.delta' && !abort.signal.aborted) {
            if (mode === 'cancel') cancelled = runService.cancel(user.id, started.run.id);
            abort.abort();
          }
        }, abort.signal, { model });
        await cancelled;
        const stored = await db.message.findFirstOrThrow({ where: { runId: started.run.id, role: 'assistant' } });
        assert.ok(textOf(stored.content).startsWith('先看定义域'));
        const replay: any[] = [];
        await runService.replay(started.run.id, event => { replay.push(event); });
        assert.ok(replay.some(e => e.type === 'text.delta' && e.delta.startsWith('先看定义域')));
        assert.ok(replay.some(e => ['run.cancelled', 'run.failed'].includes(e.type)));
        assert.ok(!events.some(e => e.type === 'learning.completed'));
        const before = await db.message.count({ where: { conversationId: conversation.id, role: 'user' } });
        const input = { requestId: randomUUID(), retryOfRunId: started.run.id };
        const retry = await runService.startRun(user.id, conversation.id, input);
        assert.equal(retry.run.userMessageId, started.run.userMessageId);
        assert.equal((await runService.startRun(user.id, conversation.id, input)).run.id, retry.run.id);
        assert.equal(await db.message.count({ where: { conversationId: conversation.id, role: 'user' } }), before);
        await runService.cancel(user.id, retry.run.id);
      }
      await interrupted('disconnect');
      await interrupted('cancel');
    });

    await t.test('AC-27/28 非法换题事务失败仍保留旧题、正文和后续继续能力', async () => {
      conversation = await conversationService.create(user.id, { initialText: '练习判断奇偶性', subjectType: 'question' });
      await turn('练习判断奇偶性', { plan: plan('start'), learning: { action: 'create', goal: '用定义判断奇偶性', goalQuote: '练习判断奇偶性',
        nodes: [{ key: 'parity', objective: '用定义判断奇偶性', criteria }], initialCheck: { nodeKey: 'parity', ...task('判断q(x)=x³+x的奇偶性。') } } }, '先试这道。');
      const state = await route(), old = state.nodes[0]!.check!.id;
      const rejected = await turn('换一题', { learning: { action: 'update', routeId: state.id, expectedVersion: state.version,
        check: { action: 'replace', previousCheckId: 'foreign-check', studentQuote: '换一题', nodeId: state.nodes[0]!.id, ...task('判断r(x)=x²的奇偶性。') } } },
        '我们换一道。', { deferred: true });
      assert.equal((await route()).nodes[0]!.check!.id, old);
      assert.equal(textOf(rejected.message.content).includes('判断r(x)'), false, '未保存题目不能提前公开');
      const { retryLearningRecord } = await import('../../src/services/learning-record');
      await assert.rejects(retryLearningRecord(user.id, rejected.run.id), /评价依据或学习状态/);
      assert.equal((await route()).nodes[0]!.check!.id, old, '重试不放宽来源');
      await turn('还是接着这道做吧', { learning: null }, '好，接着你的思路。');
      assert.equal((await route()).nodes[0]!.check!.id, old);
      await assert.rejects(retryLearningRecord(user.id, rejected.run.id), /已有后续作答/);
    });

    await t.test('AC-02/03/06 文字直接教学、照片识别结果先确认、普通追问不改题', async () => {
      const { subjectService } = await import('../../src/services/subject.service');
      conversation = await conversationService.create(user.id, { initialText: '已知f(x)=x-6/x，判断奇偶性', subjectType: 'question' });
      const typed = await conversationService.get(user.id, conversation.id);
      assert.ok(typed.subject!.confirmedAt, '文字不增加核对步骤');
      await turn('怎么开始', { learning: null, plan: plan('none') }, '先想想哪些数能代入。');
      const firstVersion = (await conversationService.get(user.id, conversation.id)).subject!.version;
      await turn('分母的负号怎么处理', { learning: null, plan: plan('none') }, '先分清分母的负号和分式前面的负号。');
      assert.equal((await conversationService.get(user.id, conversation.id)).subject!.version, firstVersion);
      // OCR text is the external fixture. Confirmation and following teaching
      // use production services; this does not claim OCR recognition accuracy.
      conversation = await conversationService.create(user.id, {});
      const recognized = await subjectService.create(user.id, conversation.id, { type: 'question',
        content: { text: 'f(x)=x²，判断奇偶性', inputSource: 'image', attachmentIds: ['ocr-fixture'] } });
      await subjectService.focus(user.id, conversation.id, { subjectId: recognized.subject.subjectId });
      await turn('这题怎么做', { learning: null, plan: plan('none') }, '先核对识别出的题目是否和图片一致。');
      assert.equal((await conversationService.get(user.id, conversation.id)).subject!.confirmedAt, null);
      await subjectService.update(user.id, conversation.id, { action: 'confirm', subjectId: recognized.subject.subjectId, expectedRevision: recognized.subject.version });
      await turn('内容已核对，请继续解答我原来的问题', { learning: null, plan: plan('none') }, '先看定义域是否关于原点对称。');
      assert.ok((await conversationService.get(user.id, conversation.id)).subject!.confirmedAt);
    });

    await t.test('AC-25/26/27/32 自述懂了不通过、跳过可继续、主动解析不伪造掌握', async () => {
      conversation = await conversationService.create(user.id, { initialText: '练一下奇偶性', subjectType: 'question' });
      await turn('练一下奇偶性', { plan: plan('start'), learning: { action: 'create', goal: '用定义判断奇偶性', goalQuote: '练一下奇偶性',
        nodes: [{ key: 'parity', objective: '用定义判断奇偶性', criteria }], initialCheck: { nodeKey: 'parity', ...task('判断s(x)=x³+x的奇偶性。') } } }, '可以试试，也可以先跳过。');
      let state = await route();
      const selfReport = await turn('我懂了', { learning: null }, '要不要试着说明理由？也可以先跳过。');
      assert.equal(selfReport.events.some(e => e.type === 'learning.completed'), false);
      assert.equal((await route()).nodes[0]!.status, 'learning');
      state = await route();
      await turn('先跳过吧', { learning: { action: 'update', routeId: state.id, expectedVersion: state.version,
        node: { id: state.nodes[0]!.id, action: 'skip' }, studentQuote: '先跳过吧' } }, '好，想回来时再继续。');
      state = await route();
      assert.equal(state.nodes[0]!.status, 'skipped');
      assert.equal(state.currentNodeId, null);
      const solution = await turn('请给我完整解析', { learning: null, replyIntent: 'solution', assistance: 'solution',
        plan: { ...plan('none'), solutionRequest: { quote: '请给我完整解析' } } }, '定义域对称，代入相反数后整体变号，因此是奇函数。');
      assert.equal((solution.run.taskFrame as any).solutionRequested, true);
      assert.equal(solution.events.some(e => e.type === 'learning.completed'), false);
      assert.equal((await route()).nodes[0]!.status, 'skipped');
    });

    await t.test('AC-27/28 完成后说再来一道，不要求模型或学生补节点回访操作', async () => {
      conversation = await conversationService.create(user.id, { initialText: '练一下奇偶性', subjectType: 'question' });
      await turn('练一下奇偶性', { plan: plan('start'), learning: { action: 'create', goal: '用定义判断奇偶性', goalQuote: '练一下奇偶性',
        nodes: [{ key: 'parity', objective: '用定义判断奇偶性', criteria }], initialCheck: { nodeKey: 'parity', ...task('判断t(x)=x³的奇偶性。') } } }, '试试这道。');
      let state = await route();
      const nodeId = state.nodes[0]!.id, previousCheckId = state.nodes[0]!.check!.id;
      await turn('定义域是所有实数，代入相反数整体变号，所以是奇函数', { replyIntent: 'assessment', learning: { action: 'update', routeId: state.id, expectedVersion: state.version,
        check: { action: 'evaluate', checkId: previousCheckId, evaluation: 'pass', criteriaResults: [evidence('domain', '定义域是所有实数'), evidence('parity', '整体变号，所以是奇函数')] } } }, '判断正确。');
      state = await route();
      assert.equal(state.currentNodeId, null);
      const next = await turn('再来一道', { replyIntent: 'new_exercise', learning: { action: 'update', routeId: state.id, expectedVersion: state.version,
        check: { action: 'issue', nodeId, ...task('判断u(x)=x/(x²+1)的奇偶性。') } } }, '试试不同形式的函数。');
      state = await route();
      assert.equal(state.currentNodeId, nodeId);
      assert.notEqual(state.nodes[0]!.check!.id, previousCheckId);
      assert.ok(textOf(next.message.content).includes('判断u(x)='), '本轮直接交付已保存题目，不要求再问');
      assert.equal(await db.learningCheckEvaluation.count({ where: { checkId: previousCheckId, evaluation: 'pass' } }), 1, '旧通过证据保留');
      assert.notEqual(state.nodes[0]!.status, 'checked', '旧题通过不代表新题通过');
    });

    await t.test('AC-22 多轮收获仍归属同一知识点；不点击不生成，新总结在最新回复邀请', async () => {
      conversation = await conversationService.create(user.id, { initialText: '练一下奇偶性', subjectType: 'question' });
      await turn('练一下奇偶性', { plan: plan('start'), learning: { action: 'create', goal: '用定义判断奇偶性', goalQuote: '练一下奇偶性',
        nodes: [{ key: 'parity', objective: '用定义判断奇偶性', criteria }], initialCheck: { nodeKey: 'parity', ...task('判断a(x)=x³的奇偶性。') } } }, '试试这道。');
      let state = await route();
      const nodeId = state.nodes[0]!.id, firstCheck = state.nodes[0]!.check!.id;
      const first = await turn('定义域是所有实数，整体变号，所以是奇函数', { replyIntent: 'assessment', learning: { action: 'update', routeId: state.id, expectedVersion: state.version,
        check: { action: 'evaluate', checkId: firstCheck, evaluation: 'pass', criteriaResults: [evidence('domain', '定义域是所有实数'), evidence('parity', '整体变号，所以是奇函数')] } } }, '你已经能用定义说明奇函数。');
      const firstOffer = (first.message.content as any).learningCompletion;
      assert.ok(firstOffer && !firstOffer.recap, '首次完成保留庆祝及可选入口');
      const followup = await turn('我想再看看偶函数的区别', { learning: null, assistance: 'none' }, '偶函数代入相反数后保持原值。');
      await turn('顺便问下今天的天气', { learning: null, assistance: 'none' }, '我无法查看实时天气。');
      assert.equal((await db.generationJob.count({ where: { conversationId: conversation.id } })), 0);
      state = await route();
      await turn('再来一道', { replyIntent: 'new_exercise', learning: { action: 'update', routeId: state.id, expectedVersion: state.version,
        check: { action: 'issue', nodeId, ...task('判断b(x)=x²的奇偶性。') } } }, '试试另一种关系。');
      state = await route();
      assert.deepEqual(state.nodes[0]!.check!.id === firstCheck, false);
      const second = await turn('定义域还是所有实数，平方不变所以值不变，是偶函数', { replyIntent: 'assessment',
        summaryOffer: { studentQuote: '是偶函数', sourceMessageIds: [followup.started.run.userMessageId, followup.message.id] },
        learning: { action: 'update', routeId: state.id, expectedVersion: state.version,
        check: { action: 'evaluate', checkId: state.nodes[0]!.check!.id, evaluation: 'pass', criteriaResults: [evidence('domain', '定义域还是所有实数'), evidence('parity', '平方不变所以值不变，是偶函数')] } } },
        '这几轮你已能先看对称定义域，再区分整体变号和保持原值。');
      const recap = (second.message.content as any).learningCompletion;
      assert.ok(recap?.recap, '再次完成后在本轮提供多轮总结邀请，不复用旧恭喜卡');
      assert.equal(recap.nodeId, firstOffer.nodeId, '知识点与考察条件不随对话轮数改变');
      assert.notEqual(recap.id, firstOffer.id);
      assert.equal(recap.runId, second.run.id);
      assert.deepEqual((await db.learningRouteNode.findUniqueOrThrow({ where: { id: nodeId } })).passCriteria, criteria, '知识点考察标准保持原样');
      assert.equal((await db.generationJob.count({ where: { conversationId: conversation.id } })), 0);
      const thanks = await turn('谢谢，明天再练', { learning: null, assistance: 'none' }, '好，下次继续。');
      assert.equal((thanks.message.content as any).learningCompletion, undefined, '无新增收获不再邀请');
      const { requestSummaryCard } = await import('../../src/services/summary-card');
      const requested = await requestSummaryCard(user.id, conversation.id, recap.id);
      const job = await db.generationJob.findUniqueOrThrow({ where: { id: requested.jobId } });
      assert.equal(job.runId, second.run.id, '手记卡归属最新邀请');
      const payload = job.payload as any;
      assert.equal(payload.evidence.nodeId, nodeId);
      assert.deepEqual(payload.evidence.knowledgeScope, { objective: (await db.learningRouteNode.findUniqueOrThrow({ where: { id: nodeId } })).objective, criteria },
        '手记来源明确独立的知识范围，验证题只是证据');
      assert.equal(payload.evidence.learningHistory.length, 2, '来源覆盖同知识点前后学习，不只取最后一题');
      assert.ok(JSON.stringify(payload.source).includes('我想再看看偶函数的区别'));
      assert.ok(!JSON.stringify(payload.source).includes('天气'), '同一会话无关聊天不进入知识点手记');
      assert.ok(!JSON.stringify(payload.source).includes('明天再练'), '邀请快照不悄悄混入后续对话');
      const { materialTaskAnchors } = await import('@luma/shared');
      const detail = await conversationService.get(user.id, conversation.id);
      assert.deepEqual(Object.keys(materialTaskAnchors([{ id: first.message.id, role: 'assistant', runId: first.run.id },
        { id: second.message.id, role: 'assistant', runId: second.run.id }], detail.materialTasks!)), [second.message.id]);
      assert.equal((await requestSummaryCard(user.id, conversation.id, recap.id)).jobId, job.id);
      assert.equal((await db.generationJob.count({ where: { conversationId: conversation.id } })), 1, '同一邀请反复点击不重复生成');
      assert.equal((await db.message.findUniqueOrThrow({ where: { id: first.message.id } }).then(m => (m.content as any).learningCompletion.id)), firstOffer.id, '历史庆祝记录保留');
      await db.generationJob.update({ where: { id: job.id }, data: { status: 'failed', error: { code: 'INTERNAL', retryable: false } } });
      const { jobService } = await import('../../src/services/job.service');
      assert.equal((await jobService.get(user.id, job.id)).error?.retryable, true, '修复后合法手记快照允许学生从原卡显式恢复');
      const recovered = await jobService.retry(user.id, job.id);
      assert.equal(recovered.status, 'queued');
      assert.equal((await jobService.retry(user.id, job.id)).id, recovered.id);
      const retry = await db.generationJob.findUniqueOrThrow({ where: { id: recovered.id } });
      assert.equal(retry.runId, second.run.id);
      assert.deepEqual(retry.payload, job.payload, '恢复沿用本次知识点快照，不重跑学习评价');
    });

    await t.test('练习提交由主对话判断，部分正确继续引导；具体题收藏去重且不串题', async () => {
      conversation = await conversationService.create(user.id, { initialText: '练习基本不等式', subjectType: 'question' });
      const detail = await conversationService.get(user.id, conversation.id);
      const artifact = await db.artifact.create({ data: { conversationId: conversation.id, subjectRevisionId: detail.subject!.id,
        type: 'exercise_set', version: 1, publishStatus: 'published', content: {}, exercises: { create: [
          { order: 1, stem: 'x+y=6，x、y为正数，求xy最大值。', topic: '基本不等式', difficulty: 'basic', purpose: '不漏平方', answer: '9', analysis: '平方后求上界' },
          { order: 2, stem: 'x+2y=2，求2/x+1/y最小值。', topic: '基本不等式', difficulty: 'variant', purpose: '常数代换', answer: '4', analysis: '乘1法' },
        ] } }, include: { exercises: { orderBy: { order: 'asc' } } } });
      const { practiceService } = await import('../../src/services/practice.service');
      const { collectionService } = await import('../../src/services/collection.service');
      const { savePracticeFeedback } = await import('../../src/services/practice-feedback');
      const { questionCollectionOffer } = await import('../../src/services/question-offer');
      const { requestedCollection } = await import('../../src/services/question-offer');
      const attempt = await practiceService.start(user.id, { artifactId: artifact.id });
      const [q1, q2] = artifact.exercises;
      assert.equal(attempt.flowVersion, 2);
      assert.equal((await practiceService.start(user.id, { artifactId: artifact.id })).id, attempt.id);
      await assert.rejects(practiceService.reviewQuestion(user.id, attempt.id, q1!.id), /先写下/);
      await practiceService.saveAnswer(user.id, attempt.id, q1!.id, { textDraft: '根号xy不超过3，所以xy不超过3', draftVersion: 1 });
      const submit = await practiceService.reviewQuestion(user.id, attempt.id, q1!.id);
      assert.equal((await practiceService.reviewQuestion(user.id, attempt.id, q1!.id)).requestId, submit.requestId);
      const focus = { artifactId: artifact.id, artifactVersion: 1, attemptId: attempt.id, exerciseId: q1!.id };
      const run = await runService.startRun(user.id, conversation.id, { requestId: submit.requestId, text: '这是我的作答，请帮我看看思路。', ...focus, practiceSubmission: true });
      const input = JSON.stringify({ understanding: { status: 'clear' }, disposition: 'wait_user', replyIntent: 'assessment', assistance: 'hint', learning: null,
        content: [{ type: 'paragraph', text: '根号的上界正确，平方后xy的上界是多少？' }], plan: plan('none'),
        practiceFeedback: { verdict: 'partial', feedback: '根号上界正确，还需平方。', evidence: '根号xy不超过3' } });
      const model = new MockLanguageModelV2({ doStream: async () => ({ stream: convertArrayToReadableStream([
        { type: 'stream-start' as const, warnings: [] }, { type: 'tool-input-start' as const, id: 'answer', toolName: 'respond' },
        { type: 'tool-input-delta' as const, id: 'answer', delta: input }, { type: 'tool-input-end' as const, id: 'answer' },
        { type: 'tool-call' as const, toolCallId: 'answer', toolName: 'respond', input },
        { type: 'finish' as const, finishReason: 'tool-calls' as const, usage: { inputTokens: 20, outputTokens: 20, totalTokens: 40 } },
      ]) }) });
      await drive(run.run.id, () => {}, undefined, { model });
      assert.equal(model.doStreamCalls.length, 1, '不增加判题模型或复核请求');
      let view = await practiceService.get(user.id, attempt.id);
      assert.equal((view.exercises[0]!.myAnswer?.assessment as any).verdict, 'partial');
      assert.equal(view.stage, 'doing'); assert.equal(view.answersHidden, true);
      assert.equal(view.exercises[0]!.answer, undefined, '提交不自动揭示解析');
      const correction = await db.message.create({ data: { conversationId: conversation.id, subjectId: detail.conversation.activeSubjectId!,
        subjectRevisionId: detail.subject!.id, role: 'user', status: 'complete', content: { blocks: [{ type: 'text', text: '两边平方是xy<=9，x=y=3时取等' }] } } });
      const guided = await db.$transaction(tx => savePracticeFeedback(tx, { userId: user.id, runId: run.run.id, userMessageId: correction.id,
        policy: { subjectId: detail.conversation.activeSubjectId, focus } as any, draftVersion: 1, assistance: 'none',
        feedback: { verdict: 'correct', feedback: '平方及取等条件正确', evidence: 'xy<=9' } }));
      assert.equal(guided?.assistance, 'guided', '最后一轮不再提示，仍保留之前的引导帮助');
      assert.equal(guided?.answerText, '两边平方是xy<=9，x=y=3时取等', '保留对话中补全的答案，不覆盖原始错误草稿');
      assert.equal((await practiceService.get(user.id, attempt.id)).exercises[0]!.myAnswer?.textDraft, '根号xy不超过3，所以xy不超过3');
      await db.practiceAnswer.update({ where: { attemptId_exerciseId: { attemptId: attempt.id, exerciseId: q1!.id } },
        data: { hintsUsed: 1, assessment: { status: 'reviewed', draftVersion: 1, runId: run.run.id, verdict: 'partial', feedback: '还需平方', evidence: '根号xy不超过3' } } });
      assert.equal(((await practiceService.get(user.id, attempt.id)).exercises[0]!.myAnswer?.assessment as any).assistance, 'guided', '旧反馈读时恢复累计帮助');
      await practiceService.saveAnswer(user.id, attempt.id, q1!.id, { textDraft: 'xy<=9，x=y=3时取等', draftVersion: 2 });
      view = await practiceService.get(user.id, attempt.id);
      assert.equal(view.exercises[0]!.myAnswer?.assessment, null, '修改草稿使旧反馈失效');
      const policy: any = { subjectId: detail.conversation.activeSubjectId, subjectRevisionId: detail.subject!.id, focus };
      await db.$transaction(async tx => {
        assert.equal(await savePracticeFeedback(tx, { userId: user.id, runId: run.run.id, userMessageId: null, policy, draftVersion: 1,
          feedback: { verdict: 'correct', feedback: '正确', evidence: 'xy<=9' } }), null, '旧轮反馈不能覆盖新草稿');
        assert.equal(await savePracticeFeedback(tx, { userId: user.id, runId: run.run.id, userMessageId: null, policy, draftVersion: 2,
          feedback: { verdict: 'correct', feedback: '正确', evidence: '其他题的答案' } }), null, '无来源评价不保存');
        await savePracticeFeedback(tx, { userId: user.id, runId: run.run.id, userMessageId: null, policy, draftVersion: 2,
          feedback: { verdict: 'correct', feedback: '上界和取等条件正确', evidence: 'xy<=9' } });
      });
      assert.equal((await practiceService.get(user.id, attempt.id)).stage, 'doing', '第一题正确不能宣布整组完成');
      await practiceService.saveAnswer(user.id, attempt.id, q2!.id, { textDraft: '乘条件的一半，最小值4，x=1、y=1/2时取得', draftVersion: 1 });
      await db.$transaction(tx => savePracticeFeedback(tx, { userId: user.id, runId: run.run.id, userMessageId: null,
        policy: { ...policy, focus: { ...focus, exerciseId: q2!.id } }, draftVersion: 1,
        feedback: { verdict: 'correct', feedback: '方法和取等条件成立', evidence: '最小值4' } }));
      view = await practiceService.get(user.id, attempt.id);
      assert.equal(view.stage, 'summary'); assert.equal(view.answersHidden, true);
      assert.ok(view.exercises.every(ex => ex.myAnswer?.selfEval === null), '无学生自评也能完成');
      const key1 = `exercise:${q1!.id}`, key2 = `exercise:${q2!.id}`;
      const explicitRequest = await db.message.create({ data: { conversationId: conversation.id, subjectId: detail.conversation.activeSubjectId!,
        role: 'user', content: { blocks: [{ type: 'text', text: '帮我收藏第2题' }] } } });
      const confirmation = await db.$transaction(tx => requestedCollection(tx, { userId: user.id, conversationId: conversation.id,
        userMessageId: explicitRequest.id, request: { key: key2, studentQuote: '收藏第2题' } }));
      assert.equal(confirmation?.question, q2!.stem, '确认卡展示真实目标题，而不是父题');
      assert.equal(confirmation?.label, '确认收藏');
      assert.equal(await db.collectionEntry.count({ where: { userId: user.id } }), 0, '说要收藏只展示确认入口，不自动保存');
      assert.equal(await db.$transaction(tx => requestedCollection(tx, { userId: user.id, conversationId: conversation.id,
        userMessageId: explicitRequest.id, request: { key: key1, studentQuote: '并不存在的请求' } })), null);
      assert.equal(await db.$transaction(tx => requestedCollection(tx, { userId: 'foreign', conversationId: conversation.id,
        userMessageId: explicitRequest.id, request: { key: key2, studentQuote: '收藏第2题' } })), null, '不能展示外人题目');
      const offer = await db.$transaction(tx => questionCollectionOffer(tx, { userId: user.id, conversationId: conversation.id, policy, reason: '留住根号与平方的区别' }));
      assert.equal(offer!.key, key1);
      assert.equal(await db.collectionEntry.count({ where: { userId: user.id } }), 0, '邀请不自动收藏');
      await db.message.create({ data: { conversationId: conversation.id, subjectId: detail.conversation.activeSubjectId!,
        role: 'assistant', content: { collectionOffer: offer } } });
      assert.equal(await db.$transaction(tx => questionCollectionOffer(tx, { userId: user.id, conversationId: conversation.id,
        policy, reason: '重复邀请' })), null, '不点击收藏也不能重复邀请');
      await collectionService.upsert(user.id, key1, { note: '记得平方' });
      await collectionService.upsert(user.id, key1, {});
      await collectionService.upsert(user.id, key2, {});
      const list = await collectionService.list(user.id, { limit: 50 });
      assert.equal(list.items.filter(item => item.subjectId === detail.conversation.activeSubjectId).length, 2);
      assert.equal((await collectionService.get(user.id, key1))!.text, q1!.stem);
      assert.equal((await collectionService.get(user.id, key2))!.text, q2!.stem);
      await assert.rejects(collectionService.get('another-user', key1), /不存在/);
      await collectionService.remove(user.id, key1);
      await collectionService.upsert(user.id, key1, {});
      assert.equal((await collectionService.get(user.id, key1))!.note, '记得平方');
      assert.equal(await db.$transaction(tx => questionCollectionOffer(tx, { userId: user.id, conversationId: conversation.id, policy, reason: '再收藏' })), null);
      const redo = await practiceService.redo(user.id, attempt.id, { mode: 'all', requestId: randomUUID() });
      assert.equal(redo.exercises.length, 2); assert.ok(redo.exercises.every(ex => ex.myAnswer === null));
      assert.equal((await practiceService.get(user.id, attempt.id)).exercises[0]!.myAnswer?.textDraft, 'xy<=9，x=y=3时取等');
      await practiceService.complete(user.id, redo.id);
      const unfinished = await practiceService.redo(user.id, redo.id, { mode: 'needs_practice', requestId: randomUUID() });
      assert.equal(unfinished.exercises.length, 2, '未作答题也必须纳入待巩固重做');
      await db.practiceAttempt.update({ where: { id: unfinished.id }, data: { stage: 'review', flowVersion: 1 } });
      const upgraded = await practiceService.start(user.id, { artifactId: artifact.id });
      assert.equal(upgraded.id, unfinished.id, '旧待自评轮次原地恢复，不丢旧记录或另开一轮');
      assert.equal(upgraded.flowVersion, 2); assert.equal(upgraded.stage, 'doing');
    });

    await t.test('返回学习只收尾一次，按真实帮助邀请收藏，既不判独立掌握也不自动出题', async () => {
      conversation = await conversationService.create(user.id, { initialText: '练习不等式', subjectType: 'question' });
      const detail = await conversationService.get(user.id, conversation.id);
      const { practiceService } = await import('../../src/services/practice.service');
      const { practiceWrapUpSnapshot, wrapUpRequestId, practiceWrapUpEntry, wrapUpCollectionOffers } = await import('../../src/services/practice-wrap-up');
      const { savePracticeFeedback } = await import('../../src/services/practice-feedback');
      const artifact = await db.artifact.create({ data: { conversationId: conversation.id, subjectRevisionId: detail.subject!.id,
        type: 'exercise_set', version: 1, publishStatus: 'published', content: {}, exercises: { create: [
          { order: 1, stem: '正数x+y=6，求xy最大值。', topic: '基本不等式', difficulty: 'basic', purpose: '乘积上界', answer: '9', analysis: '基本不等式' },
          { order: 2, stem: '正数x+2y=2，求2/x+1/y最小值。', topic: '常数代换', difficulty: 'variant', purpose: '乘1', answer: '4', analysis: '乘条件的一半' },
        ] } }, include: { exercises: { orderBy: { order: 'asc' } } } });
      const attempt = await practiceService.start(user.id, { artifactId: artifact.id });
      const base = { subjectId: detail.conversation.activeSubjectId!, artifactId: artifact.id, attemptId: attempt.id, practiceWrapUp: true };
      await assert.rejects(runService.startRun(user.id, conversation.id, { ...base, requestId: randomUUID() }), /先完成或结束/);
      for (const [i, ex] of artifact.exercises.entries()) {
        await practiceService.saveAnswer(user.id, attempt.id, ex.id, { textDraft: i ? '乘条件的一半，最小值4' : 'xy<=9，x=y=3取等', draftVersion: 1 });
        await db.$transaction(tx => savePracticeFeedback(tx, { userId: user.id, runId: 'fixture', userMessageId: null,
          policy: { focus: { attemptId: attempt.id, exerciseId: ex.id } } as any, draftVersion: 1,
          assistance: i ? 'hint' : 'none', feedback: { verdict: 'correct', feedback: '思路正确', evidence: i ? '最小值4' : 'xy<=9' } }));
      }
      const snapshot = await db.$transaction(tx => practiceWrapUpSnapshot(tx, user.id, conversation.id, detail.subject!.id, attempt.id));
      assert.equal(snapshot.allCorrect, true);
      assert.equal(snapshot.questions[0]!.canOfferCollection, false, '独立完成不当作卡点邀请');
      assert.equal(snapshot.questions[1]!.canOfferCollection, true, '提示后理解的题可邀请收藏');
      assert.equal(snapshot.questions[1]!.assistance, 'guided');
      await assert.rejects(db.$transaction(tx => practiceWrapUpSnapshot(tx, 'other-user', conversation.id, detail.subject!.id, attempt.id)), /不存在/);
      const started = await runService.startRun(user.id, conversation.id, { ...base, requestId: randomUUID() });
      assert.equal(started.run.requestId, wrapUpRequestId(attempt.id));
      assert.equal((started.run.taskFrame as any).practiceWrapUp.allCorrect, true);
      assert.equal((await runService.startRun(user.id, conversation.id, { ...base, requestId: randomUUID() })).run.id, started.run.id);
      const body = '这两道都完成了。你已经理清乘1时先把条件化成1，第二题值得留着回看。';
      const response = JSON.stringify({ understanding: { status: 'clear' }, disposition: 'finish', replyIntent: 'guidance', assistance: 'none',
        content: [{ type: 'paragraph', text: body }], collectionOffers: [
          { exerciseId: artifact.exercises[0]!.id, reason: '无效的独立题邀请' },
          { exerciseId: artifact.exercises[1]!.id, reason: '留住把条件化成1的关键步骤' }, { exerciseId: 'foreign', reason: '别人的题' }],
        plan: { ...plan('start'), goals: [{ type: 'practice', source: 'student_request' }] }, learning: null });
      const model = new MockLanguageModelV2({ doStream: async () => ({ stream: convertArrayToReadableStream([
        { type: 'stream-start' as const, warnings: [] }, { type: 'tool-input-start' as const, id: 'wrap', toolName: 'respond' },
        { type: 'tool-input-delta' as const, id: 'wrap', delta: response }, { type: 'tool-input-end' as const, id: 'wrap' },
        { type: 'tool-call' as const, toolCallId: 'wrap', toolName: 'respond', input: response },
        { type: 'finish' as const, finishReason: 'tool-calls' as const, usage: { inputTokens: 20, outputTokens: 20, totalTokens: 40 } },
      ]) }) });
      await drive(started.run.id, () => {}, undefined, { model });
      const run = await db.agentRun.findUniqueOrThrow({ where: { id: started.run.id } });
      assert.equal(run.status, 'completed', JSON.stringify(run.error));
      assert.equal(model.doStreamCalls.length, 1);
      const sentWrapUp = JSON.stringify(model.doStreamCalls[0]!.prompt);
      assert.match(sentWrapUp, /finalAnswer/);
      const wrapFacts = JSON.stringify(model.doStreamCalls[0]!.prompt.filter(message => message.role !== 'system'));
      assert.doesNotMatch(wrapFacts, /initialAttempt|\\"draft\\"/);
      const message = await db.message.findFirstOrThrow({ where: { runId: run.id, role: 'assistant', status: 'complete' } });
      assert.ok(textOf(message.content).includes(body));
      assert.deepEqual((message.content as any).collectionOffers.map((o: any) => o.key), [`exercise:${artifact.exercises[1]!.id}`]);
      assert.equal(await db.collectionEntry.count({ where: { userId: user.id, subjectId: base.subjectId } }), 0, '邀请不是自动收藏');
      assert.equal(await db.generationJob.count({ where: { conversationId: conversation.id } }), 0, '收尾不会重新出题或生成手记');
      assert.equal(await db.learningRoute.count({ where: { subjectRevisionId: detail.subject!.id } }), 0, '不重开学习路线');
      assert.equal((await practiceWrapUpEntry(user.id, attempt.id)).messageId, message.id);
      assert.equal((await runService.startRun(user.id, conversation.id, { ...base, requestId: randomUUID() })).run.id, run.id, '重进不重复调用');
      assert.deepEqual(await db.$transaction(tx => wrapUpCollectionOffers(tx, user.id, conversation.id, snapshot)), [], '已经邀请不再催促');
      const allIndependent = { ...snapshot, questions: snapshot.questions.map(q => ({ ...q, assistance: 'none', canOfferCollection: false })) };
      assert.deepEqual(await db.$transaction(tx => wrapUpCollectionOffers(tx, user.id, conversation.id, allIndependent)), [], '独立完成不强推收藏');
      const partial = await practiceService.redo(user.id, attempt.id, { mode: 'all', requestId: randomUUID() });
      await practiceService.complete(user.id, partial.id);
      assert.equal((await db.$transaction(tx => practiceWrapUpSnapshot(tx, user.id, conversation.id, detail.subject!.id, partial.id))).allCorrect, false, '主动结束不冒充全部掌握');
      const failed = await runService.startRun(user.id, conversation.id, { ...base, attemptId: partial.id, requestId: randomUUID() });
      await db.agentRun.update({ where: { id: failed.run.id }, data: { status: 'failed', error: { code: 'NETWORK', message: '暂时断开', retryable: true } } });
      const beforeRetry = await db.message.count({ where: { conversationId: conversation.id, role: 'user' } });
      const retry = await runService.startRun(user.id, conversation.id, { requestId: randomUUID(), retryOfRunId: failed.run.id });
      assert.equal((retry.run.taskFrame as any).practiceWrapUp.attemptId, partial.id, '失败重试保留原轮快照');
      assert.equal(await db.message.count({ where: { conversationId: conversation.id, role: 'user' } }), beforeRetry, '重试不重复学生消息');
      assert.equal((await practiceWrapUpEntry(user.id, partial.id)).runId, retry.run.id);
      assert.equal((await runService.startRun(user.id, conversation.id, { ...base, attemptId: partial.id, requestId: randomUUID() })).run.id, retry.run.id, '重进定位最新恢复运行');
    });

    await t.test('普通学生文字请求手记直接排队，无路线/待练习不阻塞，也不伪造掌握', async () => {
      conversation = await conversationService.create(user.id, { initialText: '等比数列的项数差不会数', subjectType: 'question' });
      const detail = await conversationService.get(user.id, conversation.id);
      const taught = await turn('等比数列的项数差不会数', { plan: plan('none'), learning: null }, '两项的比等于公比的下标差次方。');
      const { queueRequestedKnowledgeNote } = await import('../../src/services/requested-knowledge-note');
      const candidate = { studentQuote: '帮我生成一下本题考点的手记', objective: '等比数列项数差与公比', sourceMessageIds: [taught.message.id] };
      const result = await turn('帮我生成一下本题考点的手记', { plan: plan('none'), learning: null, knowledgeNoteRequest: candidate,
        disposition: 'finish' }, '正在整理这个考点的知识卡片。', { jobs: 1 });
      const job = await db.generationJob.findFirstOrThrow({ where: { conversationId: conversation.id, type: 'summary_card' } });
      assert.equal(job.runId, result.run.id, '任务卡归属本次请求，不挂回旧完成反馈');
      assert.equal((job.payload as any).trigger, 'student_request');
      assert.equal((job.payload as any).delivery, 'background');
      assert.equal((job.payload as any).evidence.mastery, 'not_asserted');
      assert.equal((result.message.content as any).learningCompletion, undefined, '生成知识手记不冒充通过');
      assert.ok(result.events.some(event => event.type === 'job.created' && event.jobId === job.id));
      assert.equal(await db.learningRoute.count({ where: { subjectRevisionId: detail.subject!.id } }), 0, '不强制创建验证路线');
      const input = { userId: user.id, conversationId: conversation.id, revisionId: detail.subject!.id,
        runId: result.run.id, userMessageId: result.started.run.userMessageId, request: candidate };
      assert.equal((await db.$transaction(tx => queueRequestedKnowledgeNote(tx, input)))?.jobId, job.id, '同来源重复请求幂等');
      for (const request of [ { ...candidate, studentQuote: '学生未说过的话' }, { ...candidate, sourceMessageIds: ['foreign-message'] },
        { ...candidate, sourceMessageIds: [result.started.run.userMessageId!] } ]) {
        assert.equal(await db.$transaction(tx => queueRequestedKnowledgeNote(tx, { ...input, request })), null);
      }
      assert.equal(await db.$transaction(tx => queueRequestedKnowledgeNote(tx, { ...input, userId: 'another-user' })), null);
      await turn('手记是知识卡片吗？', { plan: plan('none'), learning: null }, '是的，可以回看知识之间的关系。', { jobs: 1 });
      assert.equal((await db.generationJob.findUniqueOrThrow({ where: { id: job.id } })).status, 'queued', '新对话不停止已授权手记');
      const { learningData } = await import('../../src/agent/context');
      const { buildPolicy } = await import('../../src/agent/policy');
      const artifact = await db.artifact.create({ data: { conversationId: conversation.id, subjectRevisionId: detail.subject!.id,
        type: 'exercise_set', version: 1, publishStatus: 'published', content: {}, exercises: { create: {
          order: 1, stem: 'a2=6，a5=48求公比', topic: '等比数列', difficulty: 'basic', purpose: '项数差', answer: '隐藏参考答案', analysis: '隐藏解析',
        } } }, include: { exercises: true } });
      const { practiceService } = await import('../../src/services/practice.service');
      const attempt = await practiceService.start(user.id, { artifactId: artifact.id });
      await practiceService.saveAnswer(user.id, attempt.id, artifact.exercises[0]!.id, { textDraft: 'q=2', draftVersion: 1 });
      const { savePracticeFeedback } = await import('../../src/services/practice-feedback');
      await db.$transaction(tx => savePracticeFeedback(tx, { userId: user.id, runId: result.run.id, userMessageId: null,
        policy: { focus: { attemptId: attempt.id, exerciseId: artifact.exercises[0]!.id } } as any,
        draftVersion: 1, feedback: { verdict: 'correct', feedback: '公比与项数差正确', evidence: 'q=2' } }));
      const policy = await buildPolicy({ conversationId: conversation.id, subjectId: detail.conversation.activeSubjectId! });
      const facts = await learningData(policy, user.id, conversation.id);
      assert.match(JSON.stringify(facts), /recentPracticeResults/);
      assert.match(JSON.stringify(facts), /correct/);
      assert.doesNotMatch(JSON.stringify(facts), /隐藏参考答案|隐藏解析/);
      assert.equal(await db.$transaction(tx => queueRequestedKnowledgeNote(tx, { ...input, request: undefined })), null, '仅建议/致谢无授权不建任务');
    });

    await t.test('最后答对只邀请结束，继续不收尾，自然确认同次总结且重进不重复', async () => {
      conversation = await conversationService.create(user.id, { initialText: '等比数列练习', subjectType: 'question' });
      const detail = await conversationService.get(user.id, conversation.id);
      const { practiceService } = await import('../../src/services/practice.service');
      const { practiceWrapUpEntry, practiceClosureOffer } = await import('../../src/services/practice-wrap-up');
      const artifact = await db.artifact.create({ data: { conversationId: conversation.id, subjectRevisionId: detail.subject!.id,
        type: 'exercise_set', version: 1, publishStatus: 'published', content: {}, exercises: { create: [
          { order: 1, stem: '等比数列a2=6，a5=48，求a1和q。', topic: '等比数列', difficulty: 'basic', purpose: '项数差', answer: '3,2', analysis: '相除' },
        ] } }, include: { exercises: true } });
      const attempt = await practiceService.start(user.id, { artifactId: artifact.id });
      const exercise = artifact.exercises[0]!;
      await practiceService.saveAnswer(user.id, attempt.id, exercise.id, { textDraft: 'q=2，a1=3，因为q的三次方=8', draftVersion: 1 });
      const submission = await practiceService.reviewQuestion(user.id, attempt.id, exercise.id);
      const focus = { artifactId: artifact.id, artifactVersion: 1, attemptId: attempt.id, exerciseId: exercise.id };
      async function focusedTurn(text: string, fields: Record<string, unknown>, requestId: string = randomUUID(), submit = false) {
        const started = await runService.startRun(user.id, conversation.id, { requestId, text, ...focus, ...(submit ? { practiceSubmission: true } : {}) });
        const input = JSON.stringify({ understanding: { status: 'clear' }, disposition: 'wait_user', replyIntent: 'guidance',
          assistance: 'none', plan: plan('none'), learning: null, content: [{ type: 'paragraph', text: '本轮两种方法已理解。' }], ...fields });
        const model = new MockLanguageModelV2({ doStream: async () => ({ stream: convertArrayToReadableStream([
          { type: 'stream-start' as const, warnings: [] }, { type: 'tool-input-start' as const, id: 'reply', toolName: 'respond' },
          { type: 'tool-input-delta' as const, id: 'reply', delta: input }, { type: 'tool-input-end' as const, id: 'reply' },
          { type: 'tool-call' as const, toolCallId: 'reply', toolName: 'respond', input },
          { type: 'finish' as const, finishReason: 'tool-calls' as const, usage: { inputTokens: 20, outputTokens: 20, totalTokens: 40 } },
        ]) }) });
        await drive(started.run.id, () => {}, undefined, { model });
        const run = await db.agentRun.findUniqueOrThrow({ where: { id: started.run.id } });
        assert.ok(['waiting_user', 'completed'].includes(run.status), JSON.stringify(run.error));
        const message = await db.message.findFirstOrThrow({ where: { runId: run.id, role: 'assistant', status: 'complete' } });
        assert.equal(model.doStreamCalls.length, 1);
        return { run, content: message.content as any, prompt: JSON.stringify(model.doStreamCalls[0]!.prompt) };
      }
      const answered = await focusedTurn('q=2，a1=3，因为q的三次方=8', {
        content: [{ type: 'paragraph', text: '项数差和首项都对了，要结束本轮练习吗？' }], assistance: 'hint',
        practiceFeedback: { verdict: 'correct', feedback: '理解项数差', evidence: 'q=2' },
      }, submission.requestId, true);
      assert.equal(answered.content.practiceClosureOffer.attemptId, attempt.id);
      assert.equal(answered.content.practiceWrapUp, undefined, '答对并不等于学生同意结束');
      assert.equal(answered.content.collectionOffers, undefined, '确认结束前不邀请收藏');
      assert.equal((await practiceWrapUpEntry(user.id, attempt.id)).runId, null, '只读返回入口不能代学生确认');
      assert.match(answered.prompt, /otherAnswersCorrect/);
      assert.equal(await db.$transaction(tx => practiceClosureOffer(tx, user.id, conversation.id, attempt.id, exercise.id)), null, '不重复邀请');
      const continued = await focusedTurn('我还想讨论', { practiceClosure: { action: 'continue', studentQuote: '还想讨论' } });
      assert.equal(continued.content.practiceWrapUp, undefined);
      assert.equal((await practiceWrapUpEntry(user.id, attempt.id)).runId, null);
      const invalid = await focusedTurn('为什么要相除', { practiceClosure: { action: 'confirm', studentQuote: '结束吧' } });
      assert.equal(invalid.content.practiceWrapUp, undefined, '不存在的同意原话不得结束');
      const confirmed = await focusedTurn('结束吧', { practiceClosure: { action: 'confirm', studentQuote: '结束吧' },
        collectionOffers: [{ exerciseId: exercise.id, reason: '以后回顾项数差' }] });
      assert.equal(confirmed.content.practiceWrapUp.attemptId, attempt.id);
      assert.equal(confirmed.content.collectionOffers[0].question, exercise.stem);
      assert.match(confirmed.prompt, /practiceClosureContext/);
      assert.equal((await practiceWrapUpEntry(user.id, attempt.id)).runId, confirmed.run.id);
      const again = await runService.startRun(user.id, conversation.id, { requestId: randomUUID(), artifactId: artifact.id,
        attemptId: attempt.id, practiceWrapUp: true });
      assert.equal(again.run.id, confirmed.run.id, '自然确认后再点击返回也复用同一收尾');
      assert.equal(await db.generationJob.count({ where: { conversationId: conversation.id } }), 0);
      assert.equal(await db.collectionEntry.count({ where: { userId: user.id, subjectId: detail.conversation.activeSubjectId! } }), 0);
    });

    await t.test('AC-22 普通追问后的同知识点总结由主回复提出；未掌握/伪来源不能开放手记', async () => {
      conversation = await conversationService.create(user.id, { initialText: '练一下奇偶性', subjectType: 'question' });
      await turn('练一下奇偶性', { plan: plan('start'), learning: { action: 'create', goal: '用定义判断奇偶性', goalQuote: '练一下奇偶性',
        nodes: [{ key: 'parity', objective: '用定义判断奇偶性', criteria }], initialCheck: { nodeKey: 'parity', ...task('判断c(x)=x³的奇偶性。') } } }, '试试这道。');
      const premature = await turn('我懂了', { learning: null, summaryOffer: { studentQuote: '我懂了' }, assistance: 'none' }, '先说说你的依据。');
      assert.equal((premature.message.content as any).learningCompletion, undefined);
      let state = await route();
      await turn('定义域是所有实数，代入负数整体变号，是奇函数', { replyIntent: 'assessment', learning: { action: 'update', routeId: state.id, expectedVersion: state.version,
        check: { action: 'evaluate', checkId: state.nodes[0]!.check!.id, evaluation: 'pass', criteriaResults: [evidence('domain', '定义域是所有实数'), evidence('parity', '整体变号，是奇函数')] } } }, '你已正确使用定义。');
      await turn('定义域是两个分开的区间也可以吗', { learning: null, assistance: 'none' }, '可以，关键是正负数能否成对，连续不是必要条件。');
      const recap = await turn('所以两边分开也没关系，正负成对就行', { learning: null, assistance: 'none', summaryOffer: { studentQuote: '正负成对就行' } },
        '对。你已会按定义判断奇偶性，也分清了原点对称和连续区间的区别。');
      const invitation = (recap.message.content as any).learningCompletion;
      assert.ok(invitation?.recap);
      assert.equal(invitation.nodeId, state.nodes[0]!.id);
      const invalid = await turn('这段思路我已经整理好了', { learning: null, assistance: 'none', summaryOffer: { studentQuote: '这不是学生说过的话' } }, '保留这份思路就好。');
      assert.equal((invalid.message.content as any).learningCompletion, undefined);
      assert.equal((await route()).nodes[0]!.status, 'checked');
      assert.equal(await db.generationJob.count({ where: { conversationId: conversation.id } }), 0);
    });
  } finally {
    await db.conversation.deleteMany({ where: { userId: user.id } });
    await db.user.delete({ where: { id: user.id } });
    await db.$disconnect();
    await admin.$executeRawUnsafe(`DROP SCHEMA "${schema}" CASCADE`);
    await admin.$disconnect();
  }
});
