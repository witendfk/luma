<script setup lang="ts">
import { usePageViewport } from '@/composables/usePageViewport';
import { computed, ref, onScopeDispose } from 'vue';
import { onLoad, onShow, onHide, onUnload } from '@dcloudio/uni-app';
import { pageQueryValue } from '@/utils/query';
import { readNoteDraft, rememberNoteDraft, clearNoteDraft } from '@/utils/note-draft';
import { getCollection, saveCollection, removeCollection, type CollectionDetail } from '@/api/collections';
import type { CollectionMaterial } from '@luma/shared';
import { onSessionCleared, sessionVersion } from '@/utils/token';
import { previewRemoteAttachments } from '@/api/uploads';
import LumaIcon from '@/components/LumaIcon.vue';
import StudyText from '@/components/StudyText.vue';
const id = ref(''), item = ref<CollectionDetail | null>(null);
const loading = ref(true), error = ref(''), busy = ref(false), editing = ref(false), draft = ref(''), historyOpen = ref(false), draftSaved = ref(true);
let alive = true, epoch = 0;
const dirty = computed(() => editing.value && draft.value !== (item.value?.note ?? ''));
const practices = computed(() => item.value?.materials.filter((m) => m.type === 'exercise_set') ?? []);
const completed = computed(() => item.value?.attempts.filter((a) => a.stage === 'summary').length ?? 0);
const rounds = computed(() => (item.value?.attempts ?? []).map((attempt) => {
  const sameSet = item.value!.attempts.filter((a) => a.artifactId === attempt.artifactId);
  const setNumber = practices.value.findIndex((m) => m.id === attempt.artifactId) + 1;
  return { ...attempt, label: `${practices.value.length > 1 ? `题组 ${setNumber} · ` : ''}第 ${sameSet.length - sameSet.findIndex((a) => a.id === attempt.id)} 轮`, status: attempt.stage === 'summary' ? '已完成' : attempt.stage === 'review' ? '待讨论' : '作答中' };
}));
const date = (s: string) => { const d = new Date(s); return `${d.getMonth() + 1}月${d.getDate()}日`; };
onLoad((query) => { id.value = pageQueryValue(query?.id); });
onShow(() => { if (!editing.value) void load(); });
async function load(): Promise<void> {
  const version = ++epoch, session = sessionVersion(); loading.value = true; error.value = '';
  try { const row = await getCollection(id.value); if (!alive || version !== epoch || session !== sessionVersion()) return; item.value = row; if (!row) error.value = '这条学习记录暂时无法打开'; }
  catch (err) { if (alive && version === epoch && session === sessionVersion()) error.value = err instanceof Error ? err.message : '记录未能加载'; }
  finally { if (alive && version === epoch && session === sessionVersion()) loading.value = false; }
}
function remember(): void { if (editing.value) draftSaved.value = rememberNoteDraft(id.value, draft.value, item.value?.note ?? ''); }
onHide(remember);
onUnload(() => { remember(); alive = false; epoch++; });
onScopeDispose(onSessionCleared(() => { alive = false; epoch++; item.value = null; editing.value = false; draft.value = ''; historyOpen.value = false; }));
function edit(): void { if (busy.value || item.value?.removedAt) return; draft.value = readNoteDraft(id.value, item.value?.note ?? ''); editing.value = true; }
async function save(): Promise<void> {
  if (!item.value || busy.value || item.value.removedAt) return;
  remember(); busy.value = true; const text = draft.value, session = sessionVersion();
  try { await saveCollection(id.value, { note: text }); if (!alive || session !== sessionVersion()) return; item.value.note = text; clearNoteDraft(id.value); editing.value = false; uni.showToast({ title: '笔记已保存', icon: 'none' }); }
  catch (err) { if (alive && session === sessionVersion()) uni.showToast({ title: err instanceof Error ? err.message : '保存失败，文字仍保留', icon: 'none' }); }
  finally { if (alive && session === sessionVersion()) busy.value = false; }
}
function cancel(): void {
  if (busy.value) return;
  if (!dirty.value) { clearNoteDraft(id.value); editing.value = false; return; }
  uni.showModal({ title: '放弃这次修改？', content: '已保存的笔记会保留。', confirmText: '放弃修改', cancelText: '继续编辑', confirmColor: '#8d7b61', success: (res) => { if (res.confirm) { clearNoteDraft(id.value); editing.value = false; } } });
}
async function review(): Promise<void> {
  if (!item.value || busy.value || item.value.removedAt) return;
  busy.value = true; const next = item.value.reviewStatus === 'reviewed' ? 'to_review' : 'reviewed', session = sessionVersion();
  try { await saveCollection(id.value, { reviewStatus: next }); if (!alive || session !== sessionVersion()) return; item.value.reviewStatus = next; uni.showToast({ title: next === 'reviewed' ? '已标记为已复习' : '已放回待复习', icon: 'none' }); }
  catch (err) { if (alive && session === sessionVersion()) uni.showToast({ title: err instanceof Error ? err.message : '状态未能保存，请重试', icon: 'none' }); }
  finally { if (alive && session === sessionVersion()) busy.value = false; }
}
function openMaterial(material: CollectionMaterial): void {
  remember();
  uni.navigateTo({ url: `/pages/${material.type === 'lesson' ? 'reader' : material.type === 'summary_card' ? 'summary-card' : 'practice'}/index?artifactId=${encodeURIComponent(material.id)}` });
}
function materialNote(material: CollectionMaterial): string {
  const kind = material.type === 'lesson' ? '讲解' : material.type === 'summary_card' ? '知识手记' : '题组';
  const position = material.historical ? `原内容第 ${material.subjectVersion} 版` : material.type === 'lesson' ? '保留阅读位置' : material.type === 'summary_card' ? '查看学习总结' : '继续当前轮次';
  return `${kind} v${material.version} · ${position}`;
}
function openChat(): void {
  if (!item.value) return; remember();
  const row = item.value, source = row.source;
  const focus = source?.kind === 'exercise' && source.artifactId && source.attemptId ? `&artifactId=${encodeURIComponent(source.artifactId)}&artifactVersion=${source.artifactVersion ?? 1}&attemptId=${encodeURIComponent(source.attemptId)}&exerciseId=${encodeURIComponent(source.id)}` : source?.messageId ? `&messageId=${encodeURIComponent(source.messageId)}` : '';
  uni.navigateTo({ url: `/pages/chat/index?id=${encodeURIComponent(row.conversationId)}&topic=${encodeURIComponent(row.subjectId)}${focus}` });
}
function remove(): void {
  if (busy.value || !item.value) return;
  remember();
  uni.showModal({ title: '从题集移除？', content: '只取消收藏，原对话、笔记、讲解和练习记录都会保留。', confirmText: '移除收藏', cancelText: '保留', confirmColor: '#927c61', success: (res) => { if (res.confirm) void mutateRemoval(); } });
}
async function mutateRemoval(restore = false): Promise<void> {
  if (busy.value || !item.value) return;
  const session = sessionVersion(); busy.value = true;
  try { if (restore) await saveCollection(id.value, {}); else await removeCollection(id.value); if (!alive || session !== sessionVersion()) return; item.value.removedAt = restore ? null : new Date().toISOString(); uni.showToast({ title: restore ? '已重新收藏，笔记仍保留' : '已取消收藏', icon: 'none' }); if (!restore) uni.navigateBack(); }
  catch (err) { if (alive && session === sessionVersion()) uni.showToast({ title: err instanceof Error ? err.message : '操作未完成，请重试', icon: 'none' }); }
  finally { if (alive && session === sessionVersion()) busy.value = false; }
}
function viewRound(artifactId: string, roundId: string): void { remember(); historyOpen.value = false; uni.navigateTo({ url: `/pages/practice/index?artifactId=${encodeURIComponent(artifactId)}&attemptId=${encodeURIComponent(roundId)}` }); }
const { pageStyle } = usePageViewport();
</script>
<template>
  <view class="detail-page" :style="pageStyle">
    <view v-if="loading" class="unavailable"><text>正在找回学习记录…</text></view>
    <view v-else-if="error || !item" class="unavailable"><text>{{ error || '这条记录暂时无法打开' }}</text><button class="quiet text-action" @tap="load">重新加载</button></view>
    <scroll-view v-else class="detail-scroll" scroll-y enhanced :bounces="false" :show-scrollbar="false">
      <view class="detail-content">
        <view v-if="item.removedAt" class="removed-note"><text>这条记录已取消收藏，原内容与笔记仍保留。</text><button class="quiet text-action" :disabled="busy" @tap="mutateRemoval(true)">重新收藏</button></view>
        <view class="meta"><text>{{ item.type === 'knowledge' ? '知识点记录' : '收藏题目' }}</text><button class="quiet review-toggle" :disabled="busy || !!item.removedAt" @tap="review"><view class="status-dot" :class="{ done: item.reviewStatus === 'reviewed' }" />{{ item.reviewStatus === 'reviewed' ? '已复习 · 改为待复习' : '待复习 · 标记已复习' }}</button></view>
        <text class="title">{{ item.type === 'knowledge' ? '留住这一刻的理解' : '再看一次，慢慢想明白' }}</text><text v-if="item.tags.length" class="tags">{{ item.tags.join(' · ') }}</text>
        <view class="subject"><text class="section-label">{{ item.type === 'knowledge' ? '最初的困惑' : '回到题目' }}</text><StudyText :text="item.text" /><button v-if="item.attachmentIds.length" class="quiet text-action" @tap="previewRemoteAttachments(item.attachmentIds)"><LumaIcon name="photo" :size="14" />查看原图 · {{ item.attachmentIds.length }} 张</button></view>
        <view class="material-links">
          <button v-for="material in item.materials" :key="material.id" class="quiet material-link" @tap="openMaterial(material)"><view class="link-copy"><LumaIcon :name="material.type === 'lesson' ? 'book' : material.type === 'summary_card' ? 'bookmark' : 'practice'" :size="20" /><view class="link-text"><text class="link-title">{{ material.title }}</text><text class="link-note">{{ materialNote(material) }}</text></view></view><LumaIcon name="arrow-diagonal" :size="14" /></button>
          <text v-if="!item.materials.length" class="material-empty">还没有讲解或练习，可以回原对话继续问。</text>
        </view>
        <view class="notes"><view class="section-head"><text class="section-label">我的理解</text><button v-if="!editing && !item.removedAt" class="quiet text-action" :disabled="busy" @tap="edit">{{ item.note ? '编辑笔记' : '记一笔' }}</button></view><template v-if="editing"><textarea v-model="draft" class="note-input" :disabled="busy" :maxlength="2000" :show-confirm-bar="false" placeholder="记下哪里容易错，或用自己的话解释一下…" @input="remember" /><view class="note-actions"><text>{{ draft.length }}/2000 · {{ draftSaved ? '草稿留在本机' : '草稿未能保存，请勿退出' }}</text><button class="quiet text-action" :disabled="busy" @tap="cancel">取消</button><button class="quiet text-action save-note" :disabled="busy" @tap="save">{{ busy ? '保存中…' : '保存笔记' }}</button></view></template><view v-else class="note-text" :class="{ placeholder: !item.note }"><StudyText v-if="item.note" :text="item.note" /><text v-else>不用抄解析。写下让你突然想通的那一句。</text></view></view>
        <view v-if="practices.length" class="practice-history"><view class="section-head"><text class="section-label">练习记录</text><button v-if="rounds.length" class="quiet text-action" @tap="historyOpen = true">查看轮次</button></view><text class="history-note">{{ rounds.length ? `${rounds.length} 轮记录 · 已完成 ${completed} 轮 · 作答记录` : '还没有作答轮次，完成后会留在这里。' }}</text></view>
        <text class="review-note">复习状态由你手动确认，阅读或做对一次不会自动标记。</text>
        <view class="footer-links"><button class="quiet back-chat" @tap="openChat">回到原对话<LumaIcon name="arrow-diagonal" :size="13" /></button><button v-if="!item.removedAt" class="quiet remove" :disabled="busy" @tap="remove">移除收藏</button></view>
      </view>
    </scroll-view>
    <view v-if="historyOpen" class="history-layer luma-overlay"><view class="scrim" @tap="historyOpen = false" /><view class="history-sheet"><view class="section-head"><text class="section-label">练习轮次</text><button class="quiet close-history" aria-label="关闭练习轮次" @tap="historyOpen = false"><LumaIcon name="close" :size="18" /></button></view><scroll-view scroll-y class="history-list"><button v-for="round in rounds" :key="round.id" class="quiet history-item" @tap="viewRound(round.artifactId, round.id)"><view><text>{{ round.label }}{{ round.historicalMaterial ? ' · 历史材料' : '' }}</text><text class="history-date">{{ date(round.createdAt) }} · {{ round.exerciseCount }} 题</text></view><text>{{ round.status }}</text></button></scroll-view></view></view>
  </view>
</template>
<style scoped>
.detail-page { display:flex; flex-direction:column; overflow:hidden; background:#f8f7f2; color:#42573e; }
.quiet { margin:0; padding:0; border:0; background:transparent; border-radius:0; line-height:1.7; font-weight:400; }
.quiet::after { border:0; }
.detail-scroll { flex:1; height:0; min-height:0; }
.detail-content { padding:28rpx 38rpx max(36rpx,env(safe-area-inset-bottom)); }
.meta { display:flex; align-items:center; justify-content:space-between; color:#a18c6e; font-size:20rpx; }
.review-toggle { display:flex; align-items:center; gap:10rpx; min-height:88rpx; font-size:21rpx; color:#91a080; }
.status-dot { width:10rpx; height:10rpx; border-radius:50%; border:1rpx solid #b6bda8; }
.status-dot.done { background:#92a67c; border-color:#92a67c; }
.title { display:block; margin:16rpx 0 22rpx; font-family:'Songti SC','STSong',serif; font-size:42rpx; line-height:1.65; }
.tags { color:#98a68a; font-size:22rpx; }
.subject { margin-top:38rpx; padding:32rpx 0; border-top:1rpx solid #dfe6d5; }
.section-label { display:block; color:#728966; font-size:23rpx; }
.subject .section-label { margin-bottom:24rpx; }
.material-links { border-top:1rpx solid #e0e6d6; border-bottom:1rpx solid #e0e6d6; }
.material-link { display:flex; align-items:center; justify-content:space-between; width:100%; min-height:130rpx; text-align:left; }
.link-copy { display:flex; align-items:center; gap:24rpx; }
.link-title { display:block; color:#4c6845; font-size:27rpx; }
.link-note { display:block; margin-top:8rpx; color:#a1ab95; font-size:20rpx; }
.material-empty { display:block; padding:28rpx 0; font-size:23rpx; color:#a1ab95; line-height:1.9; }
.notes,.practice-history { margin-top:26rpx; }
.section-head { display:flex; align-items:center; justify-content:space-between; gap:20rpx; }
.text-action { display:flex; align-items:center; min-height:88rpx; color:#8b9e7b; font-size:22rpx; }
.note-text { display:block; white-space:pre-wrap; font-size:27rpx; color:#667d59; line-height:1.95; }
.note-text.placeholder { color:#a6af9a; font-size:24rpx; }
.note-input { width:100%; height:240rpx; box-sizing:border-box; padding:22rpx; border:1rpx solid #dfe5d5; border-radius:16rpx; background:#fdfcf8; color:#526b46; font-size:27rpx; line-height:1.9; }
.note-actions { display:flex; align-items:center; gap:24rpx; font-size:18rpx; color:#a6ae99; }
.note-actions text { flex:1; }
.save-note { color:#527147; }
.history-note,.review-note { display:block; color:#a0ac92; font-size:22rpx; line-height:1.9; }
.review-note { margin-top:48rpx; font-size:20rpx; }
.footer-links { display:flex; align-items:center; justify-content:space-between; margin-top:22rpx; border-top:1rpx solid #e0e6d6; }
.back-chat { display:flex; gap:12rpx; align-items:center; min-height:100rpx; color:#6b855d; font-size:24rpx; }
.remove { min-height:100rpx; font-size:21rpx; color:#ab9678; }
.unavailable { padding:100rpx 40rpx; font-size:28rpx; color:#92a082; text-align:center; }
.unavailable text { display:block; margin-top:26rpx; }
.history-layer { position:fixed; inset:0; z-index:120; }
.scrim { position:absolute; inset:0; background:rgba(38,51,40,.24); }
.history-sheet { position:absolute; bottom:0; left:0; right:0; padding:26rpx 38rpx max(36rpx,env(safe-area-inset-bottom)); border-radius:28rpx 28rpx 0 0; background:#fafbf7; }
.close-history { display:flex; align-items:center; justify-content:center; width:80rpx; height:80rpx; }
.history-list { max-height:50vh; max-height:calc(var(--luma-viewport-height, 100vh) * .5); }
.history-item { display:flex; align-items:center; justify-content:space-between; width:100%; padding:26rpx 0; border-top:1rpx solid #e1e7d8; color:#7f936f; font-size:23rpx; }
.link-text { min-width:0; }
.link-copy { min-width:0; flex:1; padding-right:24rpx; }
.link-title { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.history-date { display:block; margin-top:8rpx; font-size:20rpx; color:#a1ab95; }
.removed-note { font-size:23rpx; color:#9b8874; line-height:1.9; }
</style>
