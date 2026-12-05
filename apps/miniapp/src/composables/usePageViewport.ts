import { computed, onMounted, onScopeDispose, ref, type Ref } from 'vue';
import { IS_H5 } from '@/config';

/** windowHeight already excludes native chrome on miniapp; H5 reserves its chrome via CSS. */
export function usePageViewport(keyboard: Ref<number> = ref(0)) {
  const windowHeight = ref(uni.getSystemInfoSync().windowHeight);
  const resize = (event: { size: { windowHeight: number } }) => {
    windowHeight.value = event.size.windowHeight;
  };
  onMounted(() => { if (!IS_H5) uni.onWindowResize(resize); });
  onScopeDispose(() => { if (!IS_H5) uni.offWindowResize(resize); });
  const keyboardInset = computed(() => IS_H5 ? 0 : keyboard.value);
  const pageStyle = computed(() => ({
    height: IS_H5
      ? 'calc(var(--luma-viewport-height, 100dvh) - var(--window-top, 0px) - var(--window-bottom, 0px))'
      : `${Math.max(0, windowHeight.value - keyboardInset.value)}px`,
    boxSizing: 'border-box' as const,
  }));
  return { pageStyle, windowHeight, keyboardInset };
}
