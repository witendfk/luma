/** 微信小程序逻辑层不依赖浏览器 URLSearchParams。 */
export function queryString(values: Record<string, string | number | boolean | undefined>): string {
  return Object.entries(values)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`)
    .join('&');
}
/** uni-app may pass percent-encoded onLoad values; decode once at the page boundary. */
export function pageQueryValue(value?: string): string {
  if (!value) return '';
  try { return decodeURIComponent(value); } catch { return value; }
}
