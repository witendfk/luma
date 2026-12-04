<script setup lang="ts">
import StudyText from './StudyText.vue';
import TeachingDiagram from './TeachingDiagram.vue';
import LumaIcon from './LumaIcon.vue';
import { computed, ref } from 'vue';
import type { TeachingReply } from '@luma/shared';
const props = defineProps<{ role: 'user' | 'assistant'; text: string; reasoningSummary?: string; reply?: TeachingReply; diagrams?: import('@luma/shared').Diagram[]; incomplete?: boolean; streaming?: boolean }>();
const typeset = computed(() => props.role === 'assistant' || /\$|\\\(|\\\[/.test(props.text));
const thinkingOpen = ref(true);
</script>
<template>
  <view class="message" :class="role">
    <view v-if="role === 'assistant'" class="agent-avatar">✳</view>
    <view class="bubble">
      <text v-if="role === 'assistant'" class="agent-name">Luma</text>
      <view v-if="role === 'assistant' && reasoningSummary" class="thinking-card">
        <view class="thinking-toggle" @tap="thinkingOpen = !thinkingOpen">
          <view class="thinking-label"><text class="thinking-mark">◉</text><text>查看思考过程</text><text v-if="streaming" class="thinking-live">正在生成</text></view>
          <LumaIcon :name="thinkingOpen ? 'chevron-up' : 'chevron-down'" :size="14" />
        </view>
        <StudyText v-if="thinkingOpen" class="thinking-text" :text="reasoningSummary" :streaming="streaming && !text" />
      </view>
      <StudyText v-if="typeset && (text || reply?.length)" class="message-text" :text="text" :content="role === 'assistant' ? reply : undefined" :streaming="role === 'assistant' && streaming" /><text v-else-if="text" class="message-text" selectable>{{ text }}</text>
      <TeachingDiagram v-for="(diagram, index) in diagrams || []" :key="index" :diagram="diagram" compact />
      <text v-if="incomplete && !streaming" class="incomplete">回复已中断，以上内容已保留</text>
    </view>
  </view>
</template>
<style scoped>
.message { display:flex; align-items:flex-start; gap:18rpx; margin-bottom:46rpx; }
.user { justify-content:flex-end; }
.bubble { min-width:0; }
.user .bubble { max-width:86%; padding:24rpx 30rpx; border-radius:28rpx 28rpx 6rpx 28rpx; background:#e9ede3; color:#354633; }
.assistant .bubble { flex:1; padding-top:1rpx; }
.agent-avatar { display:flex; align-items:center; justify-content:center; width:50rpx; height:50rpx; flex-shrink:0; border-radius:50%; background:#e6eddb; color:#83996f; font-size:27rpx; line-height:1; }
.agent-name { display:block; margin:0 0 16rpx; color:#677e58; font-size:24rpx; line-height:1.8; font-weight:500; }
.thinking-card { margin:0 0 22rpx; }
.thinking-toggle { display:flex; align-items:center; justify-content:space-between; min-height:44rpx; color:#7b8179; font-size:22rpx; }
.thinking-label { display:flex; align-items:center; gap:12rpx; }
.thinking-mark { color:#849080; font-size:23rpx; }
.thinking-live { color:#9ba397; font-size:19rpx; }
.thinking-text { display:block; margin-top:14rpx; color:#777c75; font-size:23rpx; line-height:1.85; white-space:pre-wrap; user-select:text; }
.message-text { display:block; color:#334032; font-size:28rpx; line-height:1.95; white-space:pre-wrap; overflow-wrap:anywhere; }
.incomplete { display:block; margin-top:12rpx; color:#a08e77; font-size:20rpx; }
</style>
