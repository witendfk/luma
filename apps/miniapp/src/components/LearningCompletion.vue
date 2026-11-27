<script setup lang="ts">
import { onUnmounted, ref, watch } from 'vue';
import type { LearningCompletedEvent } from '@luma/shared';
const props = defineProps<{ completion: LearningCompletedEvent; celebrate?: boolean }>();
const bursting = ref(false);
let timer: ReturnType<typeof setTimeout> | undefined;
watch(() => [props.completion.id, props.celebrate] as const, () => {
  clearTimeout(timer); bursting.value = false;
  if (!props.celebrate) return;
  const key = `luma:celebrated:${props.completion.id}`;
  try { if (uni.getStorageSync(key)) return; uni.setStorageSync(key, true); } catch { /* Animation is decorative; learning state is persisted by the server. */ }
  bursting.value = true; timer = setTimeout(() => { bursting.value = false; }, 2400);
}, { immediate: true });
onUnmounted(() => clearTimeout(timer));
</script>
<template>
  <view class="completion-note" aria-live="polite">
    <view v-if="bursting" class="confetti" aria-hidden="true"><view v-for="n in 18" :key="n" class="piece" :class="`tone-${n % 3}`" :style="{ left: `${8 + n * 4.6}%`, animationDelay: `${(n % 6) * 65}ms`, transform: `rotate(${n * 37}deg)` }" /></view>
    <text class="completion-spark">✧</text>
    <view class="completion-copy"><text class="completion-title">{{ completion.routeCompleted ? '恭喜，本次学习目标完成了！' : '恭喜，这个知识点想明白了！' }}</text><text class="completion-objective">{{ completion.objective }}</text></view>
  </view>
</template>
<style scoped>
.completion-note { position:relative; display:flex; align-items:center; gap:18rpx; margin:16rpx 0 24rpx; padding:22rpx 4rpx; overflow:hidden; }
.completion-spark { color:#ae976d; font-size:42rpx; }
.completion-copy { flex:1; min-width:0; }
.completion-title { display:block; color:#607a51; font-size:26rpx; line-height:1.6; }
.completion-objective { display:block; color:#8d9a80; font-size:22rpx; line-height:1.7; margin-top:4rpx; }
.confetti { position:absolute; inset:0; pointer-events:none; overflow:hidden; }
.piece { position:absolute; top:-12rpx; width:7rpx; height:14rpx; border-radius:2rpx; animation:fall 1.7s ease-out both; }
.tone-0 { background:#a3b88b; }.tone-1 { background:#c7b183; }.tone-2 { background:#c2ceaf; }
@keyframes fall { 0% { transform:translateY(-10rpx) rotate(0); opacity:0; } 15% { opacity:1; } 100% { transform:translate(18rpx,160rpx) rotate(210deg); opacity:0; } }
</style>
