import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import ts from 'typescript';
import { imageProviderFailure, imageApiStyle, decodeImageData, imageFromResponse, generateCompatibleImage } from '../src/lib/image-transport';
import { SummarySource, summaryCardImageReady } from '../src/jobs/summary-card-contract';
import { KnowledgeNote } from '../src/jobs/knowledge-note-contract';
import { flowNote as intervalNote } from './fixtures/knowledge-note';
import { projectMaterialTasks } from '../src/services/material-tasks';
import { LearningCompletedEvent } from '@luma/shared';

test('Gemini路由按服务端协议配置选择，不对失败请求自动换接口重发', () => {
  assert.equal(imageApiStyle('gemini-3-pro-image', 'https://gateway.example/v1'), 'openai_chat');
  assert.equal(imageApiStyle('gemini-3-pro-image-preview', 'https://generativelanguage.googleapis.com/v1beta'), 'google');
  assert.equal(imageApiStyle('gpt-image-1'), 'openai_images');
  assert.equal(imageApiStyle('gemini-3-pro-image', 'https://gateway.example/v1', 'openai_images'), 'openai_images');
});
const dataUrl = 'data:image/png;base64,AQID';
test('解析原生及兼容Gemini内联图片，拒绝文本、外部URL及截断成果', () => {
  assert.deepEqual([...imageFromResponse({ candidates: [{ finishReason: 'STOP', content: { parts: [{ inlineData: { mimeType: 'image/png', data: 'AQID' } }] } }] }, 'google')], [1, 2, 3]);
  for (const message of [{ images: [{ image_url: { url: dataUrl } }] }, { content: [{ type: 'image_url', image_url: { url: dataUrl } }] }, { content: `![card](${dataUrl})` }]) {
    assert.deepEqual([...imageFromResponse({ choices: [{ finish_reason: 'stop', message }] }, 'openai_chat')], [1, 2, 3]);
  }
  assert.throws(() => imageFromResponse({ choices: [{ finish_reason: 'length', message: { images: [{ image_url: { url: dataUrl } }] } }] }, 'openai_chat'), /INCOMPLETE/);
  assert.throws(() => imageFromResponse({ choices: [{ message: { content: '只有文字' } }] }, 'openai_chat'), /MISSING/);
  assert.throws(() => decodeImageData('https://internal.example/private'));
  assert.throws(() => decodeImageData('data:image/svg+xml;base64,AQID'));
});

test('真实HTTP适配装配：密钥仅发配置地址，关闭重定向、单请求、错误不回显正文', async () => {
  const original = globalThis.fetch, seen: Array<{ url: string; init: RequestInit }> = [];
  globalThis.fetch = (async (url: any, init: any) => { seen.push({ url, init }); return new Response(JSON.stringify({ choices: [{ message: { images: [{ image_url: { url: dataUrl } }] } }] })); }) as typeof fetch;
  try {
    await generateCompatibleImage({ modelId: 'gemini-3-pro-image', apiKey: 'private-test-key', baseURL: 'https://gateway.example/v1/' }, 'openai_chat', '总结内容', new AbortController().signal);
    assert.equal(seen.length, 1); assert.equal(seen[0]!.url, 'https://gateway.example/v1/chat/completions');
    assert.equal(seen[0]!.init.redirect, 'error'); const body = JSON.parse(seen[0]!.init.body as string);
    assert.equal(body.model, 'gemini-3-pro-image'); assert.deepEqual(body.modalities, ['text', 'image']); assert.equal(body.stream, false);
    assert.ok(!JSON.stringify(body).includes('private-test-key'));
    globalThis.fetch = (async () => new Response('private-provider-error', { status: 401 })) as typeof fetch;
    await assert.rejects(generateCompatibleImage({ modelId: 'x', apiKey: 'key', baseURL: 'https://gateway.example/v1' }, 'openai_chat', 'x', new AbortController().signal), (err: any) => err.statusCode === 401 && !err.message.includes('private-provider'));
  } finally { globalThis.fetch = original; }
});

test('手记须有真实教学来源；清晰分格的文字与公式可以独立成卡', () => {
  assert.equal(SummarySource.safeParse({ revisionId: 'r', subjectText: '数列', messages: [] }).success, false);
  assert.equal(KnowledgeNote.safeParse(intervalNote).success, true);
});

test('新旧手记版本在材料与图片读取链路同时可用，未验证版本仍拒绝', async () => {
  const artifact: any = { id:'a',type:'summary_card',version:1,publishStatus:'published',conversationId:'c',subjectRevisionId:'r',
    subjectRevision:{subjectId:'s'},content:{summaryCard:{imageKey:'private.png',engine:'knowledge-note-visual-v2',validation:'local',reviewed:false}} };
  const readModule = (relative: string, boundaries: Record<string, unknown>) => {
    const filename = path.resolve(__dirname, relative), actual = createRequire(filename), output: any = {};
    const code = ts.transpileModule(fs.readFileSync(filename,'utf8'), {compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
    vm.runInNewContext(code, { exports:output, Buffer, Response, Uint8Array, require:(name:string) => boundaries[name] ?? actual(name) }, {filename});
    return output;
  };
  const service = readModule('../src/services/artifact.service.ts', {
    '../lib/db':{db:{artifact:{findFirst:async ({where}:any) => {assert.equal(where.conversation.userId,'u');return artifact;}}}},
  }).artifactService;
  const route = readModule('../src/app/api/artifacts/[id]/images/[index]/route.ts', {
    '../../../../../../lib/db':{db:{artifact:{findFirst:async ({where}:any) => {assert.equal(where.conversation.userId,'u');assert.equal(where.publishStatus,'published');return artifact;}}}},
    '../../../../../../lib/http':{withRoute:async (_:unknown,fn:()=>unknown)=>fn(),requireUser:async ()=>({userId:'u'})},
    '../../../../../../storage/lesson-images':{readLessonImage:async(key:string)=>{assert.equal(key,'private.png');return Buffer.from([1,2,3]);}},
  });
  for (const engine of ['knowledge-note-minimal-v1','knowledge-note-visual-v2']) {
    artifact.content.summaryCard.engine=engine;
    const projected=await service.get('u','a'); assert.equal(projected.imagePath,'/api/artifacts/a/images/0');
    assert.equal(projected.content.summaryCard.imageKey,undefined);
    const image=await route.GET(new Request('http://localhost/api/artifacts/a/images/0'),{params:Promise.resolve({id:'a',index:'0'})});
    assert.equal(image.status,200); assert.equal(image.headers.get('Content-Type'),'image/png');
    assert.deepEqual([...new Uint8Array(await image.arrayBuffer())],[1,2,3]);
  }
  for(const card of [{engine:'unknown',validation:'local',imageKey:'x'},{engine:'knowledge-note-visual-v2',imageKey:'x'},{engine:'knowledge-note-visual-v2',validation:'local'}]) assert.equal(summaryCardImageReady(card),false);
  artifact.content.summaryCard.engine='unknown'; await assert.rejects(service.get('u','a'),/尚未准备好/);
  await assert.rejects(route.GET(new Request('http://localhost/x'),{params:Promise.resolve({id:'a',index:'0'})}),/教学图片/);
});

test('完成事件不携带任务，手记必须由学生显式点击后创建', () => {
  const completion = LearningCompletedEvent.parse({ type: 'learning.completed', id: 'summary:u:r:n', runId: 'run', subjectRevisionId: 'r', routeId: 'route', nodeId: 'node', objective: '理解变化率', routeCompleted: false });
  assert.equal(completion.jobId, undefined);
});

test('总结材料卡保持原位、失败重试只保留最新状态，未发布图片不暴露', () => {
  const root = { id: 'root', type: 'summary_card', runId: 'run', subjectRevisionId: 'r', status: 'failed', step: null, resultArtifactId: null, retryOfJobId: null, payload: {}, error: { message: '复核失败', retryable: true } };
  const jobs = [root, { ...root, id: 'retry', retryOfJobId: 'root', status: 'running', error: null }];
  const cards = projectMaterialTasks(jobs, [], [{ id: 'run', userMessageId: 'u', subjectRevisionId: 'r', taskFrame: {} }], 'r');
  assert.equal(cards.length, 1); assert.equal(cards[0]!.type, 'summary_card'); assert.equal(cards[0]!.jobId, 'retry');
  assert.equal(cards[0]!.artifactId, null); assert.equal(cards[0]!.title, '知识手记');
});

/** Exercise the actual task with model/storage/publish boundaries isolated. No provider or local worker is involved. */
function taskHarness(renderPass: boolean, initialCheckpoint?: object, validEvidence = true, candidate?: unknown, repairedCandidate?: unknown, studentRequest = false, knowledge?: { source: import('../src/jobs/summary-card-contract').SummarySource; evidence: unknown }) {
  const filename = path.resolve(__dirname, '../src/jobs/summary-card.task.ts'), realRequire = createRequire(filename), exports: any = {};
  const note = KnowledgeNote.parse(intervalNote);
  const events: string[] = [], writes: any[] = [], prompts: string[] = [];
  const source = { revisionId: 'r', subjectText: '等差数列', messages: [{ id: 'm', text: 'a5经历4次+d' }] };
  const job: any = { id: 'j', conversationId: 'c', subjectRevisionId: 'r', payload: { source, sourceHash: 'hash', trigger: 'verified_understanding', completion: { routeId: 'route', nodeId: 'node', evaluationId: 'evaluation' }, contentProfile: { id: 'math', version: '1' } }, draftCheckpoint: initialCheckpoint };
  if (knowledge) Object.assign(job.payload, knowledge);
  if (studentRequest) job.payload = { ...job.payload, trigger: 'student_request', completion: undefined, confirmationMessageId: 'student', studentQuote: '生成手记' };
  const sourceCode = ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  vm.runInNewContext(sourceCode, { exports, AbortSignal, Date, require: (name: string) => {
    if (name === '../lib/db') return { db: { generationJob: { findUniqueOrThrow: async () => job, updateMany: async ({ data }: any) => { writes.push(data.draftCheckpoint); return { count: 1 }; } }, message: { findFirst: async () => ({ content: { blocks: [{ type: 'text', text: validEvidence ? '帮我生成手记' : '暂时不要生成' }] } }), count: async () => 1 }, learningCheckEvaluation: { findFirst: async () => validEvidence ? ({ id: 'evaluation' }) : null }, subjectRevision: { findFirst: async () => ({ id: 'r' }) } } };
    if (name === '../lib/env') return { env: () => ({ JOB_TOTAL_MS: 300000, MODEL_REQUEST_MS: 90000, LONG_TASK_CONTEXT_INPUT_TOKENS: 1000000 }) };
    if (name === '../lib/model-context') return { ...realRequire(name), modelContextWindow: () => 1000000 };
    if (name === '../lib/model') return { nativeTool: (value: any) => value, nextAgentStep: async (input: any) => { events.push(input.purpose); prompts.push(input.messages[0].content); assert.ok(input.maxOutputTokens > 10000); return { kind: 'tool_calls', calls: [{ toolCallId: 'c', toolName: 'submitKnowledgeNote', input: events.filter(e => e === 'knowledge_note_design').length > 1 ? repairedCandidate ?? candidate ?? note : candidate ?? note }], usage: { inputTokens: 100, outputTokens: 100 } }; } };
    if (name === '../lib/model-accounting') return { accountJobModel: async () => 'call' };
    if (name === '../lib/model-image') throw new Error('手记不得调用专用生图模型');
    if (name === '../lib/knowledge-note-render') return { KNOWLEDGE_NOTE_RENDER_VERSION: 2, renderKnowledgeNote: async () => { events.push('render'); if (!renderPass) throw new Error('空间不足'); return { png: new Uint8Array([1]) }; } };
    if (name === '../storage/lesson-images') return { saveLessonImage: async () => 'private.png', readLessonImage: async () => new Uint8Array([1]) };
    if (name === './shared') return { touchJob: async () => {}, publishArtifact: async (_: any, type: string, data: any) => { events.push('publish'); writes.push({ type, data }); }, JobLeaseLostError: class extends Error {} };
    return realRequire(name);
  } }, { filename });
  return { run: () => exports.summaryCardTask({ jobId: 'j', workerId: 'w' }), events, writes, note, prompts };
}
test('不同考点沿用同一知识任务，保留概念来源而不把判分与作答快照直接交给设计器', async () => {
  const topics = [
    ['等比数列项间关系', '相邻项具有同一非零比值，下标差对应乘的次数。'],
    ['基本不等式的条件与取等', '正数条件和等号成立条件共同限制结论的使用。'],
    ['函数奇偶性', '先确认定义域关于原点对称，再比较相反输入的函数值。'],
    ['互补事件', '两个事件互斥且并集为样本空间，概率之和等于一。'],
  ];
  for (const [objective, explanation] of topics) {
    const source = { revisionId: 'r', subjectText: `${objective}的参考题`, messages: [{ id: 'm', role: 'assistant' as const, text: explanation! }] };
    const evidence = { knowledgeScope: { objective }, answerSnapshot: '不应原样进入构图任务的逐题验算记录',
      learningHistory: [{ criteriaResults: '个人判分记录' }], supportLevel: 'assisted', evaluationId: 'audit-only-evaluation' };
    const frozen = JSON.stringify({ source, evidence });
    const harness = taskHarness(true, undefined, true, undefined, undefined, false, { source, evidence });
    await harness.run();
    assert.ok(harness.prompts[0]!.includes(explanation!));
    assert.ok(harness.prompts[0]!.includes(objective!));
    assert.doesNotMatch(harness.prompts[0]!, /不应原样进入构图任务|个人判分记录|audit-only-evaluation/);
    assert.equal(JSON.stringify({ source, evidence }), frozen, '审计快照保持完整，不修改来源数学内容');
    assert.deepEqual(harness.events, ['knowledge_note_design', 'render', 'publish']);
  }
});
test('明确文字请求的手记校验授权及来源后可绘制，无验证通过来源也不判掌握', async () => {
  const pass = taskHarness(true, undefined, true, undefined, undefined, true);
  await pass.run();
  assert.deepEqual(pass.events, ['knowledge_note_design', 'render', 'publish']);
  const fail = taskHarness(true, undefined, false, undefined, undefined, true);
  await assert.rejects(fail.run(), /有效学习来源/);
  assert.deepEqual(fail.events, [], '授权或来源失效时不付费构图');
});
test('正常手记一次构图；实际排版失败最多一次设计修复，不调用图片模型或数学复核', async () => {
  const pass = taskHarness(true); await pass.run();
  assert.deepEqual(pass.events, ['knowledge_note_design', 'render', 'publish']);
  const card = pass.writes.at(-1).data.summaryCard;
  assert.equal(card.engine, 'knowledge-note-flow-v3');
  assert.equal(card.validation, 'local'); assert.equal(card.reviewed, false);
  const fail = taskHarness(false); await assert.rejects(fail.run(), /排版未完成/);
  assert.deepEqual(fail.events, ['knowledge_note_design', 'render', 'knowledge_note_design', 'render']);
  assert.equal(fail.writes.at(-1).note, undefined, '无效布局不在下一次显式重试反复复用');
  const resume = taskHarness(true, { engine: 'knowledge-note-flow-v3', note: pass.note, imageKey: 'private.png' }); await resume.run();
  assert.deepEqual(resume.events, ['publish'], '已绘制成功的检查点恢复不重复调用模型');
  const nested = structuredClone(pass.note) as any;
  nested.panels[0].elements = [{ kind: 'graphic', graphic: { kind: 'relationship', nodes: ['前提', '结论'], links: [{ from: 0, to: 1 }] } }];
  const recovered = taskHarness(true, { engine: 'knowledge-note-flow-v3', candidate: nested, diagnostics: [{ path: 'panels.0.elements.0.graphic', message: '层级误放' }] });
  await recovered.run();
  assert.deepEqual(recovered.events, ['render', 'publish'], '等价协议适配后原卡恢复不再付费构图');
  const legacy = taskHarness(true, { brief: { title: '旧总结' }, imageKey: 'old.png' }); await legacy.run();
  assert.deepEqual(legacy.events, ['knowledge_note_design', 'render', 'publish']);
  const candidate = taskHarness(true, { engine: 'knowledge-note-visual-v2', candidate: pass.note, diagnostics: [{ message: '旧版本误拒绝数学比较符' }] });
  await candidate.run();
  assert.deepEqual(candidate.events, ['knowledge_note_design', 'render', 'publish'], '旧坐标协议改为内容协议，不沿用失败布局');
});

test('显式重试带排版诊断修正，不反复绘制同一份失败布局；渲染器升级只本地复验一次', async () => {
  const previous = { engine: 'knowledge-note-visual-v2', candidate: intervalNote, renderVersion: 2,
    diagnostics: [{ path: 'render', message: '手记标注空间不足：顶点标签' }] };
  const same = taskHarness(true, previous); await same.run();
  assert.deepEqual(same.events, ['knowledge_note_design', 'render', 'publish']);
  assert.doesNotMatch(same.prompts[0]!, /顶点标签/);
  const updated = taskHarness(true, { ...previous, renderVersion: 1 }); await updated.run();
  assert.deepEqual(updated.events, ['knowledge_note_design', 'render', 'publish']);
  const legacy = taskHarness(true, { ...previous, engine: 'knowledge-note-minimal-v1' }); await legacy.run();
  assert.deepEqual(legacy.events, ['knowledge_note_design', 'render', 'publish']);
  assert.doesNotMatch(legacy.prompts[0]!, /手记标注空间不足/);
});

test('没有真实通过证据时，总结任务不得调用整理、生图或发布', async () => {
  const invalid = taskHarness(true, undefined, false);
  await assert.rejects(invalid.run(), /作答验证来源/);
  assert.deepEqual(invalid.events, []);
});

test('失败构图保留内部候选及字段诊断，不发布或自动反复调用模型', async () => {
  const invalid = taskHarness(true, undefined, true, { ...intervalNote, title: '' });
  await assert.rejects(invalid.run(), /构图未完成/);
  assert.deepEqual(invalid.events, ['knowledge_note_design', 'knowledge_note_design']);
  const checkpoint = invalid.writes.at(-1);
  assert.equal(checkpoint.candidate.title, '');
  assert.ok(checkpoint.diagnostics.some((entry: any) => entry.path === 'title'));
  assert.equal(checkpoint.note, undefined);
});

test('自动总结在主对话结束后仍可预留预算；普通材料不能越过终态，取消或任务超时仍拒绝', async () => {
  const filename = path.resolve(__dirname, '../src/lib/model-accounting.ts'), actual = createRequire(filename), exports: any = {};
  const source = ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  let trigger = 'verified_understanding', automatic = true, parentStatus = 'waiting_user', expired = false, writes = 0;
  const job = () => ({ id: 'job', runId: 'run', conversationId: 'c', type: 'summary_card', payload: { trigger: automatic ? trigger : 'legacy' },
    status: 'running', leasedBy: 'worker', leasedUntil: new Date(Date.now() + 100000), deadlineAt: new Date(Date.now() + (expired ? -1 : 100000)), counters: {} });
  const tx: any = { $queryRaw: async () => [], generationJob: { findUniqueOrThrow: async () => job(), findMany: async () => [job()],
    update: async () => { writes++; } }, agentRun: { findUnique: async () => ({ status: parentStatus, deadlineAt: new Date(0), counters: {} }) } };
  vm.runInNewContext(source, { exports, Date, require: (name: string) => name === './db' ? { db: { $transaction: (fn: any) => fn(tx) } }
    : name === './env' ? { env: () => ({ MAX_RUN_TOKENS: 1000000, MAX_MODEL_REQUESTS: 100, LUMA_MODEL_ID: 'teaching' }) } : actual(name) }, { filename });
  const reserve = () => exports.accountJobModel({ jobId: 'job', workerId: 'worker' }, 'summary_brief', { inputTokens: 100, outputTokens: 100 });
  assert.equal(typeof await reserve(), 'string'); assert.equal(writes, 1);
  trigger = 'student_request'; assert.equal(typeof await reserve(), 'string');
  automatic = false; await assert.rejects(reserve(), /停止或超时/);
  automatic = true; parentStatus = 'cancelled'; await assert.rejects(reserve(), /停止或超时/);
  parentStatus = 'completed'; expired = true; await assert.rejects(reserve(), /停止或超时/);
  assert.equal(writes, 2);
});

test('图片服务错误保存明确分类，不回显上游密钥/地址；无通道与协议错误可区分', () => {
  const failure = imageProviderFailure(503, JSON.stringify({ error: { code: 'model_not_found', message: '当前分组下对于模型无可用渠道 https://private.example sk-private' } }));
  assert.equal(failure.reason, 'NO_CHANNEL'); assert.equal(failure.statusCode, 503);
  assert.ok(!JSON.stringify(failure).includes('private')); assert.ok(!failure.message.includes('private'));
  assert.equal(imageProviderFailure(400, '{"error":{"message":"unsupported modalities parameter"}}').reason, 'PROTOCOL');
  assert.equal(imageProviderFailure(503, '<html>upstream failed</html>').reason, 'UPSTREAM');
});

 test('有界构图修复接收真实诊断，第二次合法稿才可发布', async () => {
  const invalid = { ...intervalNote, title: '' };
  const harness = taskHarness(true, undefined, true, invalid, intervalNote);
  await harness.run();
  assert.deepEqual(harness.events, ['knowledge_note_design', 'knowledge_note_design', 'render', 'publish']);
  assert.match(harness.prompts[1]!, /title/);
  assert.match(harness.prompts[1]!, /内容结构/);
 });
