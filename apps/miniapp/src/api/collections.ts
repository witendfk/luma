import type { CollectionView, CollectionDetail, ReviewStatus } from '@luma/shared';
import { request } from '@/utils/request';
import { queryString } from '@/utils/query';
export type { CollectionView, CollectionDetail };
export interface CollectionQuery {
  view?: 'all' | 'question' | 'knowledge' | 'lesson' | 'practice' | 'summary_card';
  keyword?: string; reviewStatus?: ReviewStatus; cursor?: string; limit?: number;
}
export function listCollections(query: CollectionQuery = {}): Promise<{ items: CollectionView[]; total: number; nextCursor: string | null }> {
  const qs = queryString({ ...query });
  return request({ method: 'GET', path: `/api/collections${qs ? `?${qs}` : ''}` });
}
export function saveCollection(subjectId: string, input: { note?: string; reviewStatus?: ReviewStatus }): Promise<void> {
  return request<void>({ method: 'PUT', path: `/api/collections/${encodeURIComponent(subjectId)}`, data: input });
}
export function removeCollection(subjectId: string): Promise<void> {
  return request<void>({ method: 'DELETE', path: `/api/collections/${encodeURIComponent(subjectId)}` });
}
export function getCollection(subjectId: string): Promise<CollectionDetail | null> {
  return request({ method: 'GET', path: `/api/collections/${encodeURIComponent(subjectId)}` });
}
