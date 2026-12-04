import { z } from 'zod';
import { tool, type ToolSet } from 'ai';
import { respondSchema, turnPlanSchema } from './tools';
import { checkMath, inspectStudentMath, mathNotation } from './math-check';
import type { AgentStep } from '../lib/model';

export const MathReview = z.object({
  studentVerdict: z.enum(['correct', 'incorrect', 'uncertain', 'not_an_answer']),
  studentQuote: z.string().max(2000),
  finding: z.string().min(1).max(1200).describe('简短记录核验结论及依据，不写私有思维链'),
  checks: z.array(z.object({ left: z.string().min(1).max(256), right: z.string().min(1).max(256),
    bindings: z.record(z.string().max(128)).optional(), equal: z.boolean(), mode: z.enum(['value', 'identity']).optional() }).strict()).max(12),
}).strict();
export type MathReviewRecord = z.infer<typeof MathReview>;

/** Missing mode may be strengthened to an exactly proven identity, never to a sampled equality. */
function normalizeCheck(check: MathReviewRecord['checks'][number]) {
  // Only an unambiguous numeric coefficient in a polynomial: 4a -> 4*a.
  // Do not reinterpret implicit denominators, letter products or function syntax.
  const coefficient = (value: string) => !/\\|\/\s*\d+(?:\.\d+)?[a-zA-Z]|[a-zA-Z]{2}|[a-zA-Z]\s*\(/u.test(value)
    ? value.replace(/(\d)([a-zA-Z])(?=[^a-zA-Z]|$)/g, '$1*$2') : value;
  const normalized = { ...check, left: coefficient(check.left), right: coefficient(check.right) };
  if (normalized.mode || !normalized.equal || Object.keys(normalized.bindings ?? {}).length || checkMath(normalized).supported) return normalized;
  const identity = { ...normalized, mode: 'identity' as const };
  const result = checkMath(identity);
  return result.supported && result.matches ? identity : normalized;
}

/** Exact control utterances may bypass grading, never arbitrary substrings or model self-classification. */
export function needsMathReview(text: string, firstGuidance: boolean, confirmed: boolean, profileId?: string): boolean {
  if (!confirmed || profileId === 'unconfigured') return false;
  if (/^(?:谢谢|继续|继续吧|接着讲|我没有思路|没思路|这道验证先跳过[，,]继续第二问吧)[。！!？?\s]*$/.test(text.trim())) return false;
  // A first hint may itself introduce calculations or a new example; lack of a
  // student answer does not make that generated mathematics safe to publish.
  return true;
}
/** Narrow arithmetic-only utterances; any unrecognized prose/condition/proof uses independent review. */
export function canUseExactMathStream(text: string, facts: { learningRoute?: unknown; focused?: unknown; confirmedProcesses?: unknown[]; readback?: unknown }, firstGuidance = false): boolean {
  if (firstGuidance || facts.learningRoute || facts.focused || facts.readback || facts.confirmedProcesses?.length || text.length > 200) return false;
  // Remove only these conversational wrappers, never arbitrary Chinese or quoted/negated claims.
  const arithmetic = mathNotation(text.replace(/先停在第[一二三四五六七八九十\d]+问[。！!]?|先不(?:做|展开)第[一二三四五六七八九十\d]+问[。！!]?/g, '')
    .replace(/代入后|我算|我得到|我改成|算得|得到|所以|因此|请检查|对不对|对吗|这样对吗|回代|验算/g, '')
    .replace(/[，,。；;：:？?！!]/g, ';'));
  if (!arithmetic || /[^a-zA-Z\d.+*/^()=;\-]/.test(arithmetic)) return false;
  const equations = arithmetic.split(';').filter(Boolean);
  if (!equations.length || equations.some((part) => !/^[a-zA-Z\d.+*/^()\-]+(?:=[a-zA-Z\d.+*/^()\-]+)+$/.test(part))) return false;
  const observations = inspectStudentMath(equations.join('，'));
  return observations.length > 0 && observations.length === equations.reduce((n, eq) => n + eq.split('=').length - 1, 0);
}
export function mathStreamTools(tools: ToolSet, planning = false): ToolSet {
  const schema = z.object({ mathReview: MathReview }).extend(respondSchema.shape);
  return { ...tools, respond: tool({ description: '先在mathReview提交本轮算验，再流式向学生回应；核验不授权整体掌握。',
    inputSchema: planning ? schema.extend({ plan: turnPlanSchema }) : schema }) };
}
/** The independent reviewer writes the public explanation; a private draft need not write it twice. */
export function mathDraftTools(tools: ToolSet, planning = false, withRoute = false): ToolSet {
  const base = respondSchema.omit({ reasoningSummary: true });
  const schema = withRoute ? base.extend({ learningFocusNodeId: z.string().min(1) }) : base;
  return { ...tools, respond: tool({ description: '提交简短教学候选，独立核验后再向学生展示。',
    inputSchema: planning ? schema.extend({ plan: turnPlanSchema }) : schema }) };
}
export function mathDraftSystem(system: string): string {
  return `${system}\n\n# 本次为尚未公开的教学候选\n候选会交由独立核验再发布，本次respond不生成reasoningSummary，公开说明由核验请求负责。content保留判断与必要的数学依据，聚焦学生当前一个缺口，不重讲已正确展示的步骤，不重复整份题解。学生只问某一步时用简短解释回答这一点，不附加无关小问或新题。plan、learning及其他业务字段仍遵守原协议与权限，不得因候选简短省略必要证据或直接判掌握。`;
}
export function mathStreamSystem(system: string): string {
  return `${system}\n\n# 本轮短算式：一次生成、程序先算验\n调用respond时第一个字段必须是mathReview，随后reasoningSummary、disposition、content，其余元数据放最后。先根据当前题干判断列式，程序已在exactObservations中独立算验全部等式并自动保存这些检查，mathReview.checks仅填写额外计算（无需重复程序已经算过的等式）；equal按实际填写，不用无关恒等式证明整题正确。studentQuote逐字引用本轮作答，finding仅一句简短依据。观察只核验算术，不证明列式符合题意或已掌握。含不成立等式时不得判correct。正文仅确认正确部分、指出具体错处，留下一个能继续思考的问题，不重复已会推导、不抄写、不扩展下一小问。此路径不得提交learning.check.evaluate或宣告独立掌握；遇复杂条件/证明先读取所需数据，不借有限计算声称证明全称结论。公开依据只解释尚需用到的数学原理，不写“程序算验/核验通过/检查结果”，不先替学生算出正文正在追问的数值；若正文已包含所需解释就省略reasoningSummary。此轮聚焦计算缺口，只留一个下一步，不附加整题誊写或定义域清单。`;
}
export function learningFacts(message: import('ai').ModelMessage): { learningRoute?: unknown; focused?: unknown; confirmedProcesses?: unknown[]; readback?: unknown } | null {
  if (typeof message.content !== 'string') return null; // images always retain independent review
  const start = message.content.indexOf('\n');
  try { return JSON.parse(message.content.slice(start + 1)); } catch { return null; }
}

export function mathReviewTools(withRoute = false): ToolSet {
  const base = z.object({ mathReview: MathReview }).extend(respondSchema.omit({ plan: true, teaching: true }).shape);
  const schema = withRoute ? base.extend({ learningFocusNodeId: z.string().min(1) }) : base;
  return { respond: tool({ description: '先独立核验，再向学生给出经修正的教学回复；mathReview必须是第一个字段。',
    inputSchema: schema }) };
}
export function mathReviewSystem(system: string): string {
  return `${system}\n\n# 独立数学核验
候选尚未公开，也不是真实答案。独立按当前题干、当前练习权限和本人本轮作答检查列式、计算、定义域、端点、前提与推理；历史助手和学生自信都不是正确性证据。核验范围仅限本轮候选实际提出的数学与学生当前作答，不为首问提示提前求解后续小问或添加无关数值检查。每个候选例子、数值表及纠正也须复算；分数/小数先精确核算再检查舍入。发现错误先修正，不向学生展示核验流程；依据不足用uncertain。
有限试数只能验算或找反例，不能证明恒等、奇偶、单调或整个区间最值。全称结论检查定义域和符号关系；至多四个变量的有理式恒等可用checks.mode=identity，不给自由变量绑定具体值，其成立范围仍限于两边都有定义。
checks仅接受数字、单字母变量、显式+ - * / ^和括号，bindings也是数值表达式；不用LaTeX、隐式乘法或不支持的函数。数值完平方根可写sqrt(4)、(4)^(1/2)，仅精确有理数结果可机械算验；一般根式/不等式证明写finding，不提交sqrt3等非表达式。每项只表示两个表达式是否相等，left/right不能含=、不等号或中文；平方非负、基本不等式等依据写finding而非假装数值等式。含自由变量的等式使用mode=identity精确展开，不能用数值代入冒充恒等证明；有条件成立的式子先按条件消元，不能改原题系数。没有实际需算验的等式（例如首轮只提示比较大小关系）时checks填[]，不为填字段凑数。equal如实记录，覆盖学生实际计算与关键纠正，不用无关恒等式凑检查。studentQuote逐字引用本轮待判作答；非作答not_an_answer可为空。finding简短说明检查结论，不再写一份完整公开证明。引用或否定的错误式不能当作本人认可。
候选新题须条件相容、有解、自包含并匹配节点criteria；参数兼任定义域与指数时核验其全部角色，不只改端点。优先变动独立数值条件；不可解则撤下或换一个可解的同技能短题。学生只说懂了且无待答题时邀请一个可跳过的新判断，不先催抄旧题；明确只解释/不出新题时不附新任务。
错误反馈若把最终数值或等号条件继续留给学生判断，省略reasoningSummary；不要在summary揭晓再要求学生重写。正文若用反例已完整展示正确结论，直接针对真正未解决的原因提问，不要求再抄反例结果。公开说明与正文各承担一个作用：summary只写新增关系；content承接做对的一句并应用到当前缺口，不把finding或summary改写成第二遍证明，不要求重算已演示数值或补整份格式。无需额外关系时省略summary。学生仍需完成的判断不能提前在summary揭晓，不用第三人称描述教学安排。
只调用respond，字段顺序mathReview、可选reasoningSummary、disposition、content、其余字段。不增加材料、规划、记忆或解析授权。学习元数据仅在真实来源/ID/版本下保留或修正；只有studentVerdict=correct才可提交pass，incorrect/uncertain不得判掌握，提示后正确不算独立。`;
}
export function mathReviewData(studentText: string, candidate: Extract<AgentStep, { kind: 'respond' }>) {
  return { role: 'user' as const, content: JSON.stringify({ purpose: 'independent_math_review', studentText,
    exactObservations: inspectStudentMath(studentText),
    observationCaution: '这些只证明指定代入下等式是否成立；不自动证明题意、列式、作答归属或整体正确。',
    candidate: { reasoningSummary: candidate.reasoningSummary, disposition: candidate.disposition, content: candidate.content ?? [{ type: 'paragraph', text: candidate.text }],
      learningFocusNodeId: candidate.learningFocusNodeId,
      refs: candidate.refs, teaching: candidate.teaching, learning: candidate.learning, assistance: candidate.assistance, lessonOffer: candidate.lessonOffer, clarification: candidate.clarification, diagramRefs: candidate.diagramRefs } }) };
}
/** Incremental gate: no public summary/text until the first complete review header passes exact checks. */
export function createMathReviewGate(studentText: string, options: { coverAll?: boolean } = {}) {
  let record: MathReviewRecord | undefined;
  let failure: string | undefined;
  return {
    get record(): MathReviewRecord | undefined {
      if (!record) return record;
      const normalized = { ...record, checks: record.checks.map(normalizeCheck) };
      if (!options.coverAll) return normalized;
      const exactChecks = inspectStudentMath(studentText).flatMap(({ left, right, bindings, actualEqual }) => typeof actualEqual === 'boolean' ? [{ left, right, bindings, equal: actualEqual }] : []);
      return { ...normalized, checks: [...exactChecks, ...normalized.checks] };
    },
    validate(raw: string, final = false): { ok: boolean; pending?: boolean; message?: string } {
      if (failure) return { ok: false, message: failure };
      const reject = (message: string) => { failure = message; return { ok: false, message }; };
      if (record) {
        if (final) {
          try { const learning = JSON.parse(raw).learning;
            if (options.coverAll && learning?.action === 'update' && learning.check?.action === 'evaluate') return reject('正式学习评价须独立复核，短算式路径不得提交');
          } catch { return reject('最终核验头不完整'); }
          try { if (JSON.stringify(MathReview.parse(JSON.parse(raw).mathReview)) !== JSON.stringify(record)) return reject('最终核验头与流式核验头不一致'); }
          catch { return reject('最终核验头不完整'); }
        }
        return { ok: true };
      }
      const prefix = /^\s*\{\s*"([^"\\]*)"\s*:/.exec(raw);
      if (!prefix) return final ? reject('缺少mathReview核验头') : { ok: false, pending: true };
      if (prefix[1] !== 'mathReview') return reject('mathReview必须在所有公开内容之前');
      let depth = 0, quoted = false, escaped = false, end = -1;
      const start = prefix[0].length;
      for (let i = start; i < raw.length; i++) {
        const ch = raw[i]!;
        if (quoted) { if (escaped) escaped = false; else if (ch === '\\') escaped = true; else if (ch === '"') quoted = false; continue; }
        if (ch === '"') quoted = true;
        else if (ch === '{' || ch === '[') depth++;
        else if (ch === '}' || ch === ']') { depth--; if (depth === 0) { end = i + 1; break; } }
      }
      if (end < 0) return final ? reject('mathReview核验头不完整') : { ok: false, pending: true };
      let parsed: z.SafeParseReturnType<unknown, MathReviewRecord>;
      try { parsed = MathReview.safeParse(JSON.parse(raw.slice(start, end))); } catch { return reject('mathReview不是完整JSON'); }
      if (!parsed.success) return reject('mathReview字段不合法');
      const review = parsed.data;
      if (review.studentVerdict !== 'not_an_answer' && (!review.studentQuote.trim() || !studentText.includes(review.studentQuote))) return reject('作答证据必须逐字来自本轮学生消息');
      const observations = inspectStudentMath(studentText);
      if (options.coverAll && observations.some((c) => !c.actualEqual) && review.studentVerdict !== 'incorrect') return reject('程序已查到本轮含不成立的等式，须指出运算错误，不能判正确或忽略作答');
      const required = options.coverAll ? [] : observations.filter((c) => !c.actualEqual);
      for (const observation of required) {
        const covered = review.checks.some((c) => {
          const same = mathNotation(c.left) === mathNotation(observation.left) && mathNotation(c.right) === mathNotation(observation.right);
          const result = checkMath(c);
          return same && c.mode !== 'identity' && c.equal === observation.actualEqual && result.supported && result.matches
            && result.leftValue === observation.leftValue && result.rightValue === observation.rightValue;
        });
        if (!covered) return reject('本轮可计算的等式必须逐项提交对应代入核验，不能只检查无关恒等式');
      }
      for (const c of review.checks) {
        const result = checkMath(normalizeCheck(c));
        if (!result.supported) return reject(`检查表达式不支持或无定义：left=${JSON.stringify(c.left)}，right=${JSON.stringify(c.right)}，mode=${c.mode ?? 'value'}。只提交四则/整数幂的数值等式或单变量有理恒等式；不等式写finding，无实际计算可用checks=[]，不得删除本轮必须核对的学生等式`);
        if (!result.matches) return reject(`精确计算不支持候选核验结论：${c.left}与${c.right}实际${result.actualEqual ? '相等' : '不相等'}`);
      }
      record = review;
      return { ok: true };
    },
  };
}
export function validateReviewedLearning(record: MathReviewRecord | undefined, step: AgentStep): boolean {
  if (!record || step.kind !== 'respond') return false;
  return !(step.learning?.action === 'update' && step.learning.check?.action === 'evaluate' && step.learning.check.evaluation === 'pass') || record.studentVerdict === 'correct';
}
