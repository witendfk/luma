import assert from 'node:assert/strict';
import test from 'node:test';
import { miniappSandbox, storageMock } from './helpers/miniapp';

test('真实错题本store：组合筛选、分页去重、失败保留与账号切换拒绝迟到响应', async () => {
  const storage = storageMock(); storage.setStorageSync('luma_token', 'a');
  let fail = false, delayed: ((value: unknown) => void) | undefined;
  const calls: any[] = [];
  const sandbox = miniappSandbox({ '@/api/collections': { listCollections: async (query: any) => {
    calls.push(query);
    if (query.keyword === 'delay') return new Promise((r) => { delayed = r; });
    if (fail) throw new Error('网络失败');
    return { items: query.cursor ? [{ subjectId: 's1' }, { subjectId: 's2' }] : [{ subjectId: 's1' }], total: 2, nextCursor: query.cursor ? null : 'cursor' };
  } } }, { uni: storage, Error });
  const { createPinia, setActivePinia } = sandbox.require('pinia'), { effectScope } = sandbox.require('vue');
  setActivePinia(createPinia()); const scope = effectScope();
  const store = scope.run(() => sandbox.load('@/stores/notebook').useNotebookStore());
  try {
    store.keyword = '间隔'; store.view = 'practice'; store.status = 'reviewed';
    await store.load();
    assert.equal(calls[0].keyword, '间隔'); assert.equal(calls[0].view, 'practice'); assert.equal(calls[0].reviewStatus, 'reviewed');
    await store.load(true); assert.equal(store.items.length, 2); assert.equal(store.nextCursor, null);
    store.view = 'all'; await store.load(); assert.equal(calls.at(-1).view, 'all', '基础视角包括知识点收藏');
    store.view = 'summary_card'; await store.load(); assert.equal(calls.at(-1).view, 'summary_card', '手记筛选沿用服务端真实材料归属');
    fail = true; await store.load(true); assert.equal(store.items.length, 1); assert.equal(store.error, '网络失败');
    fail = false; store.keyword = 'delay'; const pending = store.load();
    sandbox.load('@/utils/token').clearToken();
    delayed!({ items: [{ subjectId: 'old-user' }], total: 9, nextCursor: null }); await pending;
    assert.equal(store.items.length, 0); assert.equal(store.total, 0); assert.equal(store.keyword, '');
  } finally { scope.stop(); }
});

test('精准续学URL保留对象、材料、章节及轮次，笔记草稿退出清理', () => {
  const storage = storageMock();
  const sandbox = miniappSandbox({ '@/utils/request': { request: () => undefined } }, { uni: storage });
  const { resumeUrl } = sandbox.load('@/utils/learning-resume');
  assert.equal(resumeUrl({ conversationId: 'c', subjectId: 's', destination: 'chat' }), '/pages/chat/index?id=c&topic=s');
  assert.equal(resumeUrl({ conversationId: 'c', destination: 'reader', artifactId: 'l', sectionId: 'step' }), '/pages/reader/index?artifactId=l&sectionId=step');
  assert.equal(resumeUrl({ conversationId: 'c', destination: 'practice', artifactId: 'p', attemptId: 'r' }), '/pages/practice/index?artifactId=p&attemptId=r');
  const notes = sandbox.load('@/utils/note-draft');
  notes.rememberNoteDraft('s', '', '已保存'); assert.equal(notes.readNoteDraft('s', '已保存'), '');
  sandbox.load('@/utils/token').clearToken(); assert.equal(notes.readNoteDraft('s', '已保存'), '已保存');
});
