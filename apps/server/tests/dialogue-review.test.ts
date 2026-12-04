import assert from 'node:assert/strict';
import test from 'node:test';
import { MockLanguageModelV2, convertArrayToReadableStream } from 'ai/test';
import { nextAgentStep, type AgentStep } from '../src/lib/model';
import { DialogueReview, dialogueReviewTools, reviewedLearning } from '../src/agent/dialogue-review';
import { ReplyTranscript } from '../src/agent/reply-transcript';
import { deferAnswerJudgment } from '../src/agent/answer-clarification';
import { nativeToolSet } from '../src/agent/tools';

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

test('简短复核直接理解普通键盘数学，不要求转成算验语法且不重写正文',async()=>{
  const verdict={verdict:'approved',studentVerdict:'correct',finding:'x1<x2<0，因此x1*x2>0，作差符号成立。',approveLearning:true};
  let visible='';
  const result=await nextAgentStep({model:modelFor(verdict),system:'只核对结论',messages:[{role:'user',content:'x1<x2<0，(x2-x1)*(1+6/(x1*x2))>0'}],
    tools:dialogueReviewTools(),purpose:'math_review',forceRespond:true,reviewOnly:true,onText:async d=>{visible+=d;}});
  assert.equal(result.kind,'review');
  assert.equal(visible,'','内部判断不能变成第二份公开正文');
  if(result.kind==='review')assert.equal(reviewedLearning(pass,result.review),pass.learning);
});

test('复核缺失/不确定/有错误都不授予掌握，且原回复不被变成错误或删除',()=>{
  for(const review of [undefined, {verdict:'uncertain' as const,studentVerdict:'uncertain' as const,finding:'缺少条件',approveLearning:false},
    {verdict:'corrected' as const,studentVerdict:'incorrect' as const,finding:'符号反了',approveLearning:false,correction:'两个负数相乘为正。'}]){
    assert.equal(reviewedLearning(pass,review),undefined);
    assert.equal(pass.text,'证明成立。');
  }
  assert.equal(reviewedLearning(pass,{verdict:'approved',studentVerdict:'incorrect',finding:'学生错答',approveLearning:true}),undefined);
  assert.equal(DialogueReview.safeParse({verdict:'corrected',studentVerdict:'incorrect',finding:'错误',approveLearning:true}).success,false);
});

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

test('当前验证题的逐项评价可由简短复核明确提交，不依赖主回复重复填写节点',()=>{
  const draft={...pass,learning:undefined};
  const assessment={checkId:'c',evaluation:'pass' as const,criteriaResults:pass.learning!.action==='update' && pass.learning!.check?.action==='evaluate' ? pass.learning!.check.criteriaResults : []};
  const review={verdict:'approved' as const,studentVerdict:'correct' as const,finding:'依据充分',approveLearning:true,assessment};
  const update=reviewedLearning(draft,review,{id:'route',version:3,currentCheck:{id:'c'}});
  assert.equal(update?.action,'update');
  if(update?.action==='update'){assert.equal(update.expectedVersion,3);assert.equal(update.check?.action,'evaluate');}
  assert.equal(reviewedLearning(draft,review,{id:'route',version:3,currentCheck:{id:'foreign'}}),undefined);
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
