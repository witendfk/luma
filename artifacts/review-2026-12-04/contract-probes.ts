// Read-only review probes: no database writes and no external model calls.
import assert from 'node:assert/strict';
import { readUnderstanding } from '../../apps/server/src/agent/answer-clarification';
import { learningReplyText } from '../../apps/server/src/agent/learning-reply';
import { LearningUpdate } from '../../apps/server/src/agent/learning-contracts';
import { parseLesson } from '../../apps/server/src/jobs/lesson.task';

const results = [{ criterionId: 'sign', met: true, evidenceType: 'reasoning' as const,
  quote: '两个负数相乘为正', feedback: '符号判断成立' }];
const learning = LearningUpdate.parse({ action: 'update', routeId: 'route', expectedVersion: 3,
  check: { action: 'evaluate', checkId: 'current', evaluation: 'pass', criteriaResults: results },
  followupCheck: { nodeId: 'next', prompt: '请解释新的函数在负半轴上的单调性。', taskKind: 'explanation',
    criteria: [{ id: 'sign', description: '正确说明各因式的符号', requiresIndependent: true }] } });
const reply = { kind: 'respond' as const, disposition: 'wait_user' as const,
  text: '证明成立。请解释新的函数在负半轴上的单调性。', refs: [], learning };
assert.equal(learningReplyText('证明成立。', learning), '证明成立。\n\n请解释新的函数在负半轴上的单调性。');
console.log(JSON.stringify({ probe: 'followup_preserved', returnedHasFollowup: learning.action === 'update' && Boolean(learning.followupCheck) }, null, 2));

const first = JSON.stringify({ understanding: { status: 'clear' }, content: [{ type: 'paragraph', text: '先看定义域。' }] });
const last = JSON.stringify({ content: [{ type: 'paragraph', text: '先看定义域。' }], understanding: { status: 'clear' } });
assert.equal(readUnderstanding(first)?.status, 'clear');
assert.equal(readUnderstanding(last)?.status, 'clear');
console.log(JSON.stringify({ probe: 'understanding_key_order', firstKeyParsed: Boolean(readUnderstanding(first)),
  lastKeyParsed: Boolean(readUnderstanding(last)), bothValidJson: true }, null, 2));

const lesson = { title: '二次函数图像', sections: ['s1', 's2'].map(id => ({ id, heading: '函数图像', body: '观察顶点与开口方向。' })),
  diagrams: [{ sectionId: 's2', content: { title: '抛物线', graphic: { kind: 'quadratic', a: 1, b: -4, c: 5,
    bounds: { xMin: -1, xMax: 5, yMin: -1, yMax: 12 }, caption: '观察顶点与开口方向', revealValues: false },
    steps: [{ label: '观察', detail: '看顶点的位置' }, { label: '比较', detail: '看两侧的变化' }] } }] };
const raw = JSON.stringify(lesson);
assert.doesNotThrow(() => parseLesson(raw, '请解释 y=(x-2)^2+1 的函数图像。'));
assert.doesNotThrow(() => parseLesson(raw, '请解释 y=(x-2)^2+1 的函数图像，不需要平方展开的面积解释。'));
console.log(JSON.stringify({ probe: 'negated_keyword_does_not_force_diagram_kind', validQuadraticAccepted: true }, null, 2));
