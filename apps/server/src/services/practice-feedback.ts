import { Prisma } from '@prisma/client';
import type { PracticeFeedback } from '../agent/practice-feedback';
import type { TurnPolicy } from '../agent/policy';

/** The main reply is the assessment; no second model or answer verifier. */
export async function savePracticeFeedback(tx: Prisma.TransactionClient, input: {
  userId: string; runId: string; userMessageId: string | null; policy: TurnPolicy;
  feedback?: PracticeFeedback; assistance?: string;
  draftVersion?: number;
}) {
  const { attemptId, exerciseId } = input.policy.focus;
  if (!attemptId || !exerciseId || !input.feedback) return null;
  await tx.$queryRaw`SELECT id FROM "PracticeAttempt" WHERE id = ${attemptId} FOR UPDATE`;
  const attempt = await tx.practiceAttempt.findFirst({ where: { id: attemptId, userId: input.userId }, include: { answers: true } });
  if (!attempt || attempt.flowVersion < 2 || attempt.stage !== 'doing') return null;
  const answer = attempt.answers.find(row => row.exerciseId === exerciseId);
  if (!answer) return null;
  if (input.draftVersion !== undefined && input.draftVersion !== answer.draftVersion) return null;
  const student = input.userMessageId ? await tx.message.findUnique({ where: { id: input.userMessageId } }) : null;
  const blocks = (student?.content as { blocks?: Array<{ text?: string }> } | null)?.blocks ?? [];
  const source = [answer.textDraft ?? '', ...blocks.map(block => block.text ?? '')].join('\n');
  if (!source.includes(input.feedback.evidence) && !answer.photoIds.length) return null;
  const submitted = answer.assessment as { draftVersion?: number } | null;
  if (submitted?.draftVersion !== undefined && submitted.draftVersion !== answer.draftVersion) return null;
  const previous = answer.assessment as { assistance?: string; requestId?: string; answerText?: string } | null;
  const assistance = answer.solutionViewedAt || input.assistance === 'solution' || previous?.assistance === 'solution' ? 'solution'
    : answer.hintsUsed > 0 || ['hint', 'explanation', 'guided'].includes(input.assistance ?? '') || ['hint', 'explanation', 'guided'].includes(previous?.assistance ?? '') ? 'guided' : 'none';
  const studentText = blocks.map(block => block.text ?? '').join('\n').trim();
  const answerText = studentText.includes(input.feedback.evidence) ? studentText : previous?.answerText ?? answer.textDraft ?? '';
  const assessment = { status: 'reviewed', draftVersion: answer.draftVersion, ...input.feedback, runId: input.runId,
    ...(previous?.requestId ? { requestId: previous.requestId } : {}), assistance, answerText };
  await tx.practiceAnswer.update({ where: { id: answer.id }, data: { assessment,
    ...(['hint', 'explanation'].includes(input.assistance ?? '') ? { hintsUsed: { increment: 1 } } : {}) } });
  const ids = attempt.exerciseIds as string[];
  const allCorrect = ids.every(id => id === exerciseId ? assessment.verdict === 'correct'
    : (() => {
      const other = attempt.answers.find(row => row.exerciseId === id);
      const result = other?.assessment as { status?: string; verdict?: string; draftVersion?: number } | null;
      return result?.status === 'reviewed' && result.verdict === 'correct' && result.draftVersion === other?.draftVersion;
    })());
  await tx.practiceAttempt.update({ where: { id: attemptId }, data: { submittedAt: attempt.submittedAt ?? new Date(),
    ...(allCorrect ? { stage: 'summary', completedAt: new Date() } : {}) } });
  return assessment;
}
