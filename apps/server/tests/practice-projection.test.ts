import assert from 'node:assert/strict';
import test from 'node:test';
import { db } from '../src/lib/db';
import { artifactService } from '../src/services/artifact.service';
import { practiceService } from '../src/services/practice.service';
import { replaceMethod } from './helpers/mock';

const ex = { id: 'q', order: 1, stem: '比较闭区间端点的函数值', topic: '闭区间最值', difficulty: 'basic',
  purpose: 'PRIVATE_PURPOSE最大值在左端点', answer: 'PRIVATE_ANSWER', analysis: 'PRIVATE_ANALYSIS' };
const artifact = { id: 'set', type: 'exercise_set', publishStatus: 'published', version: 1, conversationId: 'c', subjectRevisionId: 'r',
  createdAt: new Date(), subjectRevision: { id: 'r', subjectId: 's', version: 1 }, exercises: [ex] };
test('材料与正式轮次作答前均隐藏可能泄露解答的训练目的，提交后回顾才投影', async (t) => {
  let stage = 'doing';
  replaceMethod(t, db.artifact, 'findFirst', async () => artifact);
  replaceMethod(t, db.practiceAttempt, 'findFirst', async () => ({ id: 'a', userId: 'u', stage, exerciseIds: ['q'], artifact, answers: [], artifactId: 'set' }));
  for (const view of [await artifactService.get('u', 'set'), await practiceService.get('u', 'a')]) {
    assert.equal(view.answersHidden, true); assert.doesNotMatch(JSON.stringify(view), /PRIVATE_|最大值在左端点/);
  }
  stage = 'review';
  for (const view of [await artifactService.get('u', 'set'), await practiceService.get('u', 'a')]) {
    assert.equal(view.answersHidden, false); assert.match(JSON.stringify(view), /PRIVATE_PURPOSE/); assert.match(JSON.stringify(view), /PRIVATE_ANSWER/);
  }
});
