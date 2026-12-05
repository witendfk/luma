import { ref, onScopeDispose } from 'vue';
import { defineStore } from 'pinia';
import { listCollections, type CollectionView } from '@/api/collections';
import { getToken, onSessionCleared, sessionVersion } from '@/utils/token';

export const useNotebookStore = defineStore('notebook', () => {
  const items = ref<CollectionView[]>([]), total = ref(0), nextCursor = ref<string | null>(null);
  const keyword = ref(''), view = ref<'all' | 'lesson' | 'practice' | 'summary_card'>('all'), status = ref<'all' | 'to_review' | 'reviewed'>('all');
  const loading = ref(false), error = ref(''), loaded = ref(false);
  let epoch = 0;
  function reset(): void { epoch++; items.value = []; total.value = 0; nextCursor.value = null; keyword.value = ''; view.value = 'all'; status.value = 'all'; loading.value = false; error.value = ''; loaded.value = false; }
  onScopeDispose(onSessionCleared(reset));
  async function load(more = false): Promise<void> {
    if (!getToken() || (more && (loading.value || !nextCursor.value))) return;
    const version = ++epoch, session = sessionVersion();
    const current = () => version === epoch && session === sessionVersion();
    loading.value = true; error.value = '';
    if (!more) { items.value = []; nextCursor.value = null; loaded.value = false; }
    try {
      const result = await listCollections({ view: view.value, keyword: keyword.value.trim(), reviewStatus: status.value === 'all' ? undefined : status.value, cursor: more ? nextCursor.value! : undefined });
      if (!current()) return;
      const rows = more ? [...items.value, ...result.items] : result.items;
      items.value = rows.filter((row, i) => rows.findIndex((r) => (r.collectionKey ?? r.subjectId) === (row.collectionKey ?? row.subjectId)) === i);
      total.value = result.total; nextCursor.value = result.nextCursor; loaded.value = true;
    } catch (err) { if (current()) error.value = err instanceof Error ? err.message : '学习记录未能加载'; }
    finally { if (current()) loading.value = false; }
  }
  return { items, total, nextCursor, keyword, view, status, loading, loaded, error, load, reset };
});
