<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { onShow } from '@dcloudio/uni-app';
import { getCollection, saveCollection } from '@/api/collections';
import { sessionVersion } from '@/utils/token';
import LumaIcon from './LumaIcon.vue';
const props = defineProps<{ subjectId: string; collectionKey?: string; label?: string }>();
const key = computed(() => props.collectionKey ?? props.subjectId);
const saved = ref(false), busy = ref(false);
let epoch = 0;
async function refresh(): Promise<void> {
  const version = ++epoch, session = sessionVersion(), id = key.value;
  saved.value = false;
  if (!id) return;
  try { const row = await getCollection(id); if (version === epoch && session === sessionVersion() && key.value === id) saved.value = !!row && !row.removedAt; } catch { /* Explicit save remains retryable. */ }
}
watch(() => key.value, () => void refresh(), { immediate: true });
onShow(() => void refresh());
async function save(): Promise<void> {
  if (busy.value || !key.value) return;
  if (saved.value) { uni.navigateTo({ url: `/pages/notebook/detail?id=${encodeURIComponent(key.value)}` }); return; }
  busy.value = true; const id = key.value, session = sessionVersion();
  try { await saveCollection(id, {}); if (session === sessionVersion() && key.value === id) { saved.value = true; uni.showToast({ title: '已收藏到题集', icon: 'none' }); } }
  catch (err) { if (session === sessionVersion()) uni.showToast({ title: err instanceof Error ? err.message : '保存失败，请重试', icon: 'none' }); }
  finally { busy.value = false; }
}
</script>
<template><button class="save-record" :disabled="busy" @tap="save"><LumaIcon name="bookmark" :size="16" /><text>{{ busy ? '正在保存…' : saved ? '已收藏 · 查看' : label ?? '收藏这道题' }}</text></button></template>
<style scoped>
.save-record { display:flex; align-items:center; gap:12rpx; margin:0; padding:0 38rpx; min-height:80rpx; border:0; border-radius:0; background:transparent; color:#8c9d7b; font-size:22rpx; line-height:1.7; }
.save-record::after { border:0; }
</style>
