import assert from 'node:assert/strict';
import test from 'node:test';
import { miniappSandbox } from './helpers/miniapp';

function fixture() {
  const pages: any[] = [{ route: 'pages/home/index', options: {} }];
  const calls: Array<{ method: string; delta?: number; url?: string }> = [];
  const sandbox = miniappSandbox({}, { getCurrentPages: () => pages, uni: {
    navigateBack: (opts: any) => { calls.push({ method: 'back', delta: opts.delta }); pages.splice(pages.length - opts.delta); opts.complete(); },
    navigateTo: (opts: any) => { calls.push({ method: 'push', url: opts.url }); opts.complete(); },
    redirectTo: (opts: any) => { calls.push({ method: 'replace', url: opts.url }); opts.complete(); },
  } });
  return { pages, calls, nav: sandbox.load('@/utils/study-navigation') };
}

test('practice discussions return to the same question; repeated cycles do not grow page stack', () => {
  const f = fixture();
  f.pages.push({ route: 'pages/chat/index', options: { id: 'c' } }, { route: 'pages/reader/index', options: { artifactId: 'lesson' } });
  const practice = { route: 'pages/practice/index', options: { artifactId: 'set' } };
  f.pages.push(practice); f.nav.rememberStudyPage({ artifactId: 'set', attemptId: 'round' });
  for (let i = 0; i < 5; i++) {
    f.pages.push({ route: 'pages/chat/index', options: { id: 'c', attemptId: 'round', exerciseId: 'q1', artifactId: 'set' } });
    f.nav.navigateStudyPage('/pages/practice/index?artifactId=set&attemptId=round', true);
    assert.equal(f.pages.length, 4); assert.equal(f.pages.at(-1), practice);
    assert.equal(f.calls.at(-1)?.method, 'back'); assert.equal(f.calls.at(-1)?.delta, 1);
  }
});

test('return to learning skips material pages and restores wrap-up without creating another chat', () => {
  const f = fixture();
  const chat = { route: 'pages/chat/index', options: { text: 'new question' } };
  f.pages.push(chat); f.nav.rememberStudyPage({ id: 'assigned-id' });
  f.pages.push({ route: 'pages/reader/index', options: { artifactId: 'lesson' } }, { route: 'pages/practice/index', options: { artifactId: 'set' } });
  f.nav.navigateStudyPage('/pages/chat/index?id=assigned-id&topic=topic&wrapUpAttemptId=round', true);
  assert.equal(f.pages.length, 2); assert.equal(f.pages.at(-1), chat);
  assert.equal(f.calls.at(-1)?.delta, 2);
  assert.equal(f.nav.takeStudyReturn().wrapUpAttemptId, 'round');
  assert.equal(f.nav.takeStudyReturn(), undefined, 'restoration must run only once');
});

test('direct material links replace on return; unrelated conversations are never reused', () => {
  const f = fixture();
  f.pages.push({ route: 'pages/chat/index', options: { id: 'other' } }, { route: 'pages/practice/index', options: { artifactId: 'set' } });
  f.nav.navigateStudyPage('/pages/chat/index?id=owner', true);
  assert.equal(f.calls.at(-1)?.method, 'replace');
  f.nav.navigateStudyPage('/pages/reader/index?artifactId=lesson');
  assert.equal(f.calls.at(-1)?.method, 'push');
});

test('a focused discussion is a distinct destination; reopening a material restores its ancestor', () => {
  const f = fixture();
  f.pages.push({ route: 'pages/chat/index', options: { id: 'c' } });
  f.nav.navigateStudyPage('/pages/chat/index?id=c&artifactId=set&attemptId=round&exerciseId=q1');
  assert.equal(f.calls.at(-1)?.method, 'push');
  f.pages.push({ route: 'pages/practice/index', options: { artifactId: 'set', attemptId: 'round' } }, { route: 'pages/chat/index', options: { id: 'c', artifactId: 'set', attemptId: 'round', exerciseId: 'q1' } });
  f.nav.navigateStudyPage('/pages/practice/index?artifactId=set');
  assert.equal(f.calls.at(-1)?.method, 'back'); assert.equal(f.pages.length, 3);
});
