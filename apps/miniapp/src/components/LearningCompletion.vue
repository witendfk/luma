<script setup lang="ts">
import { onUnmounted, ref, watch } from 'vue';
import type { LearningCompletedEvent } from '@luma/shared';
import LumaIcon from './LumaIcon.vue';
const props = defineProps<{ completion: LearningCompletedEvent; celebrate?: boolean; hasTask?: boolean; disabled?: boolean; requesting?: boolean; error?: string }>();
defineEmits<{ generate: [] }>();
const bursting = ref(false);
let timer: ReturnType<typeof setTimeout> | undefined;
watch(() => [props.completion.id, props.celebrate] as const, () => {
  clearTimeout(timer); bursting.value = false;
  if (!props.celebrate || props.completion.recap) return;
  // The completion animation must finish before the optional hand-note action appears.
  const showChoice = () => { bursting.value = false; };
  const key = `luma:celebrated:${props.completion.id}`;
  try { if (uni.getStorageSync(key)) return; uni.setStorageSync(key, true); } catch { /* Animation is decorative; learning state is persisted by the server. */ }
  bursting.value = true; timer = setTimeout(showChoice, 2200);
}, { immediate: true });
onUnmounted(() => clearTimeout(timer));
</script>
<template>
  <view class="completion-note" aria-live="polite">
    <view v-if="bursting" class="confetti" aria-hidden="true"><view v-for="n in 18" :key="n" class="piece" :class="`tone-${n % 3}`" :style="{ left: `${8 + n * 4.6}%`, animationDelay: `${(n % 6) * 65}ms`, transform: `rotate(${n * 37}deg)` }" /></view>
    <text class="completion-spark">{{ completion.recap ? '✳' : '✧' }}</text>
    <view class="completion-copy"><text class="completion-title">{{ completion.recap ? '把这几轮的收获，整理成知识手记' : completion.routeCompleted ? '恭喜，本次学习目标完成了！' : '恭喜，这个知识点通过验证了！' }}</text><text class="completion-objective">{{ completion.objective }}</text>
      <view v-if="!bursting && !hasTask && !disabled" class="summary-choice">
        <text v-if="!completion.recap" class="choice-caption">把这次理解，留成一份图解手记</text>
        <button class="summary-entry" :disabled="requesting" @tap="$emit('generate')"><LumaIcon name="book" :size="15" /><text>{{ requesting ? '正在准备…' : '生成知识手记' }}</text></button>
        <text v-if="error" class="choice-error">{{ error }}</text>
      </view>
      <text v-if="disabled && !hasTask && !bursting" class="choice-caption">这是先前学习内容的验证记录</text>
    </view>
  </view>
</template>
<style scoped>
.completion-note { position:relative; display:flex; align-items:center; gap:18rpx; margin:16rpx 0 24rpx; padding:22rpx 4rpx; overflow:hidden; }
.completion-spark { color:#ae976d; font-size:42rpx; }
.completion-copy { flex:1; min-width:0; }
.completion-title { display:block; color:#607a51; font-size:26rpx; line-height:1.6; }
.completion-objective { display:block; color:#8d9a80; font-size:22rpx; line-height:1.7; margin-top:4rpx; }
.summary-choice { margin-top:18rpx; animation:appear .3s ease-out; }
.choice-caption { display:block; margin-top:6rpx; color:#95a087; font-size:21rpx; line-height:1.7; }
.summary-entry { display:inline-flex; align-items:center; gap:10rpx; padding:12rpx 0 4rpx; margin:0; border:0; border-radius:0; background:transparent; color:#627c55; font-size:24rpx; line-height:1.6; font-weight:400; }
.summary-entry::after { border:0; }
.summary-entry[disabled] { opacity:.5; background:transparent; }
.choice-error { display:block; margin-top:8rpx; color:#9b765d; font-size:21rpx; line-height:1.6; }
@keyframes appear { from { opacity:0; transform:translateY(5rpx); } to { opacity:1; transform:translateY(0); } }
.confetti { position:absolute; inset:0; pointer-events:none; overflow:hidden; }
.piece { position:absolute; top:-12rpx; width:7rpx; height:14rpx; border-radius:2rpx; animation:fall 1.7s ease-out both; }
.tone-0 { background:#a3b88b; }.tone-1 { background:#c7b183; }.tone-2 { background:#c2ceaf; }
@keyframes fall { 0% { transform:translateY(-10rpx) rotate(0); opacity:0; } 15% { opacity:1; } 100% { transform:translate(18rpx,160rpx) rotate(210deg); opacity:0; } }
</style>
