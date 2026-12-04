import assert from 'node:assert/strict';
import test from 'node:test';
import { MockLanguageModelV2, convertArrayToReadableStream } from 'ai/test';
import { checkMath, inspectStudentMath } from '../src/agent/math-check';
import { canUseExactMathStream, createMathReviewGate, learningFacts, mathDraftTools, mathDraftSystem, mathStreamTools, mathReviewTools, mathReviewSystem, needsMathReview, validateReviewedLearning } from '../src/agent/math-review';
import { nextAgentStep } from '../src/lib/model';
import { nativeToolSet } from '../src/agent/tools';
import { assembleSystem } from '../src/agent/context';

const wrong = '代入后是1+n=5，所以我算n=3，解析式是x+3/x。先停在第一问。';
const review = { studentVerdict: 'incorrect', studentQuote: '1+n=5，所以我算n=3', finding: '列式正确，代回n=3时左边为4，不能等于5。',
  checks: [{ left: '1+n', right: '5', bindings: { n: '3' }, equal: false }] };

test('真实复核装配不混入主对话规划要求，数学规则/教学策略/权限仍装入SDK',async()=>{
  const policy={subjectId:'s',subjectRevisionId:'r',subjectConfirmed:true,stage:'guiding',answerPermission:false,allowSolution:false,allowedTools:['readLearningContext','createLesson'],focus:{}};
  const frame={kind:'chat' as const,goals:[],planned:false,guidanceFirst:true};
  const system=mathReviewSystem(await assembleSystem(policy,frame,true));
  assert.doesNotMatch(system,/本步直接调用respond.*随后plan|planTurn.learningIntent=start|本次负责教学对话/);
  assert.match(system,/Luma 伴学教学策略/);assert.match(system,/完整解析|答案权限/);assert.match(system,/mathReview/);
  assert.match(system,/优先高中课内常用、前置知识少/);
  assert.match(system,/数学正确但无说明地换法/);
  const model=modelFor({mathReview:review,disposition:'wait_user',content:[{type:'paragraph',text:'把3代回原式试试。'}]});
  const gate=createMathReviewGate(wrong);
  const result=await nextAgentStep({model,system,tools:mathReviewTools(),messages:[{role:'user',content:wrong}],purpose:'math_review',forceRespond:true,respondGate:gate.validate});
  assert.equal(result.kind,'respond');assert.deepEqual(model.doStreamCalls[0]!.tools!.map(t=>t.name),['respond']);
});

test('私有候选省略重复过程说明，复核仍独立核验并保留真正公开流与业务字段', async () => {
  const baseSystem = '保留教学权限与学生当前焦点。';
  const input = { disposition: 'wait_user', content: [{ type: 'paragraph', text: '把3代回原式，看看等式是否成立。' }],
    plan: { learningIntent: 'none', goals: [], memories: [], contentProfileId: 'math' } };
  const draftModel = modelFor(input);
  const draft = await nextAgentStep({ model: draftModel, system: mathDraftSystem(baseSystem), tools: mathDraftTools(nativeToolSet(true)),
    messages: [{ role: 'user', content: wrong }], purpose: 'agent' });
  assert.equal(draft.kind, 'respond');
  if (draft.kind === 'respond') { assert.equal(draft.reasoningSummary, undefined); assert.deepEqual(draft.plan, input.plan); }
  const draftSchema = draftModel.doStreamCalls[0]!.tools!.find((t) => t.name === 'respond')! as { inputSchema: { properties: Record<string, unknown> } };
  assert.equal('reasoningSummary' in draftSchema.inputSchema.properties, false);
  assert.ok(draftModel.doStreamCalls[0]!.tools!.some((t) => t.name === 'planTurn'));
  let visible = '', summary = '';
  const reviewedModel = modelFor({ mathReview: review, reasoningSummary: '解方程所得的数应满足原方程。', ...input });
  const gate = createMathReviewGate(wrong);
  const reviewed = await nextAgentStep({ model: reviewedModel, system: mathReviewSystem(baseSystem), tools: mathReviewTools(),
    messages: [{ role: 'user', content: wrong }], purpose: 'math_review', respondGate: gate.validate,
    onText: async (delta) => { visible += delta; }, onThinkingSummary: async (delta) => { summary += delta; } });
  assert.equal(reviewed.kind, 'respond'); assert.equal(gate.record?.studentVerdict, 'incorrect');
  assert.equal(visible, input.content[0]!.text); assert.equal(summary, '解方程所得的数应满足原方程。');
  const reviewSchema = reviewedModel.doStreamCalls[0]!.tools!.find((t) => t.name === 'respond')! as { inputSchema: { properties: Record<string, unknown> } };
  assert.equal('reasoningSummary' in reviewSchema.inputSchema.properties, true);
  const reviewSystem = reviewedModel.doStreamCalls[0]!.prompt.filter((m) => m.role === 'system').map((m) => m.content).join('');
  assert.equal(reviewSystem.includes('本次为尚未公开的教学候选'), false);
});
function modelFor(input: unknown, finishReason: 'tool-calls' | 'length' = 'tool-calls') {
  const json = JSON.stringify(input);
  return new MockLanguageModelV2({ doStream: async () => ({ stream: convertArrayToReadableStream([
    { type: 'stream-start', warnings: [] },
    { type: 'tool-input-start', id: 'r', toolName: 'respond' },
    ...[...json].map((delta) => ({ type: 'tool-input-delta' as const, id: 'r', delta })),
    { type: 'tool-input-end', id: 'r' },
    { type: 'tool-call', toolCallId: 'r', toolName: 'respond', input: json },
    { type: 'finish', finishReason, usage: { inputTokens: 40, outputTokens: 80, totalTokens: 120 } },
  ]) }) });
}

test('不等式不能伪装成等式验算，失败保留原工具参数供有限修正；首问提示无需解后问',async()=>{
  const text='已知a>0,b>0,a+b=4，先看ab最大值。';
  const input={mathReview:{studentVerdict:'not_an_answer',studentQuote:'',finding:'先利用平方非负观察乘积。',
    checks:[{left:'(a-b)^2>=0',right:'0',equal:true}]},disposition:'wait_user',content:[{type:'paragraph',text:'先展开(a-b)²看看。'}]};
  const gate=createMathReviewGate(text);let visible='';
  const result=await nextAgentStep({model:modelFor(input),system:mathReviewSystem('test'),tools:mathReviewTools(),messages:[{role:'user',content:text}],purpose:'math_review',respondGate:gate.validate,onText:async(delta)=>{visible+=delta;}});
  assert.equal(result.kind,'issue');assert.equal(visible,'');
  if(result.kind==='issue'){assert.equal(result.code,'PROTOCOL_MATH_REVIEW');assert.match(result.message,/left=.*a-b/);assert.deepEqual(result.rejectedCalls?.[0]?.input,input);}
  const fixed={...input,mathReview:{...input.mathReview,checks:[]}};
  const accepted=await nextAgentStep({model:modelFor(fixed),system:mathReviewSystem('test'),tools:mathReviewTools(),messages:[{role:'user',content:text}],purpose:'math_review',respondGate:createMathReviewGate(text).validate});
  assert.equal(accepted.kind,'respond');
  const wrongSecondQuestion=createMathReviewGate(text);
  assert.equal(wrongSecondQuestion.validate(JSON.stringify({mathReview:{...fixed.mathReview,checks:[{left:'3/(4/3)+4/(8/3)',right:'9/4',equal:true}]}}),true).ok,false);
});

test('精确有理数运算、负号幂与定义域，拒绝代码和未支持算式，不把unsupported当通过', () => {
  for (const check of [
    { left: '0.1+0.2', right: '0.3', equal: true },
    { left: '-2^2', right: '-4', equal: true },
    { left: '(-2)^2', right: '4', equal: true },
    { left: '2^-3', right: '1/8', equal: true },
    { left: '1+n', right: '5', bindings: { n: '3' }, equal: false },
    { left: '1+n', right: '5', bindings: { n: '4' }, equal: true },
    { left: '1/3+1/6', right: '1/2', equal: true },
    { left: '9007199254740993-9007199254740992', right: '1', equal: true },
  ]) assert.equal(checkMath(check).matches, true, JSON.stringify(check));
  for (const left of ['1/0', '0^0', 'process.exit()', 'x.__proto__', '2x', 'sin(0)', '2^99999', '('.repeat(300), 'x']) {
    assert.equal(checkMath({ left, right: '0', equal: true }).supported, false, left);
  }
  assert.equal(checkMath({ left: '5-1', right: '3', equal: true }).matches, false);
});

test('单变量有理式恒等校验不以有限采样冒充证明，保留定义域限制', () => {
  assert.equal(checkMath({ left: '-x+4/(-x)', right: '-(x+4/x)', equal: true, mode: 'identity' }).matches, true);
  assert.equal(checkMath({ left: '(x^2+4)/x', right: 'x+4/x', equal: true, mode: 'identity' }).matches, true);
  assert.equal(checkMath({ left: '-x+4/(-x)', right: 'x+4/x', equal: true, mode: 'identity' }).matches, false);
  assert.equal(checkMath({ left: 'x*(x-1)*(x+1)', right: '0', equal: true, mode: 'identity' }).matches, false);
  assert.equal(checkMath({ left: '-1+4/(-1)', right: '-5', equal: true, mode: 'identity' }).supported, false);
  assert.equal(checkMath({ left: 'x/x', right: '1', equal: true, mode: 'identity' }).scope, 'where_both_defined');
  assert.equal(checkMath({ left: 'x/(x-x)', right: '1', equal: true, mode: 'identity' }).supported, false);
  assert.equal(checkMath({ left: 'x+y', right: 'y+x', equal: true, mode: 'identity' }).matches, true);
});

test('精确支持有理平方根及有界多变量恒等式，不用近似或有限试数放行',()=>{
  for(const expression of ['sqrt(4)','(4)^0.5','4^(1/2)','sqrt(4/9)*3'])assert.equal(checkMath({left:expression,right:'2',equal:true}).matches,true,expression);
  for(const expression of ['sqrt(-4)','sqrt(2)','sqrt(0)^-1','sin(4)','sqrt(4).__proto__'])assert.equal(checkMath({left:expression,right:'2',equal:true}).supported,false,expression);
  assert.equal(checkMath({left:'4^(-1/2)',right:'1/2',equal:true}).matches,true);
  assert.ok(inspectStudentMath('2√9=6').every(c=>c.actualEqual));
  assert.ok(inspectStudentMath('2√9=5').some(c=>!c.actualEqual));
  assert.equal(checkMath({left:'(1/a+4/b)*(a+b)',right:'5+b/a+4*a/b',mode:'identity',equal:true}).matches,true);
  assert.equal(checkMath({left:'(b/a)*(4*a/b)',right:'1',mode:'identity',equal:true}).matches,false);
  assert.equal(checkMath({left:'(b/a)*(4*a/b)',right:'4',mode:'identity',equal:true}).matches,true);
  for(let n=1;n<=5;n++){
    assert.equal(checkMath({left:`(x+${n}*y)^2`,right:`x^2+${2*n}*x*y+${n*n}*y^2`,mode:'identity',equal:true}).matches,true);
    assert.equal(checkMath({left:`(x+${n}*y)^2`,right:`x^2+${2*n+1}*x*y+${n*n}*y^2`,mode:'identity',equal:true}).matches,false);
  }
  assert.equal(checkMath({left:'a+b+c+d+e',right:'e+d+c+b+a',mode:'identity',equal:true}).supported,false);
});

test('仅强制respond的复核兼容原始JSON真实流，仍先过核验头且拒绝缺失核验/普通文本/截断',async()=>{
  const input={mathReview:review,learningFocusNodeId:'node',disposition:'wait_user',content:[{type:'paragraph',text:'代回原方程核对一下。'}]};
  function textModel(raw:string,finishReason:'stop'|'length'='stop'){
    return new MockLanguageModelV2({doStream:async()=>({stream:convertArrayToReadableStream([
      {type:'text-start' as const,id:'review'},
      ...[...raw].map(delta=>({type:'text-delta' as const,id:'review',delta})),
      {type:'text-end' as const,id:'review'},
      {type:'finish',finishReason,usage:{inputTokens:10,outputTokens:20,totalTokens:30}},
    ])})});
  }
  let visible='';const model=textModel(JSON.stringify(input));
  const result=await nextAgentStep({model,system:'test',tools:mathReviewTools(true),messages:[{role:'user',content:wrong}],purpose:'math_review',forceRespond:true,requireLearningFocus:true,respondGate:createMathReviewGate(wrong).validate,onText:async(delta)=>{visible+=delta;}});
  assert.equal(result.kind,'respond');assert.equal(visible,input.content[0]!.text);assert.equal(model.doStreamCalls.length,1);
  if(result.kind==='respond')assert.equal(result.learningFocusNodeId,'node');
  for(const raw of ['这是普通回答',JSON.stringify({...input,mathReview:undefined}),'```json\n'+JSON.stringify(input)+'\n```']){
    let leaked='';const rejected=await nextAgentStep({model:textModel(raw),system:'test',tools:mathReviewTools(),messages:[],purpose:'math_review',forceRespond:true,respondGate:createMathReviewGate(wrong).validate,onText:async d=>{leaked+=d;}});
    assert.equal(rejected.kind,'issue');assert.equal(leaked,'');
  }
  const notForced=await nextAgentStep({model:textModel(JSON.stringify(input)),system:'test',tools:mathReviewTools(),messages:[],purpose:'math_review',respondGate:createMathReviewGate(wrong).validate});
  assert.equal(notForced.kind,'issue');
  const business=await nextAgentStep({model:textModel(JSON.stringify(input)),system:'test',tools:nativeToolSet(),messages:[],purpose:'agent',forceRespond:true,respondGate:createMathReviewGate(wrong).validate});
  assert.equal(business.kind,'issue');
  const truncated=await nextAgentStep({model:textModel(JSON.stringify(input),'length'),system:'test',tools:mathReviewTools(),messages:[],purpose:'math_review',forceRespond:true,respondGate:createMathReviewGate(wrong).validate});
  assert.equal(truncated.kind,'issue');
});

test('核验中的数字系数可明确转为乘法，仍精确拒绝错式和有歧义的隐式分母',()=>{
  const header=(left:string,right:string)=>JSON.stringify({mathReview:{studentVerdict:'not_an_answer',studentQuote:'',finding:'平方恒等式。',checks:[{left,right,equal:true,mode:'identity'}]}});
  const gate=createMathReviewGate('请说明平方关系');
  assert.equal(gate.validate(header('4-a*(4-a)','a^2-4a+4'),true).ok,true);
  assert.equal(gate.record?.checks[0]?.right,'a^2-4*a+4');
  assert.equal(createMathReviewGate('').validate(header('4-a*(4-a)','a^2-3a+4'),true).ok,false);
  for(const right of ['1/2a','sin(a)','ab','4a.__proto__'])assert.equal(createMathReviewGate('').validate(header('a',right),true).ok,false,right);
});

test('原文中提取代入矛盾，并支持换数、负号和分数，不做n=4专用补丁', () => {
  const result = inspectStudentMath(wrong);
  assert.ok(result.some((r) => r.equation === '1+n=5' && r.actualEqual === false && r.leftValue === '4'));
  for (const text of ['2+a=9，所以a=6。', '3-b=7，我算b=4。', 't/2=3/4，所以t=1/2。']) {
    assert.ok(inspectStudentMath(text).some((r) => !r.actualEqual), text);
  }
  assert.ok(inspectStudentMath('1+n=5，所以n=4。').every((r) => r.actualEqual));
});

test('保守选择批改：中文证明、首轮直接给错答均复核；精确控制短语可直流，追加作答不能绕过', () => {
  assert.equal(needsMathReview('因为函数关于原点对称，我认为左右端点对应。', false, true, 'math'), true);
  assert.equal(needsMathReview('1+n=5，所以n=3，对吗？', true, true), true);
  assert.equal(needsMathReview('懂了', false, true), true); // may introduce a new verification problem, whose validity must be reviewed
  assert.equal(needsMathReview('懂了，2+2=5', false, true), true);
  assert.equal(needsMathReview('我没有思路', true, true), false);
  assert.equal(needsMathReview(wrong, false, false), false);
});

test('核验头逐字证据、计算和字段顺序任一无效时不放行公开流', async () => {
  for (const header of [
    { ...review, checks: [{ left: '1+n', right: '5', bindings: { n: '3' }, equal: true }] },
    { ...review, checks: [{ left: '1/0', right: '0', equal: true }] },
    { ...review, studentQuote: '学生没有说过的内容' },
    { ...review, checks: [] },
    { ...review, checks: [{ left: '1+1', right: '2', equal: true }] },
  ]) {
    let visible = '';
    const gate = createMathReviewGate(wrong);
    const step = await nextAgentStep({ model: modelFor({ mathReview: header, reasoningSummary: '不应展示', disposition: 'wait_user', content: [{ type: 'paragraph', text: '你算对了。' }] }),
      system: 'isolated', messages: [{ role: 'user', content: wrong }], tools: mathReviewTools(), purpose: 'test', respondGate: gate.validate,
      onText: async (s) => { visible += s; }, onThinkingSummary: async (s) => { visible += s; } });
    assert.equal(step.kind, 'issue'); assert.equal(visible, '');
  }
  let visible = '';
  const gate = createMathReviewGate(wrong);
  const step = await nextAgentStep({ model: modelFor({ reasoningSummary: '错误排序', mathReview: review, disposition: 'wait_user', content: [{ type: 'paragraph', text: '不应展示' }] }),
    system: 'isolated', messages: [{ role: 'user', content: wrong }], tools: mathReviewTools(), purpose: 'test', respondGate: gate.validate, onText: async (s) => { visible += s; } });
  assert.equal(step.kind, 'issue'); assert.equal(visible, '');
});

test('核验头通过后，修正回复仍按真实SDK增量输出；内部结论不进入公开文本', async () => {
  let visible = '', summary = '', chunks = 0;
  const gate = createMathReviewGate(wrong);
  const text = '方程列得对。把你算出的值代回去，左边等于几？';
  const step = await nextAgentStep({ model: modelFor({ mathReview: review, reasoningSummary: '等式两边应当相等，可以通过代入检验。', disposition: 'wait_user', content: [{ type: 'paragraph', text }] }),
    system: 'isolated', messages: [{ role: 'user', content: wrong }], tools: mathReviewTools(), purpose: 'test', respondGate: gate.validate,
    onText: async (s) => { assert.ok(gate.record); visible += s; chunks++; }, onThinkingSummary: async (s) => { summary += s; } });
  assert.equal(step.kind, 'respond'); assert.equal(visible, text); assert.ok(chunks > 5); assert.ok(summary);
  assert.ok(!visible.includes('studentVerdict')); assert.equal(gate.record?.studentVerdict, 'incorrect');
});

test('依据不足/错答不能保存通过评价，复核失败或协议截断不能退回未审草稿', async () => {
  const pass = { kind: 'respond', disposition: 'wait_user', text: '已掌握', refs: [], learning: { action: 'update', check: { action: 'evaluate', evaluation: 'pass' } } } as any;
  assert.equal(validateReviewedLearning(undefined, pass), false);
  assert.equal(validateReviewedLearning(review as any, pass), false);
  assert.equal(validateReviewedLearning({ ...review, studentVerdict: 'uncertain' } as any, pass), false);
  assert.equal(validateReviewedLearning({ ...review, studentVerdict: 'correct' } as any, pass), true);
  const gate = createMathReviewGate(wrong);
  const step = await nextAgentStep({ model: modelFor({ mathReview: review, disposition: 'wait_user', content: [{ type: 'paragraph', text: '保留作答，不判掌握。' }] }, 'length'),
    system: 'isolated', messages: [{ role: 'user', content: wrong }], tools: mathReviewTools(), purpose: 'test', respondGate: gate.validate });
  assert.equal(step.kind, 'issue');
});


test('短算式只在完整可计算且无正式学习/材料焦点时减少一次生成，不用关键词放行复杂题', () => {
  for (const text of ['1+n=5，所以n=3，对吗？', 'n=4，1+n=5。', '2+a=9，所以a=6，对吗？', '1/3+1/6=1/2，对吗？']) {
    assert.equal(canUseExactMathStream(text, {}), true, text);
  }
  for (const text of ['m=2，因为定义域关于原点对称，1+n=5，所以n=3。', '老师说1+n=5，n=3不对。', '“1+3=5”错在哪？', 'x/x=1，所以定义域是全体实数。', 'x+y=3，所以x=1。', 'n=3，但n=4也行，1+n=5。', '1/0=0']) {
    assert.equal(canUseExactMathStream(text, {}), false, text);
  }
  for (const facts of [{ learningRoute: { status: 'active' } }, { focused: { exercise: 'x' } }, { confirmedProcesses: [{}] }, { readback: {} }]) {
    assert.equal(canUseExactMathStream('1+3=5', facts), false);
  }
  assert.equal(canUseExactMathStream('1+3=5', {}, true), false);
  assert.equal(learningFacts({ role: 'user', content: [{ type: 'text', text: '{}' }] }), null);
});

test('一次生成先执行程序算验，自动保存全部观察，不能把矛盾作答判对', async () => {
  const student = '1+n=5，所以n=3，对吗？';
  const checks = [{ left: '1+n', right: '5', bindings: { n: '3' }, equal: false }, { left: 'n', right: '3', bindings: { n: '3' }, equal: true }];
  for (const header of [{ ...review, studentQuote: student, checks: [{ left: '1+3', right: '5', equal: true }] }, { ...review, studentQuote: student, studentVerdict: 'correct', checks }]) {
    let visible = '';
    const gate = createMathReviewGate(student, { coverAll: true });
    const step = await nextAgentStep({ model: modelFor({ mathReview: header, disposition: 'wait_user', content: [{ type: 'paragraph', text: '不应展示' }] }),
      system: 'isolated', messages: [{ role: 'user', content: student }], tools: mathStreamTools({}), purpose: 'test', respondGate: gate.validate,
      onText: async (s) => { visible += s; } });
    assert.equal(step.kind, 'issue'); assert.equal(visible, '');
  }
  let chunks = 0, visible = '';
  const gate = createMathReviewGate(student, { coverAll: true });
  const step = await nextAgentStep({ model: modelFor({ mathReview: { ...review, studentQuote: student, checks }, disposition: 'wait_user', content: [{ type: 'paragraph', text: '列式对了。先把3代回去，等式两边相等吗？' }], plan: { contentProfileId: 'math', learningIntent: 'none', goals: [], memories: [] } }),
    system: 'isolated', messages: [{ role: 'user', content: student }], tools: mathStreamTools({}), purpose: 'test', respondGate: gate.validate,
    onText: async (s) => { assert.ok(gate.record); chunks++; visible += s; } });
  assert.equal(step.kind, 'respond'); assert.ok(chunks > 5); assert.match(visible, /代回/);
  assert.equal(gate.record?.studentVerdict, 'incorrect');
});


test('程序已算完的观察不要求模型重复提交，避免无价值重试，审计仍覆盖所有等式', async () => {
  const student = '1+n=5，所以n=3，对吗？';
  const gate = createMathReviewGate(student, { coverAll: true });
  const step = await nextAgentStep({ model: modelFor({ mathReview: { ...review, studentQuote: student, checks: [] }, disposition: 'wait_user', content: [{ type: 'paragraph', text: '代回你得到的值，两边相等吗？' }] }),
    system: 'isolated', messages: [{ role: 'user', content: wrong }], tools: mathStreamTools({}), purpose: 'test', respondGate: gate.validate });
  assert.equal(step.kind, 'respond', JSON.stringify(step));
  assert.ok(gate.record?.checks.some((c) => c.left === '1+n' && c.equal === false));
  assert.ok(gate.record?.checks.some((c) => c.left === 'n' && c.equal === true));
});

test('遗漏mode但可精确证明的符号恒等式自动补identity并保留原始头一致性，非恒等/绑定/显式value不被改判', () => {
  const header = { studentVerdict: 'not_an_answer', studentQuote: '', finding: '等式同减性质', checks: [{ left: '(3+n)-2', right: '1+n', equal: true }] };
  const gate = createMathReviewGate('为什么减2也成立');
  const raw = JSON.stringify({ mathReview: header, disposition: 'wait_user', content: [{ type: 'paragraph', text: '两边同减等式仍成立。' }] });
  assert.equal(gate.validate(raw).ok, true); assert.equal(gate.validate(raw, true).ok, true);
  assert.equal(gate.record?.checks[0]?.mode, 'identity');
  for (const check of [
    { left: 'n+1', right: '5', equal: true }, { left: 'n+1', right: '5', equal: false },
    { left: 'n/n', right: '1', equal: true, bindings: { n: '0' } },
    { left: '(3+n)-2', right: '1+n', equal: true, mode: 'value' },
    { left: 'n/(n-n)', right: '1', equal: true },
  ]) {
    const rejected = createMathReviewGate('只讨论等式');
    assert.equal(rejected.validate(JSON.stringify({ mathReview: { ...header, checks: [check] } })).ok, false, JSON.stringify(check));
  }
});

test('首轮方向提示也可能新编计算/例子，不能因为学生没交答案就跳过核验', () => {
  for (const text of ['请解释这个函数的走势，先不做完整证明', '帮我比较闭区间上的两个端点', '请一步步带我弄懂定义域和值域']) {
    assert.equal(needsMathReview(text, true, true, 'math'), true);
  }
  assert.equal(needsMathReview('请解释互斥与独立', true, true, 'unconfigured'), false);
});
