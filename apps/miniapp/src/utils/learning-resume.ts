import type { LearningResume } from '@luma/shared';
import { request } from '@/utils/request';
export const getLearningResume = (id: string) => request<LearningResume>({ method: 'GET', path: `/api/conversations/${encodeURIComponent(id)}/resume` });
export function resumeUrl(target: LearningResume): string {
  if (target.destination === 'reader' && target.artifactId && target.sectionId) return `/pages/reader/index?artifactId=${encodeURIComponent(target.artifactId)}&sectionId=${encodeURIComponent(target.sectionId)}`;
  if (target.destination === 'practice' && target.artifactId && target.attemptId) return `/pages/practice/index?artifactId=${encodeURIComponent(target.artifactId)}&attemptId=${encodeURIComponent(target.attemptId)}`;
  return `/pages/chat/index?id=${encodeURIComponent(target.conversationId)}${target.subjectId ? `&topic=${encodeURIComponent(target.subjectId)}` : ''}`;
}
