<script setup lang="ts">
import { computed, onScopeDispose, ref, watch } from 'vue';
import type { ContentBlock, TeachingReply } from '@luma/shared';
import { UI_MOCK } from '@/config';
import { pendingContentNodes } from '@/utils/study-content';
import { contentRenderKey, readContentRender, renderContent } from '@/utils/content-render-cache';
import { onSessionCleared, sessionVersion } from '@/utils/token';
const props = withDefaults(defineProps<{ text?: string; content?: TeachingReply; streaming?: boolean }>(), { text: '' });
const blocks = ref<ContentBlock[]>([]);
const failed = ref(false);
let revision = 0;
let shownKey = ''; // 当前已显示（或无需排版而跳过）的内容 key
async function typeset(): Promise<void> {
  const version = ++revision, session = sessionVersion(), key = contentRenderKey(props.text, props.content);
  failed.value = false;
  if (UI_MOCK || (!props.content && !/\$|\\\(|\\\[/.test(props.text))) { shownKey = key; blocks.value = []; return; }
  // 流式期间不排版，也不记 key：结束时同样的内容仍会再触发一次。
  if (props.streaming) { blocks.value = []; return; }
  const cached = readContentRender(key);
  // 命中缓存：同步赋值，不清空、不发请求，不闪“公式排版中”。
  if (cached) { shownKey = key; blocks.value = cached.blocks; failed.value = cached.failed; return; }
  shownKey = key; blocks.value = [];
  try {
    const result = await renderContent(key, props.text, props.content);
    if (version === revision && session === sessionVersion()) { blocks.value = result.blocks; failed.value = result.failed; }
  } catch { if (version === revision && session === sessionVersion()) failed.value = true; }
}
watch(() => [props.text, props.streaming, props.content] as const, () => {
  // refresh() 每次都换一批新的消息对象；内容没变就不重新排版。
  if (contentRenderKey(props.text, props.content) === shownKey) return;
  void typeset();
}, { immediate: true });
onScopeDispose(onSessionCleared(() => { revision++; shownKey = ''; blocks.value = []; failed.value = false; }));
onScopeDispose(() => { revision++; });
const nodes = computed(() => pendingContentNodes(props.text, failed.value));
</script>
<template><view class="study-text"><template v-if="blocks.length"><template v-for="(block, index) in blocks" :key="index"><rich-text v-if="block.kind === 'text'" :nodes="block.nodes" :selectable="true" /><scroll-view v-else class="display-formula" scroll-x><image class="formula-image" :src="block.src" :style="{ width: block.width + 'px', height: block.height + 'px' }" :aria-label="block.fallback" /></scroll-view></template></template><rich-text v-else :nodes="nodes" :selectable="true" /><button v-if="failed && !streaming" class="typeset-retry" @tap="typeset">公式排版暂不可用 · 重试</button></view></template>
<style scoped>
.study-text { display:block; font-size:inherit; line-height:inherit; color:inherit; }
.display-formula { width:100%; margin:20rpx 0; white-space:nowrap; }
.formula-image { display:inline-block; vertical-align:middle; }
.typeset-retry { display:inline-block; margin:8rpx 0; padding:0; border:0; background:transparent; color:#718364; font-size:23rpx; line-height:1.8; }
.typeset-retry::after { border:0; }
</style>
