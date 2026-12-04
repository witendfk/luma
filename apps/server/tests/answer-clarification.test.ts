import assert from 'node:assert/strict';
import test from 'node:test';
import { MockLanguageModelV2, convertArrayToReadableStream } from 'ai/test';
import { nextAgentStep, type AgentStep } from '../src/lib/model';
import { ReplyTranscript } from '../src/agent/reply-transcript';
import { deferAnswerJudgment } from '../src/agent/answer-clarification';
import { nativeToolSet } from '../src/agent/tools';
import { readUnderstanding, partialClarificationQuestion, normalizeUnderstanding } from '../src/agent/answer-clarification';
import { learningReplyText } from '../src/agent/learning-reply';

function modelFor(input: unknown, finishReason: 'tool-calls' | 'length' = 'tool-calls') {
  const raw = JSON.stringify(input);
  return new MockLanguageModelV2({ doStream: async () => ({ stream: convertArrayToReadableStream([
    { type: 'stream-start', warnings: [] },
    { type: 'tool-input-start', id: 'r', toolName: 'respond' },
    ...[...raw].map(delta => ({ type: 'tool-input-delta' as const, id: 'r', delta })),
    { type: 'tool-input-end', id: 'r' },
    { type: 'tool-call', toolCallId: 'r', toolName: 'respond', input: raw },
    { type: 'finish', finishReason, usage: { inputTokens: 20, outputTokens: 30, totalTokens: 50 } },
  ]) }) });
}
const pass: Extract<AgentStep, {kind:'respond'}> = {kind:'respond',disposition:'wait_user',text:'证明成立。',refs:[],learning:{action:'update',routeId:'r',expectedVersion:1,
  check:{action:'evaluate',checkId:'c',evaluation:'pass',criteriaResults:[{criterionId:'sign',met:true,evidenceType:'reasoning',quote:'两个负数相乘为正',feedback:'符号判断成立'}]}}};

test('已显示正文在协议失败、重试和追加更正后原样保留',async()=>{
  const transcript=new ReplyTranscript();transcript.startAttempt();let visible='';
  const result=await nextAgentStep({model:modelFor({disposition:'wait_user',content:[{type:'paragraph',text:'先保留这段过程。'}]}, 'length'),
    system:'test',messages:[{role:'user',content:'请解释'}],tools:nativeToolSet(),purpose:'test',onText:async d=>{visible+=transcript.append(d);},onReset:async()=>transcript.startAttempt()});
  assert.equal(result.kind,'issue');assert.equal(visible,'先保留这段过程。');assert.equal(transcript.text,visible);
  transcript.startAttempt();visible+=transcript.append('继续核对符号。');
  visible+=transcript.correction('原式分母也要代入负号。');
  assert.equal(transcript.text,visible);assert.ok(visible.startsWith('先保留这段过程。'));
  assert.ok(visible.includes('继续核对符号。'));assert.ok(visible.endsWith('原式分母也要代入负号。'));
});

test('理解不清的作答转为正常追问，不判分、不推进节点，原式按文本保留',async()=>{
  const input={disposition:'finish',content:[{type:'paragraph',text:'这里有两种可能的读法。'}],
    clarification:{reason:'answer_ambiguous',quote:'6/x1*x2',question:'你指的是(6/x1)*x2，还是6/(x1*x2)？'},learning:pass.learning};
  const result=await nextAgentStep({model:modelFor(input),system:'test',messages:[{role:'user',content:'6/x1*x2'}],tools:nativeToolSet(),purpose:'test'});
  assert.equal(result.kind,'respond');
  if(result.kind==='respond'){
    const deferred=deferAnswerJudgment(result);
    assert.equal(deferred.disposition,'wait_user');assert.equal(deferred.learning,undefined);
    assert.ok(deferred.text.includes(input.clarification.question));
  }
  assert.equal(deferAnswerJudgment(pass),pass,'清晰作答不被无端要求重写');
});

test('完整自然语言回复不因没调用respond而失败，也不伪造判分元数据',async()=>{
  const text='你这里的6/x1*x2，分母是x1还是x1乘x2？';
  const model=new MockLanguageModelV2({doStream:async()=>({stream:convertArrayToReadableStream([
    {type:'text-start',id:'t'},{type:'text-delta',id:'t',delta:text},{type:'text-end',id:'t'},
    {type:'finish',finishReason:'stop',usage:{inputTokens:20,outputTokens:20,totalTokens:40}},
  ])})});
  let visible='';
  const result=await nextAgentStep({model,system:'test',messages:[{role:'user',content:'我的表达可能有歧义'}],tools:nativeToolSet(),purpose:'agent',requirePlan:true,onText:async d=>{visible+=d;}});
  assert.equal(result.kind,'respond');assert.equal(visible,text);
  if(result.kind==='respond'){assert.equal(result.metadataIncomplete,true);assert.equal(result.learning,undefined);assert.equal(result.plan,undefined);}
});

test('拿不准先只输出确认问题，忽略同次误写的答案与评分，不先判后问',async()=>{
  const question='你指的是(6/x1)*x2，还是6/(x1*x2)？';let visible='';
  const result=await nextAgentStep({model:modelFor({understanding:{status:'needs_clarification',reason:'answer_ambiguous',quote:'6/x1*x2',question},
    disposition:'finish',content:[{type:'paragraph',text:'你的计算是正确的。'}],learning:pass.learning}),
    system:'先理解',messages:[{role:'user',content:'6/x1*x2'}],tools:nativeToolSet(),purpose:'agent',understandBeforeReply:true,onText:async d=>{visible+=d;}});
  assert.equal(result.kind,'respond');assert.equal(visible,question);assert.doesNotMatch(visible,/正确/);
  if(result.kind==='respond'){assert.equal(result.text,question);assert.equal(result.disposition,'wait_user');assert.equal(result.learning,undefined);}
});

test('理解元数据允许顶层乱序，嵌套字段与字符串中的伪字段不得被采用', () => {
  assert.equal(readUnderstanding('{"content":[{"type":"paragraph","text":"说明"}],"understanding":{"status":"clear"}}')?.status, 'clear');
  assert.equal(readUnderstanding('{"refs":{"understanding":{"status":"clear"}}}'), undefined);
  assert.equal(readUnderstanding(JSON.stringify({ content: [{ type:'paragraph', text: '"understanding":{"status":"clear"}' }] })), undefined);
  assert.equal(partialClarificationQuestion('{"understanding":{"status":"needs_clarification","reason":"answer_ambiguous","quote":"两个量","question":"你相乘的两个量分别是'), '你相乘的两个量分别是');
  assert.equal(normalizeUnderstanding({reason:'answer_ambiguous',quote:'两个量',question:'具体是哪两个量？'})?.status,'needs_clarification');
  assert.equal(normalizeUnderstanding({question:'不完整元数据'}),undefined);
});

test('澄清问题在字符串结束前持续输出，绝不等待整份回复或显示误判正文', async () => {
  let release!: () => void, first!: () => void;
  const mayFinish = new Promise<void>(resolve => { release = resolve; });
  const gotFirst = new Promise<void>(resolve => { first = resolve; });
  const prefix = '{"replyIntent":"guidance","understanding":{"status":"needs_clarification","reason":"answer_ambiguous","quote":"两个量","question":"你相乘的两个量';
  const suffix = '分别是什么？"},"disposition":"wait_user","content":[{"type":"paragraph","text":"误判：正确。"}]}';
  const model = new MockLanguageModelV2({ doStream: async () => ({ stream: new ReadableStream({
    start(controller) {
      controller.enqueue({ type:'tool-input-start', id:'r', toolName:'respond' });
      controller.enqueue({ type:'tool-input-delta', id:'r', delta:prefix });
      void mayFinish.then(() => {
        controller.enqueue({ type:'tool-input-delta', id:'r', delta:suffix });
        controller.enqueue({ type:'tool-input-end', id:'r' });
        controller.enqueue({ type:'tool-call', toolCallId:'r', toolName:'respond', input:prefix+suffix });
        controller.enqueue({ type:'finish', finishReason:'tool-calls', usage:{ inputTokens:20, outputTokens:30, totalTokens:50 } });
        controller.close();
      });
    },
  }) }) });
  let visible = '';
  const pending = nextAgentStep({ model, system:'先理解', messages:[{ role:'user', content:'两个量相乘得到3' }],
    tools:nativeToolSet(), purpose:'agent', understandBeforeReply:true, onText:async delta => { visible += delta; first(); } });
  await gotFirst;
  assert.equal(visible, '你相乘的两个量');
  release();
  const result = await pending;
  assert.equal(result.kind, 'respond'); assert.equal(visible, '你相乘的两个量分别是什么？');
  assert.doesNotMatch(visible, /误判|正确/); assert.equal(model.doStreamCalls.length, 1);
});

test('新验证题只由已保存候选追加；失败保留原正文，不引入孤立题目', () => {
  const update = { action:'update' as const, routeId:'r', expectedVersion:1,
    check:{ action:'issue' as const, nodeId:'n', prompt:'请说明新的变化率关系。', taskKind:'explanation' as const,
      criteria:[{ id:'reason', description:'能说明变化率关系', requiresIndependent:true }] } };
  assert.equal(learningReplyText('继续练习。', undefined), '继续练习。');
  assert.equal(learningReplyText('继续练习。', update), '继续练习。\n\n请说明新的变化率关系。');
  assert.equal(learningReplyText('请说明新的变化率关系。', update), update.check.prompt);
});

test('同次调用先返回正文再返回respond时，不重复公开正文且保留结构化元数据', async () => {
  const text = '先看 $x_1$。\n\nformula: x_1=1';
  const input = JSON.stringify({understanding:{status:'clear'},replyIntent:'assessment',disposition:'wait_user',
    content:[{type:'paragraph',text:'先看 $x_1$。'},{type:'formula',text:'x_1=1'}],assistance:'none'});
  const model = new MockLanguageModelV2({doStream:async()=>({stream:convertArrayToReadableStream([
    {type:'text-start',id:'t'},{type:'text-delta',id:'t',delta:text},{type:'text-end',id:'t'},
    {type:'tool-input-start',id:'r',toolName:'respond'},{type:'tool-input-delta',id:'r',delta:input},
    {type:'tool-input-end',id:'r'},{type:'tool-call',toolCallId:'r',toolName:'respond',input},
    {type:'finish',finishReason:'tool-calls',usage:{inputTokens:10,outputTokens:20,totalTokens:30}},
  ])})});
  let visible='';const result=await nextAgentStep({model,system:'test',messages:[{role:'user',content:'核对这一步'}],
    tools:nativeToolSet(),purpose:'agent',onText:async delta=>{visible+=delta;}});
  assert.equal(visible,text);assert.equal(result.kind,'respond');
  if(result.kind==='respond'){assert.equal(result.text,text);assert.equal(result.assistance,'none');}
});
