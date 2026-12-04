/** Public mathematical explanation only. This is not a source of model reasoning. */
const internalArrangement = /(?:留给|交给|让|请)(?:该|这位)?学生(?:自己|自行|判断|计算|完成|思考|回答)|(?:暂不|暂时不|不直接|不先|先不)(?:公布|透露|给出)(?:答案|结论|结果)|(?:本轮|本次|接下来|随后|首先|然后|需要|应该).{0,10}(?:回复学生|向学生|引导学生|让学生|给学生)|学生(?:本轮|这次|当前)(?:请求|要求|回答|给出)|(?:候选回复|核验流程|内部复核|调用工具|遵守提示词)/u;

/** Hold only the unfinished sentence so a planning phrase never leaks prefix-first.
 * Kept sentences remain original model output; no generated placeholders or replay. */
export function publicTeachingSummary(raw: string, final = false): string {
  const sentences = raw.match(/[^。！？\n]*[。！？\n]+|[^。！？\n]+$/gu) ?? [];
  return sentences.filter((sentence, index) => (final || index < sentences.length - 1 || /[。！？\n]$/u.test(sentence))
    && !internalArrangement.test(sentence)).join('');
}
