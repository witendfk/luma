import { db } from '../lib/db';
import { memoryScopeKey } from './teaching-memory';

/** Small, source-backed continuity across this student's conversations; never current problem conditions or permissions. */
function topicTokens(text: string): Set<string> {
  const clean = text.normalize('NFKC').toLowerCase().replace(/理解|说明|知道|明白|为什么|怎么|学习|可以|一下|同学|继续|问题|一个|这个|上次/g, ' ');
  const tokens = new Set<string>();
  for (const run of clean.match(/[\p{Script=Han}]+|[a-z]{2,}/gu) ?? []) {
    if (/^[a-z]+$/.test(run)) tokens.add(run);
    else for (let i = 0; i + 1 < run.length; i++) tokens.add(run.slice(i, i + 2));
  }
  return tokens;
}
/** Conservative lexical retrieval; unfamiliar synonyms can miss, so explicit history search remains available. */
export function learningRelevance(current: string, prior: string): number {
  const a = topicTokens(current), b = topicTokens(prior);
  return [...b].filter((token) => a.has(token)).length;
}
export async function priorLearning(userId: string, revisionId: string, query?: string, currentText?: string) {
  const routes = await db.learningRoute.findMany({ where: {
    subjectRevisionId: { not: revisionId }, subjectRevision: { conversation: { userId } },
    ...(query ? { goal: { contains: query, mode: 'insensitive' as const } } : {}),
  }, orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }], take: currentText ? 20 : 5,
    include: { nodes: { orderBy: { position: 'asc' }, select: { id: true, objective: true, status: true } } } });
  const explicitlyContinuing = currentText && /(?:接着|继续|接续).{0,8}(?:上次|之前)|(?:上次|之前).{0,12}(?:卡住|没懂|讲过|讨论过|没学完)/u.test(currentText);
  const ranked = currentText ? routes.map((route) => ({ route, score: learningRelevance(currentText, [route.goal, ...route.nodes.map((n) => n.objective)].join(' ')) }))
    .filter((row) => row.score >= 2).sort((a, b) => b.score - a.score) : [];
  // An explicit topic still wins over recency. Only a topic-free "continue last
  // time" may fall back to recent candidates, whose ambiguity the model must ask about.
  const genericContinuation = explicitlyContinuing && /^(?:接着|继续|接续)?(?:上次|之前)(?:没学完的|的)?(?:内容|学习|那个)?(?:接着|继续|学|吧|。|，|\s)*$/u.test(currentText?.trim() ?? '');
  const related = currentText ? ranked.length ? ranked.slice(0, 5).map((row) => row.route)
    : genericContinuation ? routes.slice(0, 5) : [] : routes.slice(0, 5);
  const revisionIds = related.map((r) => r.subjectRevisionId);
  const notes = revisionIds.length ? await db.teachingMemory.findMany({ where: {
    subjectRevisionId: { in: revisionIds }, scopeKey: memoryScopeKey({}), containsSolution: false,
    status: { in: ['active', 'candidate'] }, kind: { in: ['method', 'difficulty', 'open_question'] },
  }, orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }], take: 20 }) : [];
  return related.map((route) => ({ sourceRouteId: route.id, sourceRevisionId: route.subjectRevisionId, relevance: 'candidate_only',
    goal: route.goal, lastStudiedAt: route.updatedAt.toISOString(),
    // A historical check is explicitly historical, not a new pass or a permanent mastery verdict.
    nodes: route.nodes.map((n) => ({ objective: n.objective, historicalStatus: n.status })),
    notes: notes.filter((n) => n.subjectRevisionId === route.subjectRevisionId).slice(0, 3)
      .map((n) => ({ id: n.id, kind: n.kind, text: n.text, status: n.status, evidence: n.evidence })),
  }));
}
