type Query = Record<string, string | undefined>;
type StudyPage = { route?: string; options?: Query; $page?: { options?: Query } };
const identities = new WeakMap<object, Query>();
const returns = new WeakMap<object, Query>();
let navigating = false;

function destination(url: string) {
  const [path, search = ''] = url.split('?');
  const query: Query = {};
  for (const part of search.split('&').filter(Boolean)) {
    const index = part.indexOf('=');
    const key = index < 0 ? part : part.slice(0, index);
    query[decodeURIComponent(key)] = decodeURIComponent(index < 0 ? '' : part.slice(index + 1));
  }
  return { route: path!.replace(/^\//, ''), query };
}
function matches(page: StudyPage, route: string, query: Query): boolean {
  if (page.route !== route) return false;
  const actual = identities.get(page) ?? page.options ?? page.$page?.options ?? {};
  const keys = route === 'pages/chat/index' ? ['id', 'artifactId', 'sectionId', 'attemptId', 'exerciseId']
    : route === 'pages/practice/index' ? ['artifactId', ...(query.attemptId ? ['attemptId'] : [])] : ['artifactId'];
  return keys.every(key => (actual[key] ?? '') === (query[key] ?? ''));
}

/** Records IDs assigned after initial creation, without mutating router internals. */
export function rememberStudyPage(query: Query, page: object | undefined = getCurrentPages().at(-1)): void {
  if (page) identities.set(page, { ...query });
}
export function takeStudyReturn(): Query | undefined {
  const page = getCurrentPages().at(-1);
  if (!page) return;
  const query = returns.get(page);
  returns.delete(page);
  return query;
}

/** New content pushes once; returning restores its existing page, never pushes a duplicate. */
export function navigateStudyPage(url: string, returning = false): void {
  if (navigating) return;
  const { route, query } = destination(url);
  const pages = getCurrentPages() as StudyPage[];
  let index = -1;
  for (let i = pages.length - 1; i >= 0; i--) {
    if (matches(pages[i]!, route, query)) { index = i; break; }
  }
  if (index === pages.length - 1 && index >= 0) return;
  navigating = true;
  const complete = () => { navigating = false; };
  const fail = () => uni.showToast({ title: '页面未能打开，请重试', icon: 'none' });
  if (index >= 0) {
    const page = pages[index]!;
    returns.set(page, query);
    uni.navigateBack({ delta: pages.length - 1 - index, complete, fail: () => { returns.delete(page); fail(); } });
  } else if (returning) uni.redirectTo({ url, complete, fail });
  else uni.navigateTo({ url, complete, fail });
}
