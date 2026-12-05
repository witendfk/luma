<script setup lang="ts">
import { usePageViewport } from '@/composables/usePageViewport';
import { watch, onScopeDispose } from 'vue';
import { onShow, onHide } from '@dcloudio/uni-app';
import LumaIcon from '@/components/LumaIcon.vue';
import { studyPreview } from '@/utils/study-content';
import { getToken } from '@/utils/token';
import { useNotebookStore } from '@/stores/notebook';
const notebook = useNotebookStore();
const views = [{ id: 'all' as const, label: '全部' }, { id: 'lesson' as const, label: '讲解' }, { id: 'practice' as const, label: '练习' }, { id: 'summary_card' as const, label: '手记' }];
const states = [{ id: 'all' as const, label: '全部状态' }, { id: 'to_review' as const, label: '待复习' }, { id: 'reviewed' as const, label: '已复习' }];
let timer: ReturnType<typeof setTimeout> | undefined, visible = false;
onShow(() => { visible = true; if (!getToken()) { uni.reLaunch({ url: '/pages/login/index' }); return; } clearTimeout(timer); void notebook.load(); });
onHide(() => { visible = false; clearTimeout(timer); });
onScopeDispose(() => clearTimeout(timer));
watch(() => [notebook.keyword, notebook.view, notebook.status], () => { clearTimeout(timer); if (visible) timer = setTimeout(() => void notebook.load(), 250); });
function open(id: string): void { uni.navigateTo({ url: `/pages/notebook/detail?id=${encodeURIComponent(id)}` }); }
function goHome(): void { uni.switchTab({ url: '/pages/home/index' }); }
function clear(): void { notebook.keyword = ''; notebook.status = 'all'; }
const { pageStyle } = usePageViewport();
</script>
<template>
  <view class="notebook-page" :style="pageStyle">
    <view class="heading"><text class="eyebrow">MY COLLECTION</text><view class="title-row"><text class="title">把想明白的，留下来。</text><text class="count">{{ notebook.total }} 条</text></view><text class="caption">留住卡住的地方，也留住自己的理解。</text></view>
    <view class="tools">
      <view class="search"><LumaIcon name="search" :size="18" /><input v-model="notebook.keyword" class="search-input" :maxlength="60" placeholder="搜索题目或知识点" confirm-type="search" @confirm="notebook.load()" /><button v-if="notebook.keyword" class="quiet clear" aria-label="清空搜索" @tap="notebook.keyword = ''"><LumaIcon name="close" :size="14" /></button></view>
      <view class="views"><button v-for="item in views" :key="item.id" class="quiet view-tab" :class="{ active: notebook.view === item.id }" @tap="notebook.view = item.id">{{ item.label }}</button></view>
      <view class="filters"><view class="status-filters"><button v-for="item in states" :key="item.id" class="quiet filter" :class="{ selected: notebook.status === item.id }" @tap="notebook.status = item.id">{{ item.label }}</button></view><text class="result-count">{{ notebook.loading && !notebook.items.length ? '加载中…' : `${notebook.items.length}${notebook.nextCursor ? '+' : ''} 条记录` }}</text></view>
    </view>
    <scroll-view class="records-scroll" scroll-y enhanced :bounces="false" :show-scrollbar="false" @scrolltolower="notebook.load(true)">
      <view class="records">
        <view v-if="notebook.error" class="empty"><text>{{ notebook.error }}</text><button class="quiet empty-action" :disabled="notebook.loading" @tap="notebook.load(!!notebook.items.length)">重新加载</button></view>
        <view v-else-if="notebook.loading && !notebook.items.length" class="empty"><text>正在找回学习记录…</text></view>
        <view v-else-if="notebook.loaded && !notebook.total" class="empty"><LumaIcon name="bookmark" :size="28" /><text>把值得回看的内容留在这里</text><text class="empty-note">在对话、讲解或练习中收藏题目，<br />就能回来继续阅读和练习。</text><button class="quiet empty-action" @tap="goHome">去学习对话</button></view>
        <view v-else-if="notebook.loaded && !notebook.items.length" class="empty"><text>暂时没有匹配的记录</text><text class="empty-note">试试其他关键词，或切换查看视角。</text><button class="quiet empty-action" @tap="clear">清除搜索与复习筛选</button></view>
        <button v-for="item in notebook.items" :key="item.collectionKey ?? item.subjectId" class="quiet record" @tap="open(item.collectionKey ?? item.subjectId)"><view class="record-meta"><text>{{ item.type === 'knowledge' ? '知识点记录' : '收藏题目' }}</text><text :class="{ reviewed: item.reviewStatus === 'reviewed' }">{{ item.reviewStatus === 'reviewed' ? '已复习' : '待复习' }}</text></view><text class="record-title">{{ studyPreview(item.title) }}</text><view class="record-bottom"><text>{{ item.tags.join(' · ') || '按自己的节奏回看' }}</text><view class="materials"><LumaIcon v-if="item.hasLesson" name="book" :size="14" /><LumaIcon v-if="item.hasSummary" name="bookmark" :size="14" /><LumaIcon v-if="item.hasPractice" name="practice" :size="14" /></view></view></button>
        <button v-if="notebook.nextCursor && !notebook.error" class="quiet empty-action more" :disabled="notebook.loading" @tap="notebook.load(true)">{{ notebook.loading ? '加载中…' : '查看更多' }}</button>
      </view>
    </scroll-view>
  </view>
</template>
<style scoped>
.notebook-page { display:flex; flex-direction:column; overflow:hidden; color:#40553d; background:#f8f7f2; }
.quiet { margin:0; padding:0; border:0; background:transparent; border-radius:0; line-height:1.7; font-weight:400; }
.quiet::after { border:0; }
.heading { padding:40rpx 38rpx 28rpx; flex-shrink:0; }
.eyebrow { display:block; color:#a28c6c; letter-spacing:4rpx; font-size:18rpx; }
.title-row { display:flex; align-items:baseline; gap:12rpx; justify-content:space-between; margin:20rpx 0 16rpx; }
.title { font-family:'Songti SC','STSong',serif; font-size:40rpx; line-height:1.6; }
.count { color:#9aa58e; font-size:21rpx; flex-shrink:0; }
.caption { color:#98a38b; font-size:23rpx; }
.tools { padding:0 38rpx; flex-shrink:0; }
.search { display:flex; align-items:center; gap:16rpx; padding:0 22rpx; height:82rpx; background:#efefe7; border-radius:18rpx; }
.search-input { flex:1; min-width:0; font-size:25rpx; color:#52674a; }
.clear { display:flex; align-items:center; justify-content:center; width:60rpx; height:76rpx; }
.views { display:flex; gap:46rpx; margin-top:24rpx; border-bottom:1rpx solid #e1e7d9; }
.view-tab { position:relative; min-height:88rpx; padding:18rpx 4rpx; color:#a0aa94; font-size:28rpx; }
.view-tab.active { color:#486140; }
.view-tab.active::before { content:''; position:absolute; bottom:0; left:20%; right:20%; height:3rpx; background:#748c64; }
.filters { display:flex; align-items:center; justify-content:space-between; gap:10rpx; }
.status-filters { display:flex; gap:28rpx; }
.filter { display:flex; align-items:center; min-height:82rpx; color:#a3ad97; font-size:22rpx; }
.filter.selected { color:#637c54; }
.result-count { font-size:19rpx; color:#a6af9c; }
.records-scroll { flex:1; height:0; min-height:0; }
.records { padding:0 38rpx max(30rpx,env(safe-area-inset-bottom)); }
.record { display:block; width:100%; text-align:left; padding:30rpx 0; border-bottom:1rpx solid #e2e8d9; }
.record-meta { display:flex; justify-content:space-between; color:#aa987c; font-size:19rpx; }
.record-meta .reviewed { color:#9ca88e; }
.record-title { display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:3; overflow:hidden; margin:16rpx 0 12rpx; font-size:29rpx; color:#435b3d; line-height:1.8; }
.record-stem { display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:2; overflow:hidden; color:#8d9a81; font-size:24rpx; line-height:1.85; }
.record-bottom { display:flex; justify-content:space-between; gap:20rpx; align-items:center; margin-top:22rpx; color:#9fac92; font-size:20rpx; }
.materials { display:flex; gap:18rpx; }
.empty { display:flex; align-items:center; flex-direction:column; gap:28rpx; padding:90rpx 10rpx; text-align:center; color:#7e9270; font-size:28rpx; }
.empty-note { color:#a0aa94; font-size:23rpx; line-height:1.9; }
.empty-action { min-height:88rpx; color:#71875f; font-size:24rpx; }
</style>
