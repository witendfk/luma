<script setup lang="ts">
import { computed, onScopeDispose, ref, watch } from 'vue';
import type { ContentBlock, TeachingReply } from '@luma/shared';
import { normalizeMathPresentation } from '@luma/shared';
import { UI_MOCK } from '@/config';
import { completedMathPrefix, pendingContentNodes } from '@/utils/study-content';
import { contentRenderKey, readContentRender, renderContent } from '@/utils/content-render-cache';
import { onSessionCleared, sessionVersion } from '@/utils/token';
const props = withDefaults(defineProps<{ text?: string; content?: TeachingReply; streaming?: boolean }>(), { text: '' });
const blocks = ref<ContentBlock[]>([]);
const failed = ref(false);
const renderedPrefix = ref('');
const displayText = computed(() => normalizeMathPresentation(props.streaming ? props.text.replace(/^formula:[^\n]*$/gm, '〔公式排版中…〕') : props.text));
let renderTimer: ReturnType<typeof setTimeout> | undefined;
let revision = 0;
let shownKey = ''; // 当前已显示（或无需排版而跳过）的内容 key
async function typeset(): Promise<void> {
  const source = props.streaming ? completedMathPrefix(displayText.value) : displayText.value;
  const content = props.streaming ? undefined : props.content;
  const version = ++revision, session = sessionVersion(), key = contentRenderKey(source, content);
  failed.value = false;
  if (UI_MOCK || (!content && !/\$|\\\(|\\\[/.test(source))) { if (!props.streaming) { shownKey = key; blocks.value = []; renderedPrefix.value = ''; } return; }
  if (key === shownKey && blocks.value.length) return;
  const cached = readContentRender(key);
  // 命中缓存：同步赋值，不清空、不发请求，不闪“公式排版中”。
  if (cached) { shownKey = key; blocks.value = cached.blocks; renderedPrefix.value = source; failed.value = cached.failed; return; }
  try {
    const result = await renderContent(key, source, content);
    if (version === revision && session === sessionVersion()) { shownKey = result.failed ? '' : key; blocks.value = result.blocks; renderedPrefix.value = source; failed.value = result.failed; }
  } catch { if (version === revision && session === sessionVersion()) failed.value = true; }
}
watch(() => [props.text, props.streaming, props.content] as const, () => {
  // refresh() 每次都换一批新的消息对象；内容没变就不重新排版。
  if (contentRenderKey(props.text, props.content) === shownKey) return;
  if (props.streaming) { if (!renderTimer) renderTimer = setTimeout(() => { renderTimer = undefined; void typeset(); }, 200); }
  else { clearTimeout(renderTimer); renderTimer = undefined; void typeset(); }
}, { immediate: true });
onScopeDispose(onSessionCleared(() => { revision++; shownKey = ''; blocks.value = []; renderedPrefix.value = ''; failed.value = false; clearTimeout(renderTimer); }));
onScopeDispose(() => { revision++; clearTimeout(renderTimer); });
const nodes = computed(() => pendingContentNodes(displayText.value, failed.value));
const tail = computed(() => blocks.value.length && displayText.value.startsWith(renderedPrefix.value) ? pendingContentNodes(displayText.value.slice(renderedPrefix.value.length)) : []);
</script>
<template><view class="study-text"><template v-if="blocks.length"><template v-for="(block, index) in blocks" :key="index"><rich-text v-if="block.kind === 'text'" :nodes="block.nodes" :selectable="true" /><scroll-view v-else class="display-formula" scroll-x><image class="formula-image" :src="block.src" :style="{ width: block.width + 'px', height: block.height + 'px' }" :aria-label="block.fallback" /></scroll-view></template><rich-text v-if="tail.length" :nodes="tail" :selectable="true" /></template><rich-text v-else :nodes="nodes" :selectable="true" /><button v-if="failed && !streaming" class="typeset-retry" @tap="typeset">公式排版暂不可用 · 重试</button></view></template>
<style scoped>
.study-text { display:block; font-size:inherit; line-height:inherit; color:inherit; }
.display-formula { width:100%; margin:20rpx 0; white-space:nowrap; }
.formula-image { display:inline-block; vertical-align:middle; }
.typeset-retry { display:inline-block; margin:8rpx 0; padding:0; border:0; background:transparent; color:#718364; font-size:23rpx; line-height:1.8; }
.typeset-retry::after { border:0; }
</style>
