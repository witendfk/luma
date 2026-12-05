<script setup lang="ts">
defineProps<{ label: string }>();
</script>

<template>
  <view class="thinking-indicator" role="status" :aria-label="`Luma ${label}`">
    <view class="thinking-orbit" aria-hidden="true"><view class="orbit-ring" /><text class="orbit-star">✳</text></view>
    <view class="thinking-copy">
      <view class="thinking-heading"><text>Luma</text><view class="thinking-dots" aria-hidden="true"><view /><view /><view /></view></view>
      <text class="thinking-status">{{ label }}</text>
    </view>
  </view>
</template>

<style scoped>
.thinking-indicator { display:flex; align-items:center; gap:20rpx; padding:12rpx 0 30rpx; min-height:84rpx; }
.thinking-orbit { position:relative; display:flex; align-items:center; justify-content:center; width:62rpx; height:62rpx; flex-shrink:0; }
.orbit-ring { position:absolute; inset:0; border:2rpx solid #e0e7d7; border-top-color:#83976e; border-right-color:#b2bf9f; border-radius:50%; animation:thinking-turn 2.4s linear infinite; }
.orbit-star { color:#83976e; font-size:31rpx; animation:thinking-breathe 2.4s ease-in-out infinite; }
.thinking-copy { flex:1; min-width:0; }
.thinking-heading { display:flex; align-items:center; gap:14rpx; color:#677e58; font-size:24rpx; line-height:1.8; }
.thinking-status { display:block; margin-top:4rpx; color:#8a9780; font-size:23rpx; line-height:1.65; }
.thinking-dots { display:flex; gap:6rpx; }
.thinking-dots view { width:6rpx; height:6rpx; border-radius:50%; background:#91a27c; animation:thinking-dot 1.5s ease-in-out infinite; }
.thinking-dots view:nth-child(2) { animation-delay:.2s; }
.thinking-dots view:nth-child(3) { animation-delay:.4s; }
@keyframes thinking-turn { to { transform:rotate(360deg); } }
@keyframes thinking-breathe { 0%,100% { opacity:.55; transform:scale(.9); } 50% { opacity:1; transform:scale(1.05); } }
@keyframes thinking-dot { 0%,70%,100% { opacity:.25; transform:translateY(0); } 35% { opacity:1; transform:translateY(-4rpx); } }
@media (prefers-reduced-motion:reduce) { .orbit-ring,.orbit-star,.thinking-dots view { animation:none; } }
</style>
