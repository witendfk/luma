<script setup lang="ts">
import { usePageViewport } from '@/composables/usePageViewport';
import { ref } from 'vue';
import { onLoad, onUnload } from '@dcloudio/uni-app';
import { request } from '@/utils/request';
import { API_BASE } from '@/config';
import { getToken, sessionVersion } from '@/utils/token';
import { previewAttachment } from '@/utils/attachments';
import CollectionAction from '@/components/CollectionAction.vue';
import LumaIcon from '@/components/LumaIcon.vue';
interface Card { title: string; overview: string; points: Array<{ title: string; text: string }>; pitfall?: string; source?: { artifactId?: string } }
const card = ref<Card | null>(null), image = ref(''), loading = ref(true), error = ref(''), subjectId = ref('');
let artifactId = '', conversationId = '', alive = true, epoch = 0;
const { pageStyle } = usePageViewport();
onLoad((query) => { artifactId = query?.artifactId ?? ''; void load(); });
onUnload(() => { alive = false; epoch++; });
async function load(): Promise<void> {
  const current = ++epoch, session = sessionVersion(), token = getToken();
  loading.value = true; error.value = ''; card.value = null; image.value = ''; subjectId.value = '';
  try {
    if (!artifactId || !token) throw new Error('请登录后打开知识手记');
    const result = await request<{ type: string; publishStatus: string; subjectId: string; conversationId: string; imagePath: string; content: { summaryCard: Card } }>({ method: 'GET', path: `/api/artifacts/${encodeURIComponent(artifactId)}` });
    if (!alive || current !== epoch || session !== sessionVersion()) return;
    if (result.type !== 'summary_card' || result.publishStatus !== 'published' || result.imagePath !== `/api/artifacts/${artifactId}/images/0`) throw new Error('手记尚未准备好');
    const local = await new Promise<string>((resolve, reject) => uni.downloadFile({ url: API_BASE + result.imagePath,
      header: { Authorization: `Bearer ${token}` }, timeout: 30_000,
      success: (res) => res.statusCode === 200 ? resolve(res.tempFilePath) : reject(new Error('手记图片暂未载入，请重试')),
      fail: () => reject(new Error('手记图片加载失败，请重试')) }));
    if (!alive || current !== epoch || session !== sessionVersion()) return;
    card.value = result.content.summaryCard; image.value = local; subjectId.value = result.subjectId; conversationId = result.conversationId;
  } catch (err) { if (alive && current === epoch && session === sessionVersion()) error.value = err instanceof Error ? err.message : '手记读取失败'; }
  finally { if (alive && current === epoch) loading.value = false; }
}
function zoom(): void { if (image.value) previewAttachment([{ id: 'summary', path: image.value, name: '知识手记' }], 0); }
function source(): void {
  if (card.value?.source?.artifactId) uni.navigateTo({ url: `/pages/reader/index?artifactId=${encodeURIComponent(card.value.source.artifactId)}` });
  else uni.navigateTo({ url: `/pages/chat/index?id=${encodeURIComponent(conversationId)}&topic=${encodeURIComponent(subjectId.value)}` });
}
</script>
<template>
  <view class="summary-page" :style="pageStyle">
    <CollectionAction v-if="subjectId && card" :subject-id="subjectId" label="收藏知识点" />
    <view v-if="loading" class="state"><view class="ring" /><text>正在打开知识手记…</text></view>
    <view v-else-if="error" class="state"><text>{{ error }}</text><button @tap="load">重新加载</button></view>
    <scroll-view v-else-if="card" class="summary-scroll" scroll-y>
      <view class="sheet"><text class="eyebrow">LEARNING SKETCHBOOK</text><text class="title">{{ card.title }}</text>
        <view class="image-card" @tap="zoom"><image class="summary-image" :src="image" mode="widthFix" @error="error = '图片未能显示，请重新加载'" /><view class="zoom-note"><LumaIcon name="photo" :size="13" /><text>点击放大 · 查看完整手记</text></view></view>
        <button class="source" @tap="source"><text>{{ card.source?.artifactId ? '回看来源讲解' : '回到本次学习对话' }}</text><LumaIcon name="arrow-diagonal" :size="14" /></button>
      </view>
    </scroll-view>
  </view>
</template>
<style scoped>
.summary-page { display:flex; flex-direction:column; background:#f8f7f2; color:#40543e; overflow:hidden; }
button { margin:0; border:0; background:transparent; font-weight:400; line-height:1.7; color:#617b55; }
button::after { border:0; }
.summary-scroll { flex:1; min-height:0; height:0; }
.sheet { padding:30rpx 36rpx max(56rpx,env(safe-area-inset-bottom)); }
.eyebrow { display:block; color:#a18763; font-size:18rpx; letter-spacing:4rpx; }
.title { display:block; margin:18rpx 0 24rpx; font-size:42rpx; font-weight:500; line-height:1.5; }
.overview { color:#819075; margin-bottom:32rpx; }
.image-card { overflow:hidden; border:1rpx solid #e1e6d9; border-radius:20rpx; background:#fbfcf7; }
.summary-image { display:block; width:100%; }
.zoom-note { display:flex; align-items:center; justify-content:center; gap:10rpx; padding:20rpx; color:#8c9b7e; font-size:21rpx; }
.point { margin-top:32rpx; }
.point-title { display:block; margin-bottom:12rpx; font-size:27rpx; color:#526d48; }
.pitfall { margin-top:36rpx; padding:24rpx; background:#f0f1e7; border-radius:14rpx; }
.source { display:flex; justify-content:space-between; align-items:center; width:100%; padding:32rpx 0 10rpx; font-size:24rpx; }
.state { flex:1; display:flex; align-items:center; justify-content:center; flex-direction:column; gap:24rpx; padding:40rpx; color:#8b997f; font-size:25rpx; }
.state button { padding:14rpx 0; font-size:24rpx; }
.ring { width:30rpx; height:30rpx; border:3rpx solid #dfe5d7; border-top-color:#849b72; border-radius:50%; animation:spin 1s linear infinite; }
@keyframes spin { to { transform:rotate(360deg); } }
</style>
