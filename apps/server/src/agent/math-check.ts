/** Bounded exact arithmetic. No eval, JS access, functions, implicit coercion or network. */
export type MathCheck = { left: string; right: string; bindings?: Record<string, string>; equal: boolean; mode?: 'value' | 'identity' };
type Q = { n: bigint; d: bigint };
function q(n: bigint, d = 1n): Q {
  if (!d) throw new Error('undefined');
  if (d < 0n) { n = -n; d = -d; }
  let a = n < 0n ? -n : n, b = d;
  while (b) { const r = a % b; a = b; b = r; }
  const r = { n: n / (a || 1n), d: d / (a || 1n) };
  if (r.n.toString().length + r.d.toString().length > 512) throw new Error('too_large');
  return r;
}
function add(a: Q, b: Q): Q { return q(a.n * b.d + b.n * a.d, a.d * b.d); }
function mul(a: Q, b: Q): Q { return q(a.n * b.n, a.d * b.d); }
function decimal(s: string): Q {
  const [a, b = ''] = s.split('.');
  return q(BigInt((a || '0') + b), 10n ** BigInt(b.length));
}
function squareRoot(v: Q): Q {
  const root = (n: bigint) => {
    if (n < 0n) throw new Error('undefined');
    if (n < 2n) return n;
    let x = n, y = (x + 1n) / 2n;
    while (y < x) { x = y; y = (x + n / x) / 2n; }
    if (x * x !== n) throw new Error('irrational_unsupported');
    return x;
  };
  return q(root(v.n), root(v.d));
}
export function mathNotation(s: string): string {
  return s.replace(/\\(?:left|right)\b/g, '').replace(/\\(?:times|cdot)\b/g, '*').replace(/\\div\b/g, '/')
    .replace(/[−–]/g, '-').replace(/[×·]/g, '*').replace(/÷/g, '/').replace(/[（]/g, '(').replace(/[）]/g, ')')
    .replace(/²/g, '^2').replace(/³/g, '^3')
    .replace(/√\(([^()]*)\)|√(\d+(?:\.\d+)?|[a-zA-Z])/g, (_, group, value) => `sqrt(${group ?? value})`)
    .replace(/(\d|\))(?=sqrt\()/g, '$1*')
    .replace(/\s|\$/g, '');
}
type Expression = { type: 'number'; value: string } | { type: 'variable'; value: string } | { type: 'negative'; value: Expression } | { type: 'sqrt'; value: Expression } | { type: 'binary'; op: string; left: Expression; right: Expression };
function parse(expression: string): Expression {
  const source = mathNotation(expression);
  if (!source || source.length > 256) throw new Error('unsupported');
  const tokens = source.match(/sqrt|(?:\d+(?:\.\d+)?|\.\d+)|[a-zA-Z]|[()+*/^\-]/g) ?? [];
  if (tokens.join('') !== source || tokens.length > 128) throw new Error('unsupported');
  let at = 0, nodes = 0;
  function atom(): Expression {
    if (++nodes > 128) throw new Error('too_complex');
    const t = tokens[at++];
    if (t === 'sqrt') { if (tokens[at++] !== '(') throw new Error('syntax'); const v = sum(); if (tokens[at++] !== ')') throw new Error('syntax'); return { type: 'sqrt', value: v }; }
    if (t === '(') { const v = sum(); if (tokens[at++] !== ')') throw new Error('syntax'); return v; }
    if (t && /^(?:\d|\.)/.test(t)) return { type: 'number', value: t };
    if (t && /^[a-zA-Z]$/.test(t)) return { type: 'variable', value: t };
    throw new Error('unsupported');
  }
  function power(): Expression {
    const a = atom();
    if (tokens[at] !== '^') return a;
    at++; return { type: 'binary', op: '^', left: a, right: unary() };
  }
  function unary(): Expression {
    if (tokens[at] === '+' || tokens[at] === '-') { const sign = tokens[at++], value = unary(); return sign === '-' ? { type: 'negative', value } : value; }
    return power();
  }
  function product(): Expression {
    let a = unary();
    while (tokens[at] === '*' || tokens[at] === '/') { const op = tokens[at++]!; a = { type: 'binary', op, left: a, right: unary() }; }
    return a;
  }
  function sum(): Expression {
    let a = product();
    while (tokens[at] === '+' || tokens[at] === '-') { const op = tokens[at++]!; a = { type: 'binary', op, left: a, right: product() }; }
    return a;
  }
  const value = sum();
  if (at !== tokens.length) throw new Error('syntax');
  return value;
}
function exponent(e: Q): bigint {
  if (e.d !== 1n || e.n < -16n || e.n > 16n) throw new Error('unsupported_power');
  return e.n;
}
function numeric(node: Expression, bindings: Record<string, string>): Q {
  if (node.type === 'number') return decimal(node.value);
  if (node.type === 'variable') { if (!Object.hasOwn(bindings, node.value)) throw new Error('unsupported'); return numeric(parse(bindings[node.value]!), {}); }
  if (node.type === 'negative') { const v = numeric(node.value, bindings); return q(-v.n, v.d); }
  if (node.type === 'sqrt') return squareRoot(numeric(node.value, bindings));
  const a = numeric(node.left, bindings), b = numeric(node.right, bindings);
  if (node.op === '+') return add(a, b);
  if (node.op === '-') return add(a, q(-b.n, b.d));
  if (node.op === '*') return mul(a, b);
  if (node.op === '/') return mul(a, q(b.d, b.n));
  if (b.d === 2n && (b.n === 1n || b.n === -1n)) { const r = squareRoot(a); return b.n < 0n ? q(r.d, r.n) : r; }
  const e = exponent(b);
  if (!a.n && e <= 0n) throw new Error('undefined');
  return e < 0n ? q(a.d ** -e, a.n ** -e) : q(a.n ** e, a.d ** e);
}
function evaluate(expression: string, bindings: Record<string, string> = {}): Q { return numeric(parse(expression), bindings); }

// Bounded multivariate rational identities, valid only where BOTH sides are defined.
// Monomials are canonical JSON arrays of [single-letter variable, exponent].
type Polynomial = Map<string, Q>;
type Rational = { n: Polynomial; d: Polynomial };
const constant = (v: Q): Polynomial => v.n ? new Map([['[]', v]]) : new Map();
function pAdd(a: Polynomial, b: Polynomial, sign = 1): Polynomial {
  const result = new Map(a);
  for (const [degree, coefficient] of b) {
    const value = add(result.get(degree) ?? q(0n), sign === 1 ? coefficient : q(-coefficient.n, coefficient.d));
    if (value.n) result.set(degree, value); else result.delete(degree);
  }
  if (result.size > 256) throw new Error('term_limit');
  return result;
}
function pMul(a: Polynomial, b: Polynomial): Polynomial {
  let result: Polynomial = new Map();
  for (const [i, x] of a) for (const [j, y] of b) {
    const powers = new Map<string, number>(JSON.parse(i));
    for (const [name, power] of JSON.parse(j) as Array<[string, number]>) powers.set(name, (powers.get(name) ?? 0) + power);
    if ([...powers.values()].reduce((n, p) => n + p, 0) > 32) throw new Error('degree_limit');
    result = pAdd(result, new Map([[JSON.stringify([...powers].sort(([a], [b]) => a.localeCompare(b))), mul(x, y)]]));
  }
  return result;
}
function rMul(a: Rational, b: Rational): Rational { return { n: pMul(a.n, b.n), d: pMul(a.d, b.d) }; }
function symbolic(node: Expression, bindings: Record<string, string>, variables: Set<string>): Rational {
  const one = () => constant(q(1n));
  if (node.type === 'number') return { n: constant(decimal(node.value)), d: one() };
  if (node.type === 'variable') {
    if (Object.hasOwn(bindings, node.value)) return { n: constant(evaluate(bindings[node.value]!)), d: one() };
    variables.add(node.value);
    if (variables.size > 4) throw new Error('variable_limit');
    return { n: new Map([[JSON.stringify([[node.value, 1]]), q(1n)]]), d: one() };
  }
  if (node.type === 'negative') { const a = symbolic(node.value, bindings, variables); return { n: pMul(constant(q(-1n)), a.n), d: a.d }; }
  if (node.type === 'sqrt') return { n: constant(numeric(node, bindings)), d: one() };
  const a = symbolic(node.left, bindings, variables);
  if (node.op === '^') {
    const e = exponent(numeric(node.right, bindings));
    if (!a.n.size && e <= 0n) throw new Error('undefined');
    let value = { n: one(), d: one() };
    const base = e < 0n ? { n: a.d, d: a.n } : a;
    for (let i = 0n; i < (e < 0n ? -e : e); i++) value = rMul(value, base);
    return value;
  }
  const b = symbolic(node.right, bindings, variables);
  if (node.op === '+' || node.op === '-') return { n: pAdd(pMul(a.n, b.d), pMul(b.n, a.d), node.op === '+' ? 1 : -1), d: pMul(a.d, b.d) };
  if (node.op === '/') { if (!b.n.size) throw new Error('undefined'); return rMul(a, { n: b.d, d: b.n }); }
  return rMul(a, b);
}
function identity(check: MathCheck) {
  const variables = new Set<string>(), a = symbolic(parse(check.left), check.bindings ?? {}, variables), b = symbolic(parse(check.right), check.bindings ?? {}, variables);
  if (!variables.size || !a.d.size || !b.d.size) throw new Error('identity_requires_variable');
  const actualEqual = pAdd(pMul(a.n, b.d), pMul(b.n, a.d), -1).size === 0;
  return { supported: true, matches: actualEqual === check.equal, actualEqual, scope: 'where_both_defined' as const };
}
export function checkMath(check: MathCheck): { supported: boolean; matches: boolean; actualEqual?: boolean; leftValue?: string; rightValue?: string; scope?: 'where_both_defined' } {
  try {
    if (Object.keys(check.bindings ?? {}).some((k) => !/^[a-zA-Z]$/.test(k))) throw new Error('unsupported');
    if (check.mode === 'identity') return identity(check);
    const l = evaluate(check.left, check.bindings), r = evaluate(check.right, check.bindings);
    const actualEqual = l.n === r.n && l.d === r.d;
    const format = (v: Q) => v.d === 1n ? String(v.n) : `${v.n}/${v.d}`;
    return { supported: true, matches: actualEqual === check.equal, actualEqual, leftValue: format(l), rightValue: format(r) };
  } catch { return { supported: false, matches: false }; }
}
/** Grounded observations, not automatic grades: a student can be quoting/rejecting a wrong equation. */
export function inspectStudentMath(text: string) {
  const pieces = text.match(/[a-zA-Z\d.+*/^()=−×÷√²³{}\\\- ]+/g) ?? [];
  const equations = pieces.map((s) => mathNotation(s)).filter((s) => s.includes('=') && s.length <= 256);
  const assignments: Record<string, Set<string>> = {};
  for (const eq of equations) {
    const match = /^([a-zA-Z])=([^=]+)$/.exec(eq);
    if (match && checkMath({ left: match[2]!, right: match[2]!, equal: true }).supported) (assignments[match[1]!] ??= new Set()).add(match[2]!);
  }
  const bindings = Object.fromEntries(Object.entries(assignments).filter(([, values]) => values.size === 1).map(([k, values]) => [k, [...values][0]!]));
  return equations.flatMap((eq) => {
    const sides = eq.split('=');
    return sides.slice(1).flatMap((right, i) => {
      if (!right || !sides[i]) return [];
      const check = { left: sides[i]!, right, bindings, equal: true };
      const result = checkMath(check);
      return result.supported ? [{ ...check, ...result, equation: `${sides[i]}=${right}` }] : [];
    });
  }).slice(0, 24);
}
