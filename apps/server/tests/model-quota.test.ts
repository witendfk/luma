import assert from 'node:assert/strict';
import test from 'node:test';
import { MockLanguageModelV2, convertArrayToReadableStream } from 'ai/test';
import { ApiError, isTemporaryModelFailure, modelQuotaFailure, studentFailureMessage, publicRunError } from '../src/lib/errors';
import { nextAgentStep, generateJson, summarizeContext } from '../src/lib/model';
import { nativeToolSet } from '../src/agent/tools';
import { projectMaterialTasks } from '../src/services/material-tasks';
import { jobService } from '../src/services/job.service';
import { db } from '../src/lib/db';
import { replaceMethod } from './helpers/mock';

const quota = (code: string | number, message = '已达到使用上限。您的限额将在 2026-12-01 20:30:00 重置 secret-key https://private.invalid') =>
  ({ statusCode: 429, responseBody: JSON.stringify({ error: { code, message } }) });

test('智谱周期额度耗尽不算暂时限流，只投影明确恢复时间，不回显上游信息', () => {
  for(const code of ['1308',1310,'insufficient_quota','quota_exceeded','usage_limit_reached','1113','1309']) {
    const failure=modelQuotaFailure(quota(code));assert.ok(failure);assert.equal(failure.code,'MODEL_QUOTA');assert.equal(failure.retryable,false);
    assert.equal(isTemporaryModelFailure(quota(code)),false);
    assert.match(failure.message,/额度|订阅/); assert.match(failure.message,/2026-12-01 20:30:00/);
    assert.doesNotMatch(failure.message,/secret|https|模型|密钥|配置/);
    assert.equal(studentFailureMessage(failure.code,failure.message),failure.message);
    assert.equal(publicRunError({code:failure.code,message:failure.message,retryable:false}).retryable,false);
  }
  for(const code of ['1302','1305','unknown']) {assert.equal(modelQuotaFailure(quota(code)),null);assert.equal(isTemporaryModelFailure(quota(code)),true);}
  assert.equal(modelQuotaFailure({statusCode:401,responseBody:quota('1308').responseBody}),null);
  assert.doesNotMatch(modelQuotaFailure(quota('1308','达到上限，下次 reset 时恢复 secret-key'))!.message,/预计恢复时间|secret/);
  assert.doesNotMatch(studentFailureMessage('MODEL_QUOTA','secret-key https://private.invalid'),/secret|https/);
});

test('额度错误从真实SDK调用适配器传到对话与材料，不重试/不丢分类',async()=>{
  const failure=quota('1308'); let calls=0;
  const streamModel=new MockLanguageModelV2({doStream:async()=>{calls++;return {stream:convertArrayToReadableStream([{type:'error',error:failure}])};}});
  const step=await nextAgentStep({model:streamModel,system:'isolated',messages:[{role:'user',content:'题目'}],purpose:'agent',tools:nativeToolSet()});
  assert.equal(step.kind,'issue');if(step.kind==='issue'){assert.equal(step.code,'MODEL_QUOTA');assert.equal(step.retryable,false);assert.match(step.message,/额度已用完/);}
  assert.equal(calls,1);
  const materialModel=new MockLanguageModelV2({doGenerate:async()=>{calls++;throw failure;}});
  await assert.rejects(generateJson({model:materialModel,system:'isolated',prompt:'题组',purpose:'practice',parse:JSON.parse}),
    (err:unknown)=>err instanceof ApiError&&err.code==='MODEL_QUOTA'&&!err.retryable);
  assert.equal(calls,2);
  await assert.rejects(summarizeContext({model:materialModel,system:'isolated',prompt:'摘要',maxOutputTokens:1000,abortSignal:new AbortController().signal,cacheKey:'test'}),
    (err:unknown)=>err instanceof ApiError&&err.code==='MODEL_QUOTA'&&!err.retryable);
  assert.equal(calls,3);
  const task=projectMaterialTasks([{id:'j',type:'summary_card',status:'failed',step:null,resultArtifactId:null,runId:'r',subjectRevisionId:'rev',retryOfJobId:null,payload:{},error:{code:'MODEL_QUOTA',message:modelQuotaFailure(failure)!.message,retryable:false}}],[],[{id:'r',userMessageId:'u',subjectRevisionId:'rev',taskFrame:{}}],'rev')[0]!;
  assert.equal(task.error?.retryable,false);assert.match(task.error!.message,/额度已用完/);
});

test('旧材料卡误点重试仍返回明确额度提示，不创建新任务',async(t)=>{
  replaceMethod(t,db.generationJob,'findFirst',async()=>({id:'j',type:'summary_card',status:'failed',error:{code:'MODEL_QUOTA',message:modelQuotaFailure(quota('1308'))!.message,retryable:false}}));
  replaceMethod(t,db,'$transaction',async()=>assert.fail('额度失败不创建重试任务'));
  await assert.rejects(jobService.retry('u','j'),(error:unknown)=>error instanceof ApiError&&error.code==='MODEL_QUOTA'&&!error.retryable&&/额度已用完/.test(error.message));
});
