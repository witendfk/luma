/** Keep layout and fixed panels inside the visible browser area, including the keyboard. */
export function observeBrowserViewport(browser: Window, root: HTMLElement): () => void {
  const viewport = browser.visualViewport;
  const update = () => {
    // Pinch zoom must magnify the page, not relayout its contents.
    if (viewport && Math.abs(viewport.scale - 1) > 0.01) return;
    const height = viewport?.height || browser.innerHeight;
    const top = viewport?.offsetTop || 0;
    root.style.setProperty('--luma-viewport-height', `${height}px`);
    root.style.setProperty('--luma-viewport-top', `${top}px`);
    root.style.setProperty('--luma-viewport-bottom', `${Math.max(0, browser.innerHeight - height - top)}px`);
  };
  update();
  browser.addEventListener('resize', update);
  browser.addEventListener('pageshow', update);
  viewport?.addEventListener('resize', update);
  viewport?.addEventListener('scroll', update);
  return () => {
    browser.removeEventListener('resize', update);
    browser.removeEventListener('pageshow', update);
    viewport?.removeEventListener('resize', update);
    viewport?.removeEventListener('scroll', update);
  };
}
