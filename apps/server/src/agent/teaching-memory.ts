import { createHash } from 'node:crypto';
import { Prisma, type TeachingMemory as StoredMemory } from '@prisma/client';
import { z } from 'zod';
import { db } from '../lib/db';
import { estimateTokens } from '../lib/token-budget';
import { textOf } from './blocks';
import type { TurnPolicy } from './policy';

export const MemoryOperation = z.object({
  action: z.enum(['add', 'resolve', 'supersede', 'conflict']),
  kind: z.enum(['constraint', 'request', 'difficulty', 'method', 'attempt', 'open_question']),
  text: z.string().trim().min(1).max(600).optional(),
  targetId: z.string().min(1).optional(), expectedVersion: z.number().int().positive().optional(),
  source: z.enum(['student', 'assistant']), quote: z.string().trim().min(1).max(600),
}).superRefine((op, ctx) => {
  if (op.action === 'add' && (op.targetId || op.expectedVersion)) ctx.addIssue({ code: 'custom', message: '新增不能携带状态变更目标' });
  if (op.action !== 'resolve' && !op.text) ctx.addIssue({ code: 'custom', message: '新增或更正记录需要text' });
  if (op.action !== 'add' && (!op.targetId || !op.expectedVersion)) ctx.addIssue({ code: 'custom', message: '状态变更需要条目ID和版本' });
  if (op.action !== 'add' && op.source !== 'student') ctx.addIssue({ code: 'custom', message: '解决、更正或冲突需要学生原话' });
});
export type MemoryOperation = z.infer<typeof MemoryOperation>;
type Focus = TurnPolicy['focus'];
export function memoryScopeKey(focus: Focus): string {
  return createHash('sha256').update(JSON.stringify(['artifactId', 'artifactVersion', 'sectionId', 'attemptId', 'exerciseId'].map((k) => focus[k as keyof Focus] ?? null))).digest('hex');
}
export function memoryVisible(note: Pick<StoredMemory, 'scope' | 'kind' | 'containsSolution' | 'status'>, policy: TurnPolicy): boolean {
  if (!['candidate', 'active', 'conflicted'].includes(note.status) || (note.containsSolution && !policy.allowSolution)) return false;
  const focus = (note.scope ?? {}) as Focus;
  const generic = !Object.values(focus).some((v) => v !== undefined && v !== null);
  if (generic) return !policy.focus.attemptId || note.kind === 'request';
  return memoryScopeKey(focus) === memoryScopeKey(policy.focus);
}
export function memoryStatus(kind: string, source: 'student' | 'assistant', action: string): string {
  if (action === 'conflict' || kind === 'constraint') return 'conflicted';
  // A student's attempted calculation is evidence of a try, never a verified fact.
  return source === 'student' && kind !== 'attempt' ? 'active' : 'candidate';
}
export class TeachingMemoryCapacityError extends Error {}

/** One subject version packs at most this many tokens of teaching notes; older notes are shed, but stay stored. */
export const EVIDENCE_TOKENS = 12000;

/**
 * Over budget, the oldest candidates (model inferences, wrong attempts) go first, then the oldest active notes.
 * Conflicts awaiting confirmation are always kept; null means even those alone do not fit. Input order is preserved.
 */
export function fitEvidence<T extends { status: string }>(items: T[], over: (list: T[]) => boolean): { items: T[]; dropped: number } | null {
  if (!over(items)) return { items, dropped: 0 };
  const rank = (item: T) => item.status === 'conflicted' ? 0 : item.status === 'active' ? 1 : 2;
  // Same rank keeps the newest first, so popping from the end always sheds the oldest.
  const kept = items.map((item, index) => ({ item, index })).sort((a, b) => rank(a.item) - rank(b.item) || b.index - a.index);
  while (kept.length && rank(kept.at(-1)!.item) > 0 && over(kept.map((k) => k.item))) kept.pop();
  const fitted = kept.sort((a, b) => a.index - b.index).map((k) => k.item);
  return over(fitted) ? null : { items: fitted, dropped: items.length - fitted.length };
}

export async function evidencePack(input: { userId: string; conversationId: string; policy: TurnPolicy }, tx: Prisma.TransactionClient = db) {
  const revision = input.policy.subjectRevisionId ? await tx.subjectRevision.findFirst({ where: { id: input.policy.subjectRevisionId,
    subjectId: input.policy.subjectId, conversationId: input.conversationId, conversation: { userId: input.userId } } }) : null;
  if (!revision) return null;
  const visibleWhere = { subjectRevisionId: revision.id,
    ...(input.policy.allowSolution ? {} : { containsSolution: false }),
    OR: [{ scopeKey: memoryScopeKey(input.policy.focus) },
      { scopeKey: memoryScopeKey({}), ...(input.policy.focus.attemptId ? { kind: 'request' } : {}) }] };
  // Select the permitted scope BEFORE limiting; conflicts are protected independently of ordinary notes.
  const conflicts = await tx.teachingMemory.findMany({ where: { ...visibleWhere, status: 'conflicted' }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
  const ordinary = await tx.teachingMemory.findMany({ where: { ...visibleWhere, status: { in: ['candidate', 'active'] } },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 1000 });
  const all = [...new Map([...conflicts, ...ordinary].map((n) => [n.id, n])).values()]
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
  const items = all.filter((note) => memoryVisible(note, input.policy)).map((note) => ({ id: note.id, version: note.version, kind: note.kind,
    text: note.text, status: note.status, sourceKind: note.sourceKind, evidence: note.evidence, scope: note.scope,
    containsSolution: note.containsSolution, verificationRef: note.verificationRef }));
  const build = (list: typeof items, dropped = 0) => ({ schemaVersion: 1, subjectId: revision.subjectId, subjectRevisionId: revision.id, subjectVersion: revision.version,
    focus: input.policy.focus, allowSolution: input.policy.allowSolution, items: list, ...(dropped ? { truncated: { dropped } } : {}) });
  // Records only accumulate while a topic is studied. Shedding the oldest keeps every later turn usable.
  const fit = fitEvidence(items, (list) => estimateTokens(build(list)) > EVIDENCE_TOKENS);
  if (!fit) throw new TeachingMemoryCapacityError('这道题待核对的冲突记录已超出可整理范围，请新建对话继续；原记录已保留');
  return build(fit.items, fit.dropped);
}

/** Called only inside the run-guarded transaction. Invalid candidates are audited, not silently promoted. */
export async function applyTeachingMemory(tx: Prisma.TransactionClient, input: {
  revisionId: string; userMessageId: string; messageId: string; policy: TurnPolicy; operations: MemoryOperation[];
}) {
  const sources = await tx.message.findMany({ where: { id: { in: [input.userMessageId, input.messageId] }, subjectRevisionId: input.revisionId, status: 'complete' } });
  const scope = JSON.parse(JSON.stringify(input.policy.focus)) as Prisma.InputJsonValue;
  const scopeKey = memoryScopeKey(input.policy.focus);
  const accepted: string[] = [], rejected: Array<{ index: number; code: string }> = [];
  for (const [index, operation] of input.operations.entries()) {
    const parsed = MemoryOperation.safeParse(operation);
    if (!parsed.success) { rejected.push({ index, code: 'INVALID_MEMORY' }); continue; }
    const op = parsed.data;
    const source = sources.find((m) => m.id === (op.source === 'student' ? input.userMessageId : input.messageId) && m.role === (op.source === 'student' ? 'user' : 'assistant'));
    if (!source || !textOf(source.content).includes(op.quote)) { rejected.push({ index, code: 'EVIDENCE_MISMATCH' }); continue; }
    const target = op.action !== 'add' && op.targetId ? await tx.teachingMemory.findFirst({ where: { id: op.targetId, subjectRevisionId: input.revisionId } }) : null;
    if (op.action !== 'add' && (!target || target.version !== op.expectedVersion || target.kind !== op.kind ||
      memoryScopeKey(target.scope as Focus) !== scopeKey || !memoryVisible(target, input.policy) || !['active', 'candidate', 'conflicted'].includes(target.status))) {
      rejected.push({ index, code: 'MEMORY_CONFLICT' }); continue;
    }
    // Condition changes never modify a confirmed SubjectRevision; they remain a conflict for confirmation.
    const status = memoryStatus(op.kind, op.source, op.action);
    const evidence = [{ messageId: source.id, quote: op.quote, role: source.role }];
    if (target) {
      const changed = await tx.teachingMemory.updateMany({ where: { id: target.id, version: op.expectedVersion }, data: {
        status: op.action === 'resolve' ? 'resolved' : status === 'conflicted' ? 'conflicted' : 'superseded', version: { increment: 1 },
      } });
      if (changed.count !== 1) { rejected.push({ index, code: 'MEMORY_CONFLICT' }); continue; }
      if (op.action === 'resolve') {
        // Resolution evidence remains alongside the original evidence.
        await tx.teachingMemory.update({ where: { id: target.id }, data: { evidence: [...(target.evidence as Prisma.JsonArray), ...evidence] } });
        accepted.push(target.id); continue;
      }
    }
    const id = 'memory:' + createHash('sha256').update(JSON.stringify([input.revisionId, scopeKey, op.kind, op.text, evidence, op.targetId ?? null])).digest('hex').slice(0, 40);
    await tx.teachingMemory.upsert({ where: { id }, update: {}, create: { id, subjectRevisionId: input.revisionId, scope, scopeKey,
      kind: op.kind, text: op.text!, sourceKind: op.source === 'student' ? 'student_statement' : 'model_inference', evidence, status,
      supersedesId: target?.id, containsSolution: op.source === 'assistant' && input.policy.allowSolution } });
    accepted.push(id);
  }
  return { accepted, rejected };
}
