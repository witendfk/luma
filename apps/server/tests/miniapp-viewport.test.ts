import assert from 'node:assert/strict';
import test from 'node:test';
import { miniappSandbox } from './helpers/miniapp';

function events() {
  const handlers = new Map<string, Set<() => void>>();
  return {
    addEventListener(name: string, fn: () => void) { if (!handlers.has(name)) handlers.set(name, new Set()); handlers.get(name)!.add(fn); },
    removeEventListener(name: string, fn: () => void) { handlers.get(name)?.delete(fn); },
    emit(name: string) { handlers.get(name)?.forEach(fn => fn()); },
    count() { return [...handlers.values()].reduce((n, values) => n + values.size, 0); },
  };
}

test('browser viewport follows keyboard, rotation and restoration; pinch zoom preserves layout', () => {
  const viewport = { ...events(), height: 956, offsetTop: 0, scale: 1 };
  const browser = { ...events(), innerHeight: 956, visualViewport: viewport };
  const css = new Map<string, string>();
  const root = { style: { setProperty: (key: string, value: string) => css.set(key, value) } };
  const { observeBrowserViewport } = miniappSandbox().load('@/utils/browser-viewport');
  const stop = observeBrowserViewport(browser, root);
  assert.equal(css.get('--luma-viewport-height'), '956px');
  viewport.height = 540; viewport.emit('resize');
  assert.equal(css.get('--luma-viewport-height'), '540px');
  assert.equal(css.get('--luma-viewport-bottom'), '416px');
  viewport.offsetTop = 30; viewport.emit('scroll');
  assert.equal(css.get('--luma-viewport-top'), '30px');
  assert.equal(css.get('--luma-viewport-bottom'), '386px');
  viewport.scale = 2; viewport.height = 270; viewport.emit('resize');
  assert.equal(css.get('--luma-viewport-height'), '540px');
  viewport.scale = 1; viewport.offsetTop = 0;
  browser.innerHeight = 440; viewport.height = 440; browser.emit('resize');
  assert.equal(css.get('--luma-viewport-height'), '440px');
  assert.equal(css.get('--luma-viewport-bottom'), '0px');
  browser.innerHeight = 956; viewport.height = 956; browser.emit('pageshow');
  assert.equal(css.get('--luma-viewport-height'), '956px');
  stop(); assert.equal(browser.count() + viewport.count(), 0);
});

test('browsers without visualViewport still follow window resizing', () => {
  const browser = { ...events(), innerHeight: 667 };
  const css = new Map<string, string>();
  const { observeBrowserViewport } = miniappSandbox().load('@/utils/browser-viewport');
  const stop = observeBrowserViewport(browser, { style: { setProperty: (k: string, v: string) => css.set(k, v) } });
  browser.innerHeight = 375; browser.emit('resize');
  assert.equal(css.get('--luma-viewport-height'), '375px');
  assert.equal(css.get('--luma-viewport-bottom'), '0px');
  stop(); assert.equal(browser.count(), 0);
});

for (const web of [true, false]) {
  test(`${web ? 'H5' : 'miniapp'} page reserves chrome once and handles keyboard without double subtraction`, () => {
    let resize: ((event: unknown) => void) | undefined;
    let dispose: (() => void) | undefined;
    const base = miniappSandbox();
    const vue = base.require('vue');
    const sandbox = miniappSandbox({
      '@/config': { IS_H5: web },
      vue: { ...vue, onMounted: (fn: () => void) => fn(), onScopeDispose: (fn: () => void) => { dispose = fn; } },
    }, { uni: {
      getSystemInfoSync: () => ({ windowHeight: 623 }),
      onWindowResize: (fn: typeof resize) => { resize = fn; },
      offWindowResize: (fn: typeof resize) => { assert.equal(fn, resize); resize = undefined; },
    } });
    const keyboard = vue.ref(0);
    const layout = sandbox.load('@/composables/usePageViewport').usePageViewport(keyboard);
    keyboard.value = 300;
    if (web) {
      assert.equal(layout.keyboardInset.value, 0);
      assert.match(layout.pageStyle.value.height, /--window-top/);
      assert.match(layout.pageStyle.value.height, /--window-bottom/);
      assert.equal(resize, undefined);
    } else {
      assert.equal(layout.pageStyle.value.height, '323px');
      keyboard.value = 0; resize!({ size: { windowHeight: 331 } });
      assert.equal(layout.pageStyle.value.height, '331px');
      keyboard.value = 320;
      assert.equal(layout.pageStyle.value.height, '11px', 'no artificial minimum may extend below the screen');
    }
    dispose!(); assert.equal(resize, undefined);
  });
}
