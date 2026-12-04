import { Prisma } from '@prisma/client';
import { db } from '../lib/db';
import { invalidFormat, notFound } from '../lib/errors';

/** Collections belong to a stable object; revisions and materials are never inferred from the active conversation. */
async function owned(userId: string, subjectId: string) {
  const subject = await db.learningSubject.findFirst({ where: { id: subjectId, conversation: { userId } }, include: { revisions: { orderBy: { version: 'desc' }, take: 1 } } });
  if (!subject) throw notFound('学习对象');
  return subject;
}
const entryFields = { id: true, conversationId: true, subjectId: true, note: true, reviewStatus: true, collectedAt: true, removedAt: true } as const;
const latestSubject = { revisions: { orderBy: { version: 'desc' as const }, take: 1 }, };
function present<T extends { subject: { revisions: Array<{ type: string; content: unknown; tags: string[] }> } }>(entry: T, kinds: string[]) {
  const { subject, ...row } = entry;
  const revision = subject.revisions[0];
  const text = (revision?.content as { text?: string } | undefined)?.text ?? '';
  return { ...row, title: text || '学习记录', text, tags: revision?.tags ?? [], type: revision?.type ?? 'question', hasLesson: kinds.includes('lesson'), hasPractice: kinds.includes('exercise_set'), hasSummary: kinds.includes('summary_card') };
}
export const collectionService = {
  async list(userId: string, query: { keyword?: string; reviewStatus?: 'to_review' | 'reviewed'; cursor?: string; limit: number; view?: 'all' | 'question' | 'knowledge' | 'lesson' | 'practice' | 'summary_card' }) {
    // Filter the latest revision before pagination; never let an old question text match a revised object.
    const word = query.keyword?.trim();
    const pattern = `%${word?.replace(/[\\%_]/g, '\\$&')}%`;
    const clauses = [Prisma.sql`e."userId" = ${userId} AND e."removedAt" IS NULL`];
    if (query.reviewStatus) clauses.push(Prisma.sql`e."reviewStatus"::text = ${query.reviewStatus}`);
    if (query.view === 'question' || query.view === 'knowledge') clauses.push(Prisma.sql`r.type::text = ${query.view}`);
    if (query.view === 'lesson' || query.view === 'practice' || query.view === 'summary_card') {
      const type = query.view === 'practice' ? 'exercise_set' : query.view;
      clauses.push(Prisma.sql`EXISTS (SELECT 1 FROM "Artifact" a JOIN "SubjectRevision" ar ON ar.id = a."subjectRevisionId" WHERE ar."subjectId" = e."subjectId" AND a.type::text = ${type} AND a."publishStatus"::text = 'published')`);
    }
    if (word) clauses.push(Prisma.sql`(r.content->>'text' ILIKE ${pattern} OR EXISTS (SELECT 1 FROM unnest(r.tags) t WHERE t ILIKE ${pattern}))`);
    if (query.cursor) {
      const cursor = await db.collectionEntry.findFirst({ where: { id: query.cursor, userId, removedAt: null }, select: { id: true, collectedAt: true } });
      if (!cursor) throw invalidFormat('收藏列表已变化，请重新加载');
      clauses.push(Prisma.sql`(e."collectedAt", e.id) < (${cursor.collectedAt}, ${cursor.id})`);
    }
    const ids = await db.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT e.id FROM "CollectionEntry" e
      JOIN LATERAL (SELECT * FROM "SubjectRevision" r WHERE r."subjectId" = e."subjectId" ORDER BY r.version DESC LIMIT 1) r ON true
      WHERE ${Prisma.join(clauses, ' AND ')} ORDER BY e."collectedAt" DESC, e.id DESC LIMIT ${query.limit + 1}`);
    const page = ids.slice(0, query.limit), hasMore = ids.length > query.limit;
    const [rows, total, materials] = await Promise.all([
      db.collectionEntry.findMany({ where: { id: { in: page.map((r) => r.id) }, userId }, select: { ...entryFields, subject: { include: latestSubject } } }),
      db.collectionEntry.count({ where: { userId, removedAt: null } }),
      db.artifact.findMany({ where: { publishStatus: 'published', subjectRevision: { subject: { collections: { some: { id: { in: page.map((r) => r.id) }, userId } } } } }, select: { type: true, subjectRevision: { select: { subjectId: true } } } }),
    ]);
    return { items: page.map(({ id }) => { const row = rows.find((r) => r.id === id)!; return present(row, materials.filter((a) => a.subjectRevision.subjectId === row.subjectId).map((a) => a.type)); }), total, nextCursor: hasMore ? page.at(-1)!.id : null };
  },
  async get(userId: string, subjectId: string) {
    const subject = await owned(userId, subjectId);
    const entry = await db.collectionEntry.findUnique({ where: { userId_subjectId: { userId, subjectId } }, select: entryFields });
    if (!entry) return null;
    const revision = subject.revisions[0] ?? null;
    const artifacts = await db.artifact.findMany({ where: { publishStatus: 'published', subjectRevision: { subjectId } }, orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }], include: { subjectRevision: { select: { version: true } } } });
    const attempts = await db.practiceAttempt.findMany({ where: { userId, artifactId: { in: artifacts.map((a) => a.id) } }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { id: true, artifactId: true, stage: true, currentExerciseId: true, exerciseIds: true, createdAt: true, submittedAt: true, completedAt: true, artifact: { select: { subjectRevisionId: true } } } });
    const content = revision?.content as { attachmentIds?: unknown } | undefined;
    const sourceIds = [...new Set([...(Array.isArray(content?.attachmentIds) ? content.attachmentIds.filter((v): v is string => typeof v === 'string') : []), ...(revision?.originAttachmentId ? [revision.originAttachmentId] : [])])];
    const photos = await db.attachment.findMany({ where: { id: { in: sourceIds }, userId, status: 'ready' }, select: { id: true } });
    return { ...present({ ...entry, subject }, artifacts.map((a) => a.type)), subject: revision, attachmentIds: photos.map((a) => a.id),
      materials: artifacts.map((a) => { const lesson = (a.content as { lesson?: { title?: string; sections?: Array<{ id: string }> } }).lesson;
        return { id: a.id, type: a.type, version: a.version, title: a.type === 'lesson' ? lesson?.title || '图文讲解' : a.type === 'summary_card' ? (a.content as { summaryCard?: { title?: string } }).summaryCard?.title || '知识手记' : '配套练习', subjectRevisionId: a.subjectRevisionId, subjectVersion: a.subjectRevision.version,
          historical: a.subjectRevisionId !== revision?.id, sectionId: lesson?.sections?.[0]?.id ?? null }; }),
      attempts: attempts.map(({ exerciseIds, artifact, ...a }) => ({ ...a, exerciseCount: (exerciseIds as string[]).length, historicalMaterial: artifact.subjectRevisionId !== revision?.id })),
    };
  },
  async upsert(userId: string, subjectId: string, input: { note?: string; reviewStatus?: 'to_review' | 'reviewed' }) {
    const subject = await owned(userId, subjectId);
    if (!subject.revisions[0]?.confirmedAt) throw invalidFormat('请先核对学习内容');
    return db.collectionEntry.upsert({ where: { userId_subjectId: { userId, subjectId } },
      update: { removedAt: null, ...(input.note !== undefined ? { note: input.note } : {}), ...(input.reviewStatus ? { reviewStatus: input.reviewStatus } : {}) },
      create: { userId, subjectId, conversationId: subject.conversationId, note: input.note ?? null, reviewStatus: input.reviewStatus ?? 'to_review' }, select: entryFields });
  },
  async remove(userId: string, subjectId: string) {
    await owned(userId, subjectId);
    const result = await db.collectionEntry.updateMany({ where: { userId, subjectId }, data: { removedAt: new Date() } });
    if (!result.count) throw notFound('收藏');
    return { removed: true };
  },
};
