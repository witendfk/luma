<script setup lang="ts">
import { onLaunch } from '@dcloudio/uni-app';
import { onUnmounted } from 'vue';
import { useAuthStore } from '@/stores/auth';
import { clearHomeComposerDraft, clearLegacyPreviewStorage } from '@/utils/legacy-preview';
// #ifdef H5
import { observeBrowserViewport } from '@/utils/browser-viewport';
let stopViewport: (() => void) | undefined;
onUnmounted(() => stopViewport?.());
// #endif

onLaunch(() => {
  // #ifdef H5
  stopViewport = observeBrowserViewport(window, document.documentElement);
  // #endif
  clearLegacyPreviewStorage();
  clearHomeComposerDraft();
  // 启动时静默恢复登录态；登录态过期由请求层统一抛错后引导重新登录（FR-01）
  useAuthStore()
    .refreshMe()
    .catch(() => undefined);
});
</script>

<style>
page {
  background: #f8f7f2;
  color: #2f3b2f;
  font-size: 28rpx;
  line-height: 1.6;
}
/* #ifdef H5 */
html, body, #app { overflow:hidden; overscroll-behavior:none; }
#app { position:fixed; left:0; right:0; top:var(--luma-viewport-top, 0px); height:var(--luma-viewport-height, 100dvh); }
uni-page-body { overflow:hidden; }
.uni-page-head { top:var(--luma-viewport-top, 0px); }
.uni-tabbar { bottom:var(--luma-viewport-bottom, 0px); }
.luma-overlay {
  top:calc(var(--luma-viewport-top, 0px) + var(--window-top, 0px)) !important;
  bottom:calc(var(--luma-viewport-bottom, 0px) + var(--window-bottom, 0px)) !important;
}
/* #endif */
</style>
