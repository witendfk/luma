import type { LearningResume } from '@luma/shared';
import { db } from '../lib/db';
import { invalidFormat } from '../lib/errors';
import { conversationService } from './conversation.service';

/** Read-only resume projection; never focuses a subject, starts an attempt or reveals an answer. */
export async function learningResume(userId: string, conversationId: string): Promise<LearningResume> {
  const detail = await conversationService.get(userId, conversationId);
  if (detail.conversation.archivedAt) throw invalidFormat('这段对话已归档，请从归档中查看');
  const recent = await db.learningProgress.findFirst({ where: { conversationId }, orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }], select: { subjectId: true, destination: true } });
  const subject = detail.subjects.find((s) => s.id === recent?.subjectId) ?? detail.subjects.find((s) => s.id === detail.conversation.activeSubjectId);
  const fallback: LearningResume = { conversationId, subjectId: subject?.id ?? null, destination: 'chat', label: subject?.revision?.confirmedAt ? '继续对话' : '继续核对内容' };
  const progress = subject?.progress;
  if (!progress || progress.destination === 'chat') return recent && recent.destination !== 'chat' ? { ...fallback, notice: '上次的材料或位置已变化，已回到对话' } : fallback;
  const artifact = await db.artifact.findFirst({ where: { id: progress.currentArtifactId ?? '', conversationId, subjectRevisionId: subject!.revision!.id, publishStatus: 'published' } });
  if (!artifact) return { ...fallback, notice: '上次的材料已变化，已回到对话' };
  if (progress.destination === 'reader' && artifact.type === 'lesson') {
    const section = (artifact.content as { lesson?: { sections?: Array<{ id: string; heading: string }> } }).lesson?.sections?.find((s) => s.id === progress.currentSectionId);
    if (section) return { ...fallback, destination: 'reader', artifactId: artifact.id, sectionId: section.id, label: `继续阅读 · ${section.heading}` };
  }
  if (progress.destination === 'practice' && artifact.type === 'exercise_set') {
    // A stale pointer must not reopen an old round as the current practice.
    const attempt = await db.practiceAttempt.findFirst({ where: { userId, artifactId: artifact.id }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
    if (attempt) {
      const ids = attempt.exerciseIds as string[], index = Math.max(0, ids.indexOf(attempt.currentExerciseId ?? ''));
      return { ...fallback, destination: 'practice', artifactId: artifact.id, attemptId: attempt.id,
        label: attempt.stage === 'doing' ? `继续作答 · 第 ${index + 1} / ${ids.length} 题` : attempt.stage === 'review' ? '继续对照自评' : '回看本轮练习反馈' };
    }
  }
  return { ...fallback, notice: '上次的位置暂时无法恢复，已回到对话' };
}
