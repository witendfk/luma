import { loadWorkerEnv } from '../../apps/server/src/worker/load-env';
import { writeFile } from 'node:fs/promises';
loadWorkerEnv();
async function main() {
  const { db } = await import('../../apps/server/src/lib/db');
  try {
    const runs = await db.agentRun.findMany({ where: { promptVersion: { in: ['0.11.0', '0.11.1'] } }, orderBy: { startedAt: 'desc' }, take: 6,
      select: { id:true, conversationId:true, status:true, startedAt:true, finishedAt:true, counters:true, error:true, protocol:true } });
    const messages = await db.message.findMany({ where: { runId: { in:runs.map(r=>r.id) } }, orderBy:{createdAt:'asc'},
      select:{id:true,runId:true,role:true,status:true,content:true} });
    const evidence = { runs, messages };
    await writeFile(new URL('current-evidence.json', import.meta.url), JSON.stringify(evidence,null,2));
    console.log(JSON.stringify(runs.map(r=>({id:r.id,conversationId:r.conversationId,status:r.status,
      durationMs:r.finishedAt ? r.finishedAt.getTime()-r.startedAt.getTime():null,
      counters:r.counters,error:r.error,protocol:r.protocol})),null,2));
    console.log(JSON.stringify(messages.map(m=>({runId:m.runId,role:m.role,status:m.status,content:m.content})),null,2));
  } finally { await db.$disconnect(); }
}
main().catch(e=>{console.error(e.message);process.exitCode=1;});
