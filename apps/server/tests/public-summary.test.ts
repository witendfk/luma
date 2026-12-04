import assert from 'node:assert/strict';
import test from 'node:test';
import { publicTeachingSummary } from '../src/agent/public-summary';

test('公开说明逐句拦截内部安排，不泄漏其流式前缀，保留真实数学关系和尾句',()=>{
  const input='开口向上时，到对称轴更远的点函数值更大。接下来让学生自己完成距离比较。两端点是否等距，要比较绝对值。';
  let shown='';
  for(let i=1;i<=input.length;i++) {
    const next=publicTeachingSummary(input.slice(0,i));assert.ok(next.startsWith(shown));shown=next;
    assert.doesNotMatch(shown,/接下来|让学生|自己完成/);
  }
  assert.equal(shown,'开口向上时，到对称轴更远的点函数值更大。两端点是否等距，要比较绝对值。');
  assert.equal(publicTeachingSummary('等式两边减同一个数仍相等'), '');
  assert.equal(publicTeachingSummary('等式两边减同一个数仍相等',true),'等式两边减同一个数仍相等');
  for(const text of ['学生本轮请求只讲第一问。','暂不公布答案，留给学生判断。','先检查候选回复，再向学生讲解。']) assert.equal(publicTeachingSummary(text,true),'');
});
