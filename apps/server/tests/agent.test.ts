import assert from 'node:assert/strict';
import test from 'node:test';
import { MockLanguageModelV2, convertArrayToReadableStream } from 'ai/test';
import { nextAgentStep, type ModelStepTiming } from '../src/lib/model';
import { nativeToolSet } from '../src/agent/tools';
import { learningReplyText } from '../src/agent/learning-reply';
import { parseReview } from '../src/jobs/review';
import { partialRespondSummary, partialRespondText } from '../src/agent/respond-stream';

function modelFor(calls: Array<{ toolName: string; input: unknown }>, size: number) {
  return new MockLanguageModelV2({ doStream: async () => ({
    stream: convertArrayToReadableStream([
      { type: 'stream-start' as const, warnings: [] },
      ...calls.flatMap((call, index) => {
        const input = JSON.stringify(call.input), id = `call-${index}`;
        const deltas = [];
        for (let i = 0; i < input.length; i += size) deltas.push({ type: 'tool-input-delta' as const, id, delta: input.slice(i, i + size) });
        return [
          { type: 'tool-input-start' as const, id, toolName: call.toolName }, ...deltas,
          { type: 'tool-input-end' as const, id },
          { type: 'tool-call' as const, toolCallId: id, toolName: call.toolName, input },
        ];
      }),
      { type: 'finish' as const, finishReason: 'tool-calls' as const, usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 } },
    ]),
  }) });
}

test('分段耗时区分工具首字、核验放行与公开回调，不发布等待核验的候选', async () => {
  const timing: ModelStepTiming = {};
  const text = '等式两边同时减1，等式仍成立。';
  let visible = '', pending = false;
  const step = await nextAgentStep({ timing, model: modelFor([{ toolName: 'respond', input: {
    disposition: 'wait_user', content: [{ type: 'paragraph', text }],
  } }], 1), system: 'test', messages: [{ role: 'user', content: '请解释' }], tools: nativeToolSet(), purpose: 'test',
  respondGate: (raw, final) => {
    if (!final && !raw.includes('等式仍成立')) { pending = true; assert.equal(visible, ''); return { ok: false, pending: true }; }
    return { ok: true };
  }, onText: async (delta) => { visible += delta; await new Promise((r) => setTimeout(r, 5)); } });
  assert.equal(step.kind, 'respond'); assert.equal(pending, true); assert.equal(visible, text);
  assert.ok(timing.firstToolInputMs! <= timing.reviewAcceptedMs!);
  assert.ok(timing.reviewAcceptedMs! <= timing.firstTextMs!);
  assert.ok(timing.firstTextMs! <= timing.streamFinishedMs!);
  assert.ok(timing.publicCallbackMs! >= 4);
  assert.equal(timing.responseHeadersMs, undefined); // Injected SDK models have no observed HTTP transport.

  const rejectedTiming: ModelStepTiming = {};
  const rejected = await nextAgentStep({ timing: rejectedTiming, model: modelFor([{ toolName: 'respond', input: {
    disposition: 'wait_user', content: [{ type: 'paragraph', text: '不可展示' }],
  } }], 1), system: 'test', messages: [{ role: 'user', content: '请检查' }], tools: nativeToolSet(), purpose: 'test',
  respondGate: () => ({ ok: false, message: '未通过' }), onText: async () => { assert.fail('Rejected content leaked'); } });
  assert.equal(rejected.kind, 'issue');
  assert.equal(typeof rejectedTiming.firstToolInputMs, 'number');
  assert.equal(rejectedTiming.reviewAcceptedMs, undefined); assert.equal(rejectedTiming.firstTextMs, undefined);
});

test('解题思路随SDK分块先显示，正文独立输出；字段乱序仍可读取且不读取嵌套元数据', async () => {
  const reasoningSummary = `${'先由定义域的对称性确定参数，再核验奇偶性。检查转义："条件"与\\符号📖\n'.repeat(12)}继续比较两个区间的端点。`;
  const text = '先观察定义域的两个端点。';
  for (const input of [
    { reasoningSummary, disposition: 'wait_user', content: [{ type: 'paragraph', text }] },
    { disposition: 'wait_user', refs: [{ reasoningSummary: '内部元数据' }], reasoningSummary, content: [{ type: 'paragraph', text }] },
  ]) {
    let summary = '', body = '';
    const order: string[] = [];
    const step = await nextAgentStep({ model: modelFor([{ toolName: 'respond', input }], 1),
      system: 'test', messages: [{ role: 'user', content: '题目' }], tools: nativeToolSet(), purpose: 'test',
      onThinkingSummary: async (delta) => { order.push('summary'); summary += delta; },
      onText: async (delta) => { order.push('text'); body += delta; },
    });
    assert.equal(summary, reasoningSummary); assert.ok(summary.length > 300); assert.equal(body, text);
    assert.equal(order[0], 'summary');
    assert.equal(step.kind, 'respond');
    if (step.kind === 'respond') assert.equal(step.reasoningSummary, reasoningSummary);
  }
  assert.equal(partialRespondSummary('{"refs":[{"reasoningSummary":"内部元数据"}]}'), null);
  assert.equal(partialRespondSummary('{"refs":"未闭合'), null);
  assert.equal(partialRespondSummary('{"reasoningSummary":"\\u5b9a\\u4e49\\u'), '定义');
  assert.equal(partialRespondSummary('{"reasoningSummary":"\\uD83D'), '');
});

test('只有解题思路尚无正文时，协议重置也会撤回旧思路', async () => {
  let summary = '', resets = 0;
  const step = await nextAgentStep({ model: modelFor([
    { toolName: 'respond', input: { reasoningSummary: '先检查条件。' } },
    { toolName: 'readLearningContext', input: { ref: 'subject' } },
  ], 1), system: 'test', messages: [{ role: 'user', content: '题目' }], tools: nativeToolSet(), purpose: 'test',
  onThinkingSummary: async (delta) => { summary += delta; }, onReset: async () => { resets++; summary = ''; } });
  assert.equal(step.kind, 'issue'); assert.equal(resets, 1); assert.equal(summary, '');
});

test('正文块text在type之前时逐块发布，混合顺序仍流式且未识别类型不泄漏文本', async () => {
  const content = [{ text: '第一段解释。', type: 'paragraph' }, { text: 'n+3=8', type: 'formula' }, { type: 'paragraph', text: '现在只看等式左边。' }];
  const text = '第一段解释。\n\n$$n+3=8$$\n\n现在只看等式左边。';
  const deltas: string[] = [];
  const step = await nextAgentStep({ model: modelFor([{ toolName: 'respond', input: { disposition: 'wait_user', content } }], 1),
    system: 'test', messages: [{ role: 'user', content: '解释等式' }], tools: nativeToolSet(), purpose: 'test', onText: async (delta) => { deltas.push(delta); } });
  assert.equal(step.kind, 'respond'); assert.equal(deltas.join(''), text);
  assert.equal(deltas[0], '第一段解释。'); assert.ok(deltas.length > 3);
  assert.equal(partialRespondText('{"content":[{"text":"候选尚未识别类型"'), '');
  assert.equal(partialRespondText('{"content":[{"text":"不支持内容","type":"html"}]}'), '');
  assert.equal(partialRespondText('{"refs":{"content":[{"text":"内部数据","type":"paragraph"}]}}'), null);
  assert.equal(partialRespondText('{"content":[{"type":"heading","text":"已知关系"},{"text":"继续","type":"paragraph"}]}'), '### 已知关系\n\n继续');
});

for (const size of [1, 3, 10000]) {
  test(`真实 SDK 参数分块 ${size} 字符时，正文完整保留且只运行一个模型步骤`, async () => {
    const text = '先想一步📖\n令 \\alpha="x"，再看条件。';
    const model = modelFor([{ toolName: 'respond', input: { disposition: 'wait_user', content: [{ type: 'paragraph', text }], refs: [] } }], size);
    const step = await nextAgentStep({ model, system: 'test', messages: [{ role: 'user', content: '题目' }], tools: nativeToolSet(), purpose: 'test' });
    assert.equal(step.kind, 'respond');
    if (step.kind === 'respond') assert.equal(step.text, text);
    assert.equal(model.doStreamCalls.length, 1);
    assert.ok(model.doStreamCalls[0]!.tools?.some((tool) => tool.name === 'respond'));
  });
}

test('混用 respond 与业务工具时返回协议问题，不向学生泄漏未校验正文', async () => {
  const step = await nextAgentStep({
    model: modelFor([
      { toolName: 'respond', input: { disposition: 'finish', content: [{ type: 'paragraph', text: '不可提前发布' }] } },
      { toolName: 'readLearningContext', input: { ref: 'subject' } },
    ], 1),
    system: 'test', messages: [{ role: 'user', content: '题目' }], tools: nativeToolSet(), purpose: 'test',
  });
  assert.equal(step.kind, 'issue');
  if (step.kind === 'issue') assert.equal(step.code, 'PROTOCOL_MIXED');
});

test('评价和后续短验证经SDK完整保留，流式正文不泄漏验证元数据', async () => {
  const prompt = '规则为y=x+1，只允许输入0和2，请写出定义域和值域并说明对应过程。';
  const learning = { action: 'update', routeId: 'route', expectedVersion: 2,
    check: { action: 'evaluate', checkId: 'old-check', evaluation: 'pass', criteriaResults: [
      { criterionId: 'reason', evidenceType: 'reasoning', met: true, quote: '输入的集合', feedback: '能区分角色' },
    ] }, followupCheck: { nodeId: 'next-node', prompt, taskKind: 'application', criteria: [{id:'reason',description:'区分输入与输出的集合',requiresIndependent:true}] } };
  let visible = '';
  const model = modelFor([{ toolName: 'respond', input: { disposition: 'wait_user', content: [{ type: 'paragraph', text: prompt }], learning } }], 1);
  const step = await nextAgentStep({ model, system: 'test', messages: [{ role: 'user', content: '我的判断是输入的集合。' }],
    tools: nativeToolSet(), purpose: 'test', onText: async (delta) => { visible += delta; } });
  assert.equal(step.kind, 'respond');
  if (step.kind === 'respond') assert.deepEqual(step.learning, learning);
  assert.equal(visible, prompt);
  assert.equal(model.doStreamCalls.length, 1);
});

test('复核只接受真实布尔值，字符串 false 或缺字段均拒绝', () => {
  assert.equal(parseReview('{"pass":false,"issues":["条件不符"]}').pass, false);
  assert.equal(parseReview('{"pass":true,"issues":[]}').pass, true);
  for (const pass of ['false', 'true', 1, null]) assert.throws(() => parseReview(JSON.stringify({ pass, issues: [] })));
  assert.throws(() => parseReview('{}'));
});

test('短验证只有一个来源，模型阶段不提前发布，保存成功后才追加题干', async () => {
  const prompt = '比较g(x)=(x+1)^2在区间[-4,0]上的两个端点，并说明理由。';
  const learning = { action: 'create', goal: '根据距离比较函数值', goalQuote: '换一道题考考我',
    nodes: [{ key: 'n', objective: '能按距离比较端点', criteria: [{ id: 'c', description: '能给出距离与大小的理由' }] }],
    initialCheck: { nodeKey: 'n', prompt, taskKind: 'comparison', criteria: [{id:'c',description:'能给出距离与大小的理由',requiresIndependent:true}] } };
  let visible = '';
  const step = await nextAgentStep({ model: modelFor([{ toolName: 'respond', input: { disposition: 'wait_user', content: [{ type: 'paragraph', text: '试试一个新的例子。' }], learning } }], 1),
    system: 'test', messages: [{ role: 'user', content: '换一道题考考我' }], tools: nativeToolSet(), purpose: 'test', onText: async (s) => { visible += s; } });
  assert.equal(step.kind, 'respond');
  if (step.kind === 'respond') { assert.equal(step.text, '试试一个新的例子。'); assert.equal(step.text, visible); assert.equal(learningReplyText(step.text, step.learning).split(prompt).length, 2); }
  let firstVisible='';
  const first=await nextAgentStep({model:modelFor([{toolName:'respond',input:{disposition:'wait_user',content:[{type:'paragraph',text:'先完成当前原题的判断。'}],learning}}],1),system:'test',messages:[{role:'user',content:'先教我这道原题'}],tools:nativeToolSet(),purpose:'test',allowInitialCheck:false,onText:async d=>{firstVisible+=d;}});
  assert.equal(first.kind,'respond');
  if(first.kind==='respond'){assert.equal(first.learning?.action,'create');assert.equal(first.text,'先完成当前原题的判断。');assert.equal(firstVisible,first.text);if(first.learning?.action==='create')assert.equal(first.learning.initialCheck,undefined);}
  const invalid = await nextAgentStep({ model: modelFor([{ toolName: 'respond', input: { disposition: 'wait_user', content: [{ type: 'paragraph', text: '衔接正文' }], plan: { learningIntent: 'none', goals: [] } } }], 1),
    system: 'test', messages: [{ role: 'user', content: '继续' }], tools: nativeToolSet(), purpose: 'test' });
  assert.equal(invalid.kind, 'respond');
  if (invalid.kind === 'respond') { assert.equal(invalid.metadataIncomplete, true); assert.equal(invalid.learning, undefined); }
});

test('统一模型层传入稳定缓存键且读取真实SDK的缓存用量', async () => {
  const model = new MockLanguageModelV2({ doStream: async () => ({ stream: convertArrayToReadableStream([
    { type: 'tool-call', toolCallId: 'cached', toolName: 'respond', input: JSON.stringify({ disposition: 'wait_user', content: [{ type: 'paragraph', text: '继续观察' }] }) },
    { type: 'finish', finishReason: 'tool-calls', usage: { inputTokens: 2000, outputTokens: 20, totalTokens: 2020, cachedInputTokens: 1536 } },
  ]) }) });
  const step = await nextAgentStep({ model, system: 'stable rules', messages: [{ role: 'user', content: '继续' }], tools: nativeToolSet(),
    purpose: 'test', cacheKey: 'luma:opaque-session-key' });
  assert.equal(step.usage?.inputTokens, 2000); assert.equal(step.usage?.cachedInputTokens, 1536);
  assert.equal(model.doStreamCalls[0]!.providerOptions?.openai?.promptCacheKey, 'luma:opaque-session-key');
});

test('截止时间信号会中断等待中的 SDK 模型流', async () => {
  let interrupted = false;
  const model = new MockLanguageModelV2({ doStream: async ({ abortSignal }) => ({
    stream: new ReadableStream({
      start(controller) {
        const abort = () => { interrupted = true; controller.error(new Error('aborted')); };
        if (abortSignal?.aborted) abort();
        else abortSignal?.addEventListener('abort', abort, { once: true });
      },
    }),
  }) });
  const started = Date.now();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30);
  try {
    const result = await nextAgentStep({ model, system: 'test', messages: [{ role: 'user', content: 'test' }],
      tools: nativeToolSet(), purpose: 'test', abortSignal: controller.signal });
    assert.equal(result.kind, 'issue');
    assert.equal(interrupted, true);
    assert.ok(Date.now() - started < 1000);
  } finally { clearTimeout(timeout); }
});

test('流式请求按无响应间隔超时，持续返回的数据不会被累计时长截断', async () => {
  const input = JSON.stringify({ disposition: 'wait_user', content: [{ type: 'paragraph', text: '继续比较两个距离。' }] });
  const model = new MockLanguageModelV2({ doStream: async ({ abortSignal }) => ({
    stream: new ReadableStream({
      start(controller) {
        controller.enqueue({ type: 'tool-input-start', id: 'done', toolName: 'respond' });
        let tick = 0;
        const timer = setInterval(() => {
          if (tick < input.length) { controller.enqueue({ type: 'tool-input-delta', id: 'done', delta: input.slice(tick, tick + 10) }); tick += 10; }
          else {
            clearInterval(timer);
            controller.enqueue({ type: 'tool-input-end', id: 'done' });
            controller.enqueue({ type: 'tool-call', toolCallId: 'done', toolName: 'respond', input });
            controller.enqueue({ type: 'finish', finishReason: 'tool-calls', usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 } });
            controller.close();
          }
        }, 20);
        abortSignal?.addEventListener('abort', () => { clearInterval(timer); controller.error(new Error('aborted')); }, { once: true });
      },
    }),
  }) });
  const result = await nextAgentStep({ model, system: 'test', messages: [{ role: 'user', content: '继续' }], tools: nativeToolSet(), purpose: 'test', idleTimeoutMs: 100 });
  assert.equal(result.kind, 'respond');
  const silent = new MockLanguageModelV2({ doStream: async ({ abortSignal }) => ({ stream: new ReadableStream({ start(c) {
    abortSignal?.addEventListener('abort', () => c.error(new Error('idle')), { once: true });
  } }) }) });
  const timeout = await nextAgentStep({ model: silent, system: 'test', messages: [{ role: 'user', content: 'test' }], tools: nativeToolSet(), purpose: 'test', idleTimeoutMs: 30 });
  assert.equal(timeout.kind, 'issue');
});

test('respond 正文按块解码，保留中文、转义与 emoji，不输出 JSON 或 refs', async () => {
  const text = '先想一步📖\n令 \\alpha="x"，再看条件。';
  const chunks: string[] = [];
  const step = await nextAgentStep({ model: modelFor([{ toolName: 'respond', input: { disposition: 'wait_user', content: [{ type: 'paragraph', text }], refs: ['hidden-ref'] } }], 1),
    system: 'test', messages: [{ role: 'user', content: '题目' }], tools: nativeToolSet(), purpose: 'test', onText: async (delta) => { chunks.push(delta); } });
  assert.equal(step.kind, 'respond'); assert.ok(chunks.length > 2);
  assert.equal(chunks.join(''), text); assert.equal(chunks.join('').includes('hidden-ref'), false);
});

test('后续出现混用调用时撤回未完成正文，不作为完整回复', async () => {
  let visible = '', resets = 0;
  const step = await nextAgentStep({ model: modelFor([
    { toolName: 'respond', input: { disposition: 'finish', content: [{ type: 'paragraph', text: '临时正文' }] } },
    { toolName: 'createPractice', input: { count: 2 } },
  ], 1), system: 'test', messages: [{ role: 'user', content: '出题' }], tools: nativeToolSet(), purpose: 'test',
    onText: async (delta) => { visible += delta; }, onReset: async () => { visible = ''; resets++; } });
  assert.equal(step.kind, 'issue'); assert.equal(visible, ''); assert.equal(resets, 1);
});

test('规划阶段仅开放回复、规划和只读工具，保存计划后才开放材料生成', () => {
  const planning = nativeToolSet(true);
  assert.ok(planning.respond && planning.planTurn && planning.readLearningContext);
  assert.equal(planning.createPractice, undefined);
  assert.equal(planning.createLesson, undefined);
  assert.equal(planning.createSummaryCard, undefined);
  const planned = nativeToolSet(false);
  assert.ok(planned.createPractice && planned.createLesson);
});

test('目标记录是单步控制调用，允许组合目标且不夹带教学', async () => {
  const step = await nextAgentStep({ model: modelFor([{ toolName: 'planTurn', input: { contentProfileId: 'math', learningIntent: 'none', goals: [{ type: 'lesson', source: 'student_request', requestKind: 'explicit', studentQuote: '请用图讲并出两题' }, { type: 'practice', count: 2 }], solutionRequested: false, memories: [] } }], 2),
    system: 'test', messages: [{ role: 'user', content: '讲解后出两道题' }], tools: nativeToolSet(true), purpose: 'test' });
  assert.equal(step.kind, 'plan'); if (step.kind === 'plan') assert.deepEqual(step.plan.goals.map((g) => g.type), ['lesson', 'practice']);
});

test('结构化回复跨JSON分块流式输出，保留顺序但不泄漏元数据', async () => {
  const content = [{ type: 'heading', text: '先观察' }, { type: 'paragraph', text: '看平方项📖' }, { type: 'formula', text: '(x-2)^2' }];
  const chunks: string[] = [];
  const step = await nextAgentStep({ model: modelFor([{ toolName: 'respond', input: { disposition: 'wait_user', content, refs: ['hidden-ref'] } }], 1),
    system: 'test', messages: [{ role: 'user', content: '继续' }], tools: nativeToolSet(), purpose: 'test', onText: async (delta) => { chunks.push(delta); } });
  assert.equal(step.kind, 'respond');
  if (step.kind === 'respond') {
    assert.deepEqual(step.content, content);
    assert.equal(chunks.join(''), step.text);
    assert.equal(step.text, '### 先观察\n\n看平方项📖\n\n$$(x-2)^2$$');
  }
  assert.doesNotMatch(chunks.join(''), /hidden-ref|disposition|"type"/);
});

test('新模型回复只接受内容块，旧text字段和未知块类型被拒绝', async () => {
  for (const input of [{ disposition: 'finish', text: '旧协议' }, { disposition: 'finish', content: [{ type: 'html', text: '<b>bad</b>' }] }]) {
    const step = await nextAgentStep({ model: modelFor([{ toolName: 'respond', input }], 1), system: 'test', messages: [{ role: 'user', content: '继续' }], tools: nativeToolSet(), purpose: 'test' });
    assert.equal(step.kind, 'issue');
  }
});


test('规划同步返回带原话的记忆候选，不遗漏字段也不将内部记录转成学生正文', async () => {
  const memories = [{ kind: 'request', text: '只用数轴讲解', quote: '请只用数轴举例。' }];
  const step = await nextAgentStep({ model: modelFor([{ toolName: 'planTurn', input: { contentProfileId: 'math', learningIntent: 'none', memories, goals: [] } }], 1),
    system: 'test', messages: [{ role: 'user', content: memories[0]!.quote }], tools: nativeToolSet(true), purpose: 'test', onText: async () => { assert.fail('规划记录不属于可见正文'); } });
  assert.equal(step.kind, 'plan');
  if (step.kind === 'plan') assert.deepEqual(step.plan.memories, memories);
  const invalid = await nextAgentStep({ model: modelFor([{ toolName: 'planTurn', input: { goals: [] } }], 1),
    system: 'test', messages: [{ role: 'user', content: '请只用数轴' }], tools: nativeToolSet(true), purpose: 'test' });
  assert.equal(invalid.kind, 'issue');
});

test('解析请求以逐字引文提交；旧的布尔字段不再进入规划结果', async () => {
  const step = await nextAgentStep({ model: modelFor([{ toolName: 'planTurn', input: { contentProfileId: 'math', learningIntent: 'none', memories: [], goals: [],
    solutionRequest: { quote: '直接告诉我答案吧' }, solutionRequested: true } }], 1),
    system: 'test', messages: [{ role: 'user', content: '直接告诉我答案吧' }], tools: nativeToolSet(true), purpose: 'test' });
  assert.equal(step.kind, 'plan');
  if (step.kind === 'plan') {
    assert.deepEqual(step.plan.solutionRequest, { quote: '直接告诉我答案吧' });
    assert.equal('solutionRequested' in step.plan, false);
  }
});


test('图文建议保持正文流式，仅保存建议；未展示的问题或非等待状态拒绝', async () => {
  const question = '要不要用图看一下交叉项？';
  for (const [disposition, text, valid] of [['wait_user', question, true], ['finish', question, false], ['wait_user', '继续思考', false]] as const) {
    let visible = '';
    const lessonOffer = { target: '交叉项来源', question };
    const step = await nextAgentStep({ model: modelFor([{ toolName: 'respond', input: { disposition, content: [{ type: 'paragraph', text }], lessonOffer } }], 1),
      system: 'test', messages: [{ role: 'user', content: '中间项还是不懂' }], tools: nativeToolSet(), purpose: 'test', onText: async (delta) => { visible += delta; } });
    assert.equal(step.kind, valid ? 'respond' : 'issue');
    if (step.kind === 'respond') { assert.deepEqual(step.lessonOffer, lessonOffer); assert.equal(visible, question); }
    assert.doesNotMatch(visible, /lessonOffer|target/);
  }
});


test('首次普通教学用一次respond同时流式正文和规划，不增加规划模型往返', async () => {
  const plan = { contentProfileId: 'math', learningIntent: 'none', memories: [], goals: [] };
  let visible = '';
  const model = modelFor([{ toolName: 'respond', input: { disposition: 'wait_user', content: [{ type: 'paragraph', text: '先比较区间两侧的走势，你能判断顶点位于区间哪里吗？' }], plan } }], 3);
  const step = await nextAgentStep({ model, system: 'test', messages: [{ role: 'user', content: '最大值为什么比较端点？' }], tools: nativeToolSet(true), purpose: 'test', onText: async (s) => { visible += s; } });
  assert.equal(model.doStreamCalls.length, 1); assert.equal(step.kind, 'respond');
  if (step.kind === 'respond') { assert.deepEqual(step.plan, plan); assert.equal(visible, step.text); }
  assert.ok(!visible.includes('contentProfileId')); assert.ok(visible.includes('区间'));
});

test('缺少规划时保留正文并明确记录缺失，不猜测内容分类或执行工具', async () => {
  for (const plan of [undefined, { learningIntent: 'none', goals: [], memories: [] }]) {
    const step = await nextAgentStep({ model: modelFor([{ toolName: 'respond', input: { disposition: 'wait_user', content: [{ type: 'paragraph', text: '先比较到对称轴的距离。' }], ...(plan ? { plan } : {}) } }], 1),
      requirePlan: true, system: '数学引导', messages: [{ role: 'user', content: '比较端点' }], tools: nativeToolSet(true), purpose: 'test' });
    assert.equal(step.kind, 'respond');
    if (step.kind === 'respond') { assert.equal(step.metadataIncomplete, true); assert.equal(step.plan, undefined); }
  }
  const step = await nextAgentStep({ model: modelFor([{ toolName: 'respond', input: { disposition: 'wait_user', content: [{ type: 'paragraph', text: '先比较到对称轴的距离。' }],
    plan: { contentProfileId: 'math', learningIntent: 'start', goals: [], memories: [] } } }], 1), requirePlan: true,
    system: '数学引导', messages: [{ role: 'user', content: '一步步带我学习比较端点' }], tools: nativeToolSet(true), purpose: 'test' });
  assert.equal(step.kind, 'respond'); if (step.kind === 'respond') assert.equal(step.plan?.contentProfileId, 'math');
});


test('记录嵌套错误可无损恢复，学生授权仍须核对原话', async () => {
  const { normalizeRespondCandidate } = await import('../src/lib/model');
  const { respondSchema } = await import('../src/agent/tools');
  const learning = { action: 'create', goal: '理解图像距离关系', goalQuote: '带我理解', nodes: [{ key: 'distance', objective: '比较到对称轴的距离', criteria: [{ id: 'reason', description: '根据距离解释函数值关系' }] }] };
  const raw = { disposition: 'wait_user', content: [{ type: 'paragraph', text: '先比较距离。' }], plan: {
    contentProfileId: 'math', learningIntent: 'start', memories: [], learning,
    goals: [{ type: 'lesson', requestKind: 'explicit', studentQuote: '请用图文讲解带我理解' }] } };
  const parsed = respondSchema.parse(normalizeRespondCandidate(raw));
  assert.equal(parsed.learning?.action, 'create');
  assert.equal(parsed.plan?.goals[0]?.source, 'student_request');
  assert.equal('learning' in (raw.plan), true);
  assert.equal(respondSchema.safeParse(normalizeRespondCandidate({ ...raw, plan: { ...raw.plan, goals: [{ type: 'lesson' }] } })).success, false);
});

test('完整正文的坏记录不触发整段重生成，也不执行未验证元数据', async () => {
  const step = await nextAgentStep({ model: modelFor([{ toolName: 'respond', input: {
    understanding: { status: 'clear' }, disposition: 'wait_user', content: [{ type: 'paragraph', text: '先比较两点到对称轴的距离。' }],
    plan: { contentProfileId: 'math', learningIntent: 'start', memories: [], goals: [{ type: 'lesson' }] },
  } }], 1), system: 'test', messages: [{ role: 'user', content: '请用图解释' }], tools: nativeToolSet(true), requirePlan: true, purpose: 'test' });
  assert.equal(step.kind, 'respond');
  if (step.kind !== 'respond') return;
  assert.equal(step.metadataIncomplete, true);
  assert.equal(step.plan, undefined);
  assert.equal(step.learning, undefined);
  assert.equal(step.text, '先比较两点到对称轴的距离。');
});

test('可选元数据格式错误不能丢掉合法学习评价，保留正文且不执行坏规划', async () => {
  const learning = { action: 'update', routeId: 'route', expectedVersion: 2,
    check: { action: 'evaluate', checkId: 'check', evaluation: 'pass', criteriaResults: [
      { criterionId: 'domain', met: true, evidenceType: 'reasoning', quote: '定义域是全体实数', sourceMessageId: 'first', feedback: '定义域对称' },
      { criterionId: 'reason', met: true, evidenceType: 'reasoning', quote: '是原式的相反数', feedback: '正确说明变号' },
    ] } };
  const model = modelFor([{ toolName: 'respond', input: { understanding: { status: 'clear' }, disposition: 'wait_user',
    content: [{ type: 'paragraph', text: '代入后的关系对了。' }], learning, assistance: 'none',
    plan: { contentProfileId: 'math', learningIntent: 'continue', goals: [{ type: 'lesson' }], memories: [] } } }], 1);
  const step = await nextAgentStep({ model, system: 'test', messages: [{ role: 'user', content: '是原式的相反数' }],
    tools: nativeToolSet(true), requirePlan: true, purpose: 'test' });
  assert.equal(step.kind, 'respond');
  if (step.kind !== 'respond') return;
  assert.equal(step.metadataIncomplete, true);
  assert.equal(step.plan, undefined);
  assert.deepEqual(step.learning, learning);
  assert.equal(step.assistance, 'none');
  assert.equal(step.text, '代入后的关系对了。');
  assert.equal(model.doStreamCalls.length, 1);
});


test('SDK先剥离未知字段时仍从完整参数恢复嵌套路线和短验证', async () => {
  const learning = { action: 'create', goal: '理解图像距离关系', goalQuote: '请带我理解', nodes: [{ key: 'distance', objective: '比较到对称轴的距离', criteria: [{ id: 'reason', description: '根据距离解释函数值关系' }] }],
    initialCheck: { nodeKey: 'distance', taskKind: 'explanation', prompt: '请独立解释这个新例子的距离关系。', criteria: [{ id: 'reason', description: '说明新例子的距离如何决定函数值' }] } };
  const step = await nextAgentStep({ model: modelFor([{ toolName: 'respond', input: {
    disposition: 'wait_user', content: [{ type: 'paragraph', text: '请用刚学的方法试试。' }], plan: {
      contentProfileId: 'math', learningIntent: 'start', memories: [], goals: [], learning,
    },
  } }], 1), system: 'test', messages: [{ role: 'user', content: '请带我理解，再安排一个简短验证' }], tools: nativeToolSet(true), requirePlan: true, purpose: 'test' });
  assert.equal(step.kind, 'respond');
  if (step.kind !== 'respond') return;
  assert.equal(step.metadataIncomplete, undefined);
  assert.equal(step.learning?.action, 'create');
  if (step.learning?.action === 'create') assert.equal(step.learning.initialCheck?.prompt, learning.initialCheck.prompt);
  assert.equal(step.text.includes(learning.initialCheck.prompt), false);
});


test('无效记忆条目不丢弃同轮合法验证题，仍使用原话与版本约束', async () => {
  const learning = { action: 'create', goal: '理解奇偶性判断的方法', goalQuote: '请给我一道短验证',
    nodes: [{ key: 'parity', objective: '用定义判断函数奇偶性', criteria: [{ id: 'reason', description: '说明定义域和相反数代入关系', requiresIndependent: true }] }],
    initialCheck: { nodeKey: 'parity', prompt: '判断h(x)=x^3+x的奇偶性并说明理由。', taskKind: 'explanation',
      criteria: [{ id: 'reason', description: '说明定义域对称及代入后整体变号', requiresIndependent: true }] } };
  const text = '试试这个新函数，用自己的话说明理由即可。';
  const step = await nextAgentStep({ model: modelFor([{ toolName: 'respond', input: {
    disposition: 'wait_user', content: [{ type: 'paragraph', text }], learning,
    teaching: { operations: [
      { action: 'resolve', kind: 'difficulty', source: 'student', quote: '我懂了' },
      { action: 'add', kind: 'method', source: 'student', quote: '先看定义域', text: '先检查定义域' },
    ] },
  } }], 1), system: 'test', messages: [{ role: 'user', content: '我懂了，先看定义域，请给我一道短验证' }], tools: nativeToolSet(), purpose: 'test' });
  assert.equal(step.kind, 'respond');
  if (step.kind !== 'respond') return;
  assert.equal(step.metadataIncomplete, undefined);
  assert.equal(step.learningIncomplete, false);
  assert.equal(step.learning?.action, 'create');
  if (step.learning?.action === 'create') assert.equal(step.learning.initialCheck?.prompt, learning.initialCheck.prompt);
  assert.equal(step.teaching?.operations?.length, 1);
  assert.equal(step.teaching?.operations?.[0]?.action, 'add');
  assert.match(step.recordWarnings?.[0] ?? '', /条目ID和版本/);
});

test('学习记录无效不阻止合法记忆提交，也不虚构验证通过', async () => {
  const { parseReplyRecords } = await import('../src/lib/model');
  const raw = { teaching: { operations: [{ action: 'add', kind: 'method', source: 'student', quote: '先看定义域', text: '先看定义域' }] },
    learning: { action: 'update', routeId: 'r', expectedVersion: 1, check: { action: 'evaluate' } } };
  const result = parseReplyRecords(raw);
  assert.equal(result.learningIncomplete, true);
  assert.equal((result.candidate as any).learning, undefined);
  assert.equal((result.candidate as any).teaching.operations.length, 1);
  assert.ok(raw.learning);
});
