import type { LearningUpdate } from './learning-contracts';

/** Task text is attached only to a successfully persisted learning update. */
export function learningReplyText(text: string, update?: LearningUpdate): string {
  const check = update?.action === 'create' ? update.initialCheck
    : update?.followupCheck ?? ((update?.check?.action === 'issue' || update?.check?.action === 'replace') ? update.check : undefined);
  return check && !text.includes(check.prompt) ? `${text}\n\n${check.prompt}`.trim() : text;
}
