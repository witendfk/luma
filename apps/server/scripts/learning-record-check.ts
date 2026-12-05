import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { loadWorkerEnv } from '../src/worker/load-env';
loadWorkerEnv();

async function main() {
  const { db } = await import('../src/lib/db');
  const { conversationService } = await import('../src/services/conversation.service');
  const { saveLearningReply, learningRouteView } = await import('../src/services/learning-route');
  const { retryLearningRecord } = await import('../src/services/learning-record');
  const { MATH_PROFILE } = await import('../src/agent/content-profile');
  const user = await db.user.create({ data:{ openid:`dev:record-check-${randomUUID()}` } });
  try {
    const conversation = await conversationService.create(user.id, { initialText:'学习变化率并在新情境中应用', subjectType:'knowledge' });
    const detail = await conversationService.get(user.id, conversation.id), subject = detail.subject!;
    const policy = { subjectId:subject.subjectId, subjectRevisionId:subject.id, subjectConfirmed:true,
      stage:'guiding', allowedTools:[], answerPermission:false, allowSolution:false, focus:{} };
    let time = Date.now() - 10_000;
    async function turn(text: string, reply: string) {
      time += 1000;
      const activeCheck = await db.learningCheck.findFirst({ where: { status: 'active', node: { route: { subjectRevisionId: subject.id } } }, orderBy: { createdAt: 'desc' } });
      const source = await db.message.create({ data:{ conversationId:conversation.id, subjectId:subject.subjectId,
        subjectRevisionId:subject.id, role:'user', content:{ blocks:[{type:'text',text}], ...(activeCheck ? { learningCheckId: activeCheck.id } : {}) }, createdAt:new Date(time) } });
      const run = await db.agentRun.create({ data:{ conversationId:conversation.id, subjectId:subject.subjectId,
        subjectRevisionId:subject.id, userMessageId:source.id, requestId:randomUUID(), status:'waiting_user',
        promptVersion:'record-check', taskFrame:{kind:'chat',goals:[],contentProfile:MATH_PROFILE} } });
      const message = await db.message.create({ data:{ conversationId:conversation.id, subjectId:subject.subjectId,
        subjectRevisionId:subject.id, role:'assistant', runId:run.id, createdAt:new Date(time+1),
        content:{blocks:[{type:'text',text:reply}],learningAssistance:'none'} } });
      return {source,run,message};
    }
    const criteria = [{id:'reason',description:'说明变化量之比的含义',requiresIndependent:true}];
    const prompt = '横向增加2，纵向增加6，变化率是什么？';
    const start = await turn('学习变化率并在新情境中应用', prompt);
    const route = (await db.$transaction(tx => saveLearningReply(tx, { revisionId:subject.id, conversationId:conversation.id,
      userId:user.id, runId:start.run.id, userMessageId:start.source.id, messageId:start.message.id, policy, profile:MATH_PROFILE,
      assistance:'none', update:{action:'create',goal:'学习变化率并在新情境中应用',goalQuote:'学习变化率',
        nodes:[{key:'ratio',objective:'理解变化率的含义',prerequisites:[],criteria},{key:'apply',objective:'在新情境应用变化率',prerequisites:['ratio'],criteria}],
        initialCheck:{nodeKey:'ratio',prompt,taskKind:'explanation',criteria} } }))).route!;
    const answer = await turn('变化率是3，表示横向每增加1，纵向增加3。','这份解释正确。');
    const nextPrompt = '行走4分钟走了320米，请解释变化率。';
    const update = {action:'update',routeId:route.id,expectedVersion:route.version,
      check:{action:'evaluate',checkId:route.nodes[0]!.check!.id,evaluation:'pass',criteriaResults:[{
        criterionId:'reason',met:true,evidenceType:'reasoning',quote:'横向每增加1，纵向增加3',feedback:'解释完整'}]},
      followupCheck:{nodeId:route.nodes[1]!.id,prompt:nextPrompt,taskKind:'application',criteria}};
    await db.agentRun.update({where:{id:answer.run.id},data:{counters:{pendingLearning:{update,policy,assistance:'none'}}}});
    await assert.rejects(retryLearningRecord('foreign-user',answer.run.id),/不存在/);
    await retryLearningRecord(user.id,answer.run.id);
    const saved = (await learningRouteView(db,subject.id))!;
    assert.equal(saved.nodes[0]!.status,'checked');
    assert.equal(saved.nodes[1]!.check!.prompt,nextPrompt);
    const message = await db.message.findUniqueOrThrow({where:{id:answer.message.id}});
    assert.ok(JSON.stringify(message.content).includes(nextPrompt));
    assert.ok(JSON.stringify(message.content).includes('learningCompletion'));
    await retryLearningRecord(user.id,answer.run.id);
    assert.equal(await db.learningCheckEvaluation.count({where:{runId:answer.run.id}}),1);
    assert.equal(await db.agentRun.count({where:{conversationId:conversation.id}}),2,'保存重试不创建模型运行');
    const invalid = await turn('我不知道','继续讨论。');
    await db.agentRun.update({where:{id:invalid.run.id},data:{counters:{pendingLearning:{policy,assistance:'none',
      update:{...update,expectedVersion:saved.version,followupCheck:undefined,check:{...update.check,checkId:saved.nodes[1]!.check!.id}}}}}});
    await assert.rejects(retryLearningRecord(user.id,invalid.run.id),/评价依据或学习状态/);
    assert.equal(await db.learningCheckEvaluation.count({where:{runId:invalid.run.id}}),0,'拒绝错误引用不授予通过');
    assert.equal((await learningRouteView(db,subject.id))!.nodes[1]!.status,'learning');
    console.log('PASS: save-only recovery preserves evaluation + followup + completion, is idempotent and rejects foreign/invalid evidence; no model requests');
  } finally {
    await db.conversation.deleteMany({where:{userId:user.id}});
    await db.user.delete({where:{id:user.id}});
    await db.$disconnect();
  }
}
main().catch(error => { console.error(error); process.exitCode=1; });
