<script setup lang="ts">
import { usePageViewport } from '@/composables/usePageViewport';
import { navigateStudyPage, rememberStudyPage, takeStudyReturn } from '@/utils/study-navigation';
import { UI_MOCK } from '@/config';
import { useNotebookPreviewStore } from '@/stores/notebook-preview';
import AttachmentStrip from '@/components/AttachmentStrip.vue';
import TopicNavigator from '@/components/TopicNavigator.vue';
import ProcessSheet from '@/components/ProcessSheet.vue';
import { previewRoot, selectPreviewTopic, recognizeAttachments, setRecognition, saveTopicDraft, planPreviewTopics, rememberPreviewLocation, type PreviewRecord } from '@/mocks/workspace';
import { previewAttachment } from '@/utils/attachments';
import { actOnRecognition, previewRemoteAttachments } from '@/api/uploads';
import { sessionVersion } from '@/utils/token';
import { ownsDraft, settlePendingTurn, stashPendingTurn, takePendingTurn } from '@/utils/chat-draft';
import PreviewNotice from '@/components/PreviewNotice.vue';
import { computed, getCurrentInstance, nextTick, ref, watch } from 'vue';
import { onLoad, onShow, onHide, onUnload } from '@dcloudio/uni-app';
import { materialTaskAnchors, type MaterialTaskView, type TurnRequest } from '@luma/shared';
import MessageBubble from '@/components/MessageBubble.vue';
import ThinkingIndicator from '@/components/ThinkingIndicator.vue';
import StudyText from '@/components/StudyText.vue';
import { studyPreview } from '@/utils/study-content';
import CollectionAction from '@/components/CollectionAction.vue';
import LearningCompletion from '@/components/LearningCompletion.vue';
import MaterialTaskCard from '@/components/MaterialTaskCard.vue';
import LearningRoute from '@/components/LearningRoute.vue';
import LearningHeader from '@/components/LearningHeader.vue';
import LearningDrawer from '@/components/LearningDrawer.vue';
import AccountPanel from '@/components/AccountPanel.vue';
import LumaIcon from '@/components/LumaIcon.vue';
import SubjectEditor from '@/components/SubjectEditor.vue';
import StudyDiscussion from '@/components/StudyDiscussion.vue';
import type { SubjectEdit } from '@/api/conversations';
import { saveCollection } from '@/api/collections';
import { request } from '@/utils/request';
import { getLessonPractice } from '@/api/practice';
import { useConversationStore } from '@/stores/conversation';

const store = useConversationStore();
const progressLabel = computed(() => {
  if (store.progressPhase === 'tool') {
    const labels: Record<string, string> = {
      readLearningContext: '正在查阅当前题目和学习记录…',
      createLesson: '正在准备图文讲解…',
      createPractice: '正在准备练习题…',
      recognizeMaterial: '正在识别你上传的内容…',
    };
    return labels[store.progressTool] ?? '正在处理本轮学习任务…';
  }
  return store.progressPhase === 'preparing' ? '正在理解你的问题…' : '正在思考怎样帮你理解…';
});
async function routeAction(action: 'pause' | 'resume' | 'skip' | 'revisit' | 'resume_check', nodeId?: string, checkId?: string): Promise<void> {
  if (action === 'resume_check' && draft.value.trim()) { uni.showToast({ title: '输入已保留，请先发送或清空再换题', icon: 'none' }); return; }
  try { await store.actOnRoute(action, nodeId, checkId); }
  catch (err) { uni.showToast({ title: err instanceof Error ? err.message : '进度暂未更新，请重试', icon: 'none' }); }
}
function continueRoute(objective: string): void {
  if (store.generating || store.waitingJob || store.updatingRoute || store.stopping) return;
  if (draft.value.trim()) { uni.showToast({ title: '请先发送或清空当前输入', icon: 'none' }); return; }
  draft.value = `接着学习「${objective}」，从上次停留的地方继续。`;
  scrollToEnd();
}
const notebook = useNotebookPreviewStore();
onShow(() => { pageActive = true; const returned = takeStudyReturn(); if (returned) { void loadChat(returned); return; } scheduleRealRecognition(); if (UI_MOCK) { notebook.refresh(); syncPreview(); beginRecognition(); } else if (store.currentId && !store.generating) void store.refresh().then(() => { saved.value = false; }).catch(() => { /* Keep current content; explicit reload remains available. */ }); });
const isSaved = computed(() => UI_MOCK ? notebook.records.some((row) => row.id === (activeTopic.value?.id ?? store.currentId) && row.collected) : (saved.value || store.subjects.some((row) => row.id === store.activeSubjectId && row.collected)));
const previewStudy = ref(false);
const previewMeta = ref<PreviewRecord | null>(null);
const activeTopic = computed(() => previewMeta.value?.topics?.find((topic) => topic.id === previewMeta.value?.activeTopicId));
const switchingTopic = ref(false);
const recognitionBusy = ref(false), recognitionError = ref('');
let realRecognitionTimer: ReturnType<typeof setTimeout> | undefined;
const pendingRecognition = computed(() => !!store.recognition && store.recognition.status !== 'succeeded');
const sourceIds = computed(() => Array.isArray(store.subject?.content.attachmentIds) ? store.subject!.content.attachmentIds as string[] : store.recognition?.attachmentIds ?? []);
const uncertainties = computed(() => Array.isArray(store.subject?.content.uncertainties) ? store.subject!.content.uncertainties as string[] : []);
function scheduleRealRecognition(): void {
  clearTimeout(realRecognitionTimer);
  if (!pageActive || UI_MOCK || !store.currentId || !['queued', 'running'].includes(store.recognition?.status ?? '')) return;
  const id = store.currentId, session = sessionVersion();
  realRecognitionTimer = setTimeout(async () => {
    try { await store.refresh(); if (id === store.currentId && session === sessionVersion()) { recognitionError.value = ''; scheduleRealRecognition(); } }
    catch { if (id === store.currentId && session === sessionVersion()) recognitionError.value = '连接中断，图片已保留，请重新连接'; }
  }, 1500);
}
watch(() => store.recognition?.id + ':' + store.recognition?.status, scheduleRealRecognition);
async function realRecognitionAction(action: 'cancel' | 'retry'): Promise<void> {
  const id = store.currentId, job = store.recognition, session = sessionVersion();
  if (!id || !job || recognitionBusy.value) return;
  recognitionBusy.value = true;
  try { await actOnRecognition(id, job.id, action); if (id !== store.currentId || session !== sessionVersion()) return; await store.refresh(); recognitionError.value = ''; scheduleRealRecognition(); }
  catch (error) { if (id === store.currentId && session === sessionVersion()) recognitionError.value = error instanceof Error ? error.message : '操作失败，请重试'; }
  finally { if (id === store.currentId && session === sessionVersion()) recognitionBusy.value = false; }
}
let pageActive = true, recognitionTimer: ReturnType<typeof setTimeout> | undefined;
const topicNavigation = computed(() => previewMeta.value ?? (store.subjects.length > 1 ? {
  intent: store.subject?.content.intent ?? store.subject?.type, activeTopicId: store.activeSubjectId ?? undefined, learnAll: store.learnAll,
  topics: store.subjects.map((row) => ({ id: row.id, title: row.revision?.content.text ?? '待核对内容', confirmedAt: row.revision?.confirmedAt, started: !!row.progress && row.progress.stage !== 'clarifying' && row.progress?.stage !== 'guiding' })),
} : null));
const unit = computed(() => (previewMeta.value?.intent ?? store.subject?.type) === 'knowledge' ? '部分' : '题');
const nextTopic = computed(() => { const root = previewMeta.value; const index = root?.topics?.findIndex((topic) => topic.id === root.activeTopicId) ?? -1; return root?.topics?.[index + 1]; });
const draft = ref('');
let draftOwner: string | null | undefined; // 输入框里的草稿属于哪个会话；新页面实例的空输入不属于任何会话
let sentSession: number | undefined; // 暂存的待发送文字属于哪一次登录态
const exerciseFocus = ref<{ artifactId: string; artifactVersion: number; attemptId: string; exerciseId: string; heading: string } | null>(null);
const lessonFocus = ref<{ artifactId: string; artifactVersion: number; sectionId?: string; heading: string } | null>(null);
let preparedAction: TurnRequest['action'], preparedQuestion = '';
let preparedPracticeMode: 'ensure' | undefined;
const targetJobId = ref(''), resolvingPractice = ref(false);
const busy = ref(false);
const menuOpen = ref(false);
const accountOpen = ref(false);
const saved = ref(false);
const saving = ref(false);
const editorOpen = ref(false);
const processOpen = ref(false);
const editorError = ref('');
const summaryOpen = ref(false);
const focused = ref(false);
const keyboardHeight = ref(0);
const { pageStyle } = usePageViewport(keyboardHeight);
const scrollTarget = ref('');
const followOutput = ref(true), newOutput = ref(false);
const instance = getCurrentInstance();
const isKnowledge = computed(() => store.subject?.type === 'knowledge');
const status = computed(() => !store.subject?.confirmedAt ? (isKnowledge.value ? '先核对学习范围' : '先确认题目内容') : '围绕当前问题，继续学习');
const ready = computed(() => !store.reconnecting && !store.needsReconnect && Boolean(store.subject?.confirmedAt) && !store.generating && !store.waitingJob && !store.confirmingSubject && !store.editingSubject);
const lesson = computed(() => store.artifacts.find((item) => item.subjectRevisionId === store.subject?.id && item.type === 'lesson' && item.publishStatus === 'published'));
const cardsByMessage = computed(() => materialTaskAnchors(store.messages, store.materialTasks));
const latestNoteOffers = computed(() => {
  const ids: Record<string, string> = {};
  for (const m of store.messages) if (m.completion) ids[m.completion.nodeId] = m.completion.id;
  return ids;
});
async function generateSummary(completion: import('@luma/shared').LearningCompletedEvent): Promise<void> {
  await store.generateSummary(completion);
  if (!store.summaryErrors[completion.id]) scrollToEnd();
}
async function confirmPracticeEnd(attemptId: string): Promise<void> {
  if (!ready.value) return;
  try {
    const attempt = await request<import('@luma/shared').AttemptView>({ method: 'GET', path: `/api/practice-attempts/${encodeURIComponent(attemptId)}` });
    if (attempt.conversationId !== store.currentId || attempt.subjectRevisionId !== store.subject?.id) throw new Error('请回到当前练习继续');
    const entry = await request<{ requestId: string; runId: string | null; messageId: string | null }>({ method: 'GET', path: `/api/practice-attempts/${encodeURIComponent(attemptId)}/wrap-up` });
    if (entry.messageId) { await showSavedMessage(entry.messageId); return; }
    if (entry.runId) { await store.refresh(); return; }
    endFocus();
    await store.send('结束本轮练习，回到学习。', undefined, 'question', undefined, { requestId: entry.requestId, learningCheckId: undefined },
      { artifactId: attempt.artifactId, attemptId, practiceWrapUp: true });
    scrollToEnd();
  } catch (err) { store.error = err instanceof Error ? err.message : '暂时未能结束，请重试'; }
}
async function continuePracticeDiscussion(): Promise<void> {
  if (!ready.value) return;
  await store.send('先不结束，我还想继续讨论。', undefined, 'question', undefined, undefined, exerciseFocus.value ?? undefined);
  scrollToEnd();
}
const targetTask = computed(() => store.materialTasks.find((task) => task.jobId === targetJobId.value));
const unanchoredTarget = computed(() => targetTask.value && !Object.values(cardsByMessage.value).some((tasks) => tasks.some((task) => task.id === targetTask.value!.id)) ? targetTask.value : null);
function focusMaterial(): void {
  if (!targetTask.value) return;
  followOutput.value = false; newOutput.value = false; scrollTarget.value = '';
  void nextTick(() => { if (targetTask.value) scrollTarget.value = `material-${targetTask.value.id.replace(/[^a-zA-Z0-9_-]/g, '-')}`; });
}
watch(() => targetTask.value?.id + ':' + targetTask.value?.status, () => { if (targetJobId.value) focusMaterial(); });
const currentTaskPending = computed(() => store.materialTasks.some((t) => !t.historical && ['queued', 'running'].includes(t.status)));
const streaming = computed(() => store.generating && store.messages.some((m) => m.runId === store.currentRunId && m.role === 'assistant' && m.incomplete && (m.text || m.reasoningSummary)));
const subquestions = computed(() => store.subject?.subquestions ?? []);
const activePart = computed(() => subquestions.value[store.subject?.activeSubquestionIndex ?? 0]);
let submissionRequestId: string | undefined;
const confirmLabel = computed(() => store.subject?.content.intent === 'practice' ? '确认范围，开始练习' : isKnowledge.value ? '确认范围，开始讲解' : '题目无误，继续');
onHide(() => { if (!UI_MOCK) void store.saveDraft(draft.value).catch(() => { store.error = '草稿暂未保存，请重试'; }); pageActive = false; clearTimeout(recognitionTimer); clearTimeout(realRecognitionTimer); clearTimeout(scrollTimer); scrollTimer = undefined; });
// 离开页面前先存一次草稿：只存属于当前会话的，失败静默。
onUnload(() => { pageActive = false; clearTimeout(recognitionTimer); clearTimeout(realRecognitionTimer); clearTimeout(scrollTimer); scrollTimer = undefined; if (!UI_MOCK && ownsDraft(draftOwner, store.currentId)) void store.saveDraft(draft.value).catch(() => {}); if (!previewStudy.value) store.stopStream(); });
onLoad((query) => { void loadChat(query ?? {}); });
async function loadChat(query: Record<string, string | undefined>): Promise<void> {
  const page = getCurrentPages().at(-1);
  try {
    if (query?.id) {
      await openLearning(query.id, query.topic);
      if (query.wrapUpAttemptId) {
        endFocus();
        const attempt = await request<import('@luma/shared').AttemptView>({ method: 'GET', path: `/api/practice-attempts/${encodeURIComponent(query.wrapUpAttemptId)}` });
        if (attempt.conversationId !== query.id || attempt.subjectId !== store.activeSubjectId || attempt.subjectRevisionId !== store.subject?.id) throw new Error('练习来源已变化，请回到原练习查看');
        const entry = await request<{ requestId: string; runId: string | null; messageId: string | null }>({ method: 'GET', path: `/api/practice-attempts/${encodeURIComponent(attempt.id)}/wrap-up` });
        if (entry.messageId) await showSavedMessage(entry.messageId);
        else {
          const offer = [...store.messages].reverse().find(message => message.practiceClosureOffer?.attemptId === attempt.id);
          if (offer) await showSavedMessage(offer.id);
        }
        return;
      }
      if (query.materialJobId) { targetJobId.value = query.materialJobId; focusMaterial(); }
      if (query.attemptId && query.exerciseId && query.artifactId) {
        const attempt = await request<import('@luma/shared').AttemptView>({ method: 'GET', path: `/api/practice-attempts/${encodeURIComponent(query.attemptId)}` });
        if (attempt.artifactId !== query.artifactId || attempt.conversationId !== query.id) throw new Error('练习来源不匹配');
        if (attempt.subjectId !== store.activeSubjectId) await store.switchSubject(attempt.subjectId, store.progress?.draft ?? '');
        if (attempt.subjectRevisionId !== store.subject?.id) throw new Error('学习内容已修改，请回到原练习查看');
        const index = attempt.exercises.findIndex((ex) => ex.id === query.exerciseId);
        if (index < 0) throw new Error('该题不在本轮练习中');
        exerciseFocus.value = { artifactId: query.artifactId, artifactVersion: Number(query.artifactVersion), attemptId: attempt.id, exerciseId: query.exerciseId, heading: `第 ${index + 1} 题 · ${attempt.exercises[index]!.topic}` };
      } else if (query.artifactId) {
        const material = await request<{ version: number; subjectId: string; subjectRevisionId: string; content: { lesson?: { title: string; sections: Array<{ id: string; heading: string }> } } }>({ method: 'GET', path: `/api/artifacts/${encodeURIComponent(query.artifactId)}` });
        if (material.subjectId !== store.activeSubjectId) await store.switchSubject(material.subjectId, store.progress?.draft ?? '');
        const section = material.content.lesson?.sections.find((s) => s.id === query.sectionId);
        if ((query.sectionId && !section) || material.subjectRevisionId !== store.subject?.id || (query.artifactVersion && Number(query.artifactVersion) !== material.version)) throw new Error('讲解对应的题目已经修改，请阅读新版讲解');
        lessonFocus.value = { artifactId: query.artifactId, artifactVersion: material.version, sectionId: section?.id, heading: section?.heading ?? material.content.lesson?.title ?? '当前讲解' };
      }
      // 上次因登录过期没发出去的文字：回到它所属的会话时放回输入框。带着问题跳进来的，以跳转的问题为准。
      if (!query.question) restorePendingTurn();
      if (query.question) { try { draft.value = decodeURIComponent(query.question); } catch { draft.value = query.question; } }
      if (query.practiceSubmission === '1' && query.submissionRequestId && exerciseFocus.value) {
        submissionRequestId = query.submissionRequestId;
        await onSend();
      }
      if (query.action === 'generate_lesson' || query.action === 'generate_practice') { preparedAction = query.action; preparedQuestion = draft.value; }
      if (query.practiceMode === 'ensure' && preparedAction === 'generate_practice' && lessonFocus.value && !lessonFocus.value.sectionId) preparedPracticeMode = 'ensure';
      if (query.messageId) {
        await showSavedMessage(query.messageId);
      }
    }
    else { store.reset(); if (query?.text) await store.send(decodeURIComponent(query.text), undefined, query.type === 'knowledge' ? 'knowledge' : 'question', query.intent === 'practice' ? 'practice' : query.intent === 'knowledge' ? 'knowledge' : 'question'); }
  } catch (err) { store.error = err instanceof Error ? err.message : '对话加载失败'; }
  finally { if (store.currentId) rememberStudyPage({ ...query, id: store.currentId }, page); }
}
async function showSavedMessage(id: string): Promise<void> {
  while (!store.messages.some(message => message.id === id) && store.olderCursor) {
    const cursor = store.olderCursor;
    await store.loadOlderMessages();
    if (store.olderCursor === cursor) break;
  }
  if (store.messages.some(message => message.id === id)) { followOutput.value = false; await nextTick(); scrollTarget.value = `msg-${id}`; }
}
function scrollToEnd(): void {
  followOutput.value = true; newOutput.value = false;
  scrollTarget.value = '';
  void nextTick(() => { if (followOutput.value) scrollTarget.value = 'thread-end'; });
}
let scrollSample = 0, threadScrollTop = 0;
let scrollTimer: ReturnType<typeof setTimeout> | undefined;
function scheduleScrollToEnd(): void {
  if (scrollTimer !== undefined) return;
  // Coalesce token bursts while retaining the empty -> anchor change required
  // by scroll-into-view. This is rendering scheduling, never a visible timer.
  scrollTimer = setTimeout(() => {
    scrollTimer = undefined;
    if (!pageActive || !followOutput.value) return;
    scrollTarget.value = '';
    void nextTick(() => { if (pageActive && followOutput.value) scrollTarget.value = 'thread-end'; });
  }, 80);
}
function onThreadScroll(event: { detail: { scrollTop: number; scrollHeight: number } }): void {
  const sample = ++scrollSample;
  threadScrollTop = event.detail.scrollTop;
  const query = uni.createSelectorQuery().in(instance?.proxy);
  query.select('.thread-scroll').boundingClientRect((rect) => {
    if (sample !== scrollSample || !pageActive || !rect || Array.isArray(rect) || rect.height === undefined) return;
    followOutput.value = event.detail.scrollTop + rect.height >= event.detail.scrollHeight - 70;
    if (followOutput.value) newOutput.value = false;
  }).exec();
}
// 前插的更早消息不算新回复：文本只从已加载的更早消息之后算起，前插不会触发跟底或“查看新回复”。
watch(() => store.messages.slice(store.olderCount).map((message) => (message.reasoningSummary ?? '') + message.text + (message.completion?.id ?? '')).join('') + store.materialTasks.map((t) => t.id + t.status + t.step).join('') + store.subject?.version + Boolean(store.subject?.confirmedAt), () => {
  if (followOutput.value) scheduleScrollToEnd(); else newOutput.value = true;
});
// 回到顶部时加载更早的一页。前插会把正在看的内容往下推：还在顶部就锚回前插前的第一条；等待期间已经滚远的保持原位（50 与 scroll-view 默认 upper-threshold 一致）。
async function loadOlder(): Promise<void> {
  const anchor = store.messages[0]?.id;
  await store.loadOlderMessages();
  if (!pageActive || !anchor || store.messages[0]?.id === anchor || threadScrollTop > 50) return;
  scrollTarget.value = '';
  void nextTick(() => { if (pageActive) scrollTarget.value = `msg-${anchor}`; });
}
watch(() => store.currentId, () => { followOutput.value = true; newOutput.value = false; editorOpen.value = false; editorError.value = ''; summaryOpen.value = false; saved.value = false; });
watch(() => store.subject?.id, () => { endFocus(); summaryOpen.value = false; processOpen.value = false; syncPreview(); });
watch(() => store.generating, (value) => { if (!value) { syncPreview(); if (store.messages.at(-1)?.practiceWrapUp) endFocus(); } });
watch(draft, (value) => {
  // 进到输入框的内容（服务端草稿、继续学习、学生输入）都归属于当时所在的会话；离开时只保存归属一致的草稿。
  draftOwner = store.currentId;
  if (!UI_MOCK || switchingTopic.value || !activeTopic.value) return;
  try { saveTopicDraft(activeTopic.value.id, value); } catch { uni.showToast({ title: '草稿暂未保存，请勿退出', icon: 'none' }); }
}, { flush: 'sync' });
async function onSend(): Promise<void> {
  const text = draft.value.trim();
  if (!text || store.generating || store.stopping || store.editingSubject || store.confirmingSubject || resolvingPractice.value) return;
  if (previewMeta.value?.recognition && previewMeta.value.recognition !== 'ready') return;
  focused.value = false;
  rememberChat();
  scrollToEnd();
  const ensure = text === preparedQuestion && preparedPracticeMode === 'ensure' && lessonFocus.value;
  if (ensure) {
    resolvingPractice.value = true; const session = sessionVersion(), source = lessonFocus.value!;
    try {
      const found = await getLessonPractice(source.artifactId, source.artifactVersion);
      if (!pageActive || session !== sessionVersion()) return;
      if (found.status !== 'none') {
        draft.value = ''; endFocus();
        if (found.status === 'succeeded' && found.artifactId) navigateStudyPage(`/pages/practice/index?artifactId=${encodeURIComponent(found.artifactId)}`);
        else { await store.refresh(); targetJobId.value = found.jobId; focusMaterial(); }
        return;
      }
    } catch (err) { uni.showToast({ title: err instanceof Error ? err.message : '练习状态暂时不可用，请重试', icon: 'none' }); return; }
    finally { resolvingPractice.value = false; }
  }
  targetJobId.value = '';
  // 发送前暂存：这一轮若因登录过期没发出去，重新登录后回到同一个会话时恢复到输入框。
  const sentAt = sessionVersion();
  stashPendingTurn(text, store.currentId); sentSession = sentAt;
  await store.send(text, text === preparedQuestion ? preparedAction : undefined, 'question', undefined, submissionRequestId ? { requestId: submissionRequestId } : undefined, { ...(exerciseFocus.value ?? lessonFocus.value ?? {}), ...(submissionRequestId ? { practiceSubmission: true } : {}), ...(ensure ? { practiceMode: 'ensure' as const } : {}) });
  // 本轮因登录过期或退出作废：输入框原样保留，暂存的文字留给重新登录后恢复。
  if (sentAt !== sessionVersion()) return;
  if (!store.error) { submissionRequestId = undefined; draft.value = ''; preparedAction = undefined; preparedQuestion = ''; preparedPracticeMode = undefined; }
}
// 本轮被服务端接收（开始运行）或结束：登录态没变就清掉暂存；登录过期时会话已变，暂存保留待恢复。
watch(() => store.currentRunId || !store.generating, (settled) => {
  if (settled && sentSession !== undefined) { settlePendingTurn(sentSession); sentSession = undefined; }
});
async function onConfirm(): Promise<void> {
  if (busy.value) return;
  busy.value = true;
  rememberChat();
  try { await store.confirm(); }
  catch (err) { store.error = err instanceof Error ? err.message : '核对失败'; }
  finally { busy.value = false; }
}
async function onStop(): Promise<void> {
  try { await store.stop(); }
  catch (err) { store.error = err instanceof Error ? err.message : '停止失败'; }
}
function newChat(): void { menuOpen.value = false; uni.switchTab({ url: '/pages/home/index', success: () => uni.$emit('luma:new-chat') }); }
function endFocus(): void { exerciseFocus.value = null; lessonFocus.value = null; preparedAction = undefined; preparedQuestion = ''; preparedPracticeMode = undefined; }
function finishFocus(): void {
  endFocus();
  if (store.currentId) navigateStudyPage(`/pages/chat/index?id=${encodeURIComponent(store.currentId)}&topic=${encodeURIComponent(store.activeSubjectId ?? '')}`, true);
}
function returnToPractice(): void {
  const focus = exerciseFocus.value; if (!focus) return;
  navigateStudyPage(`/pages/practice/index?artifactId=${encodeURIComponent(focus.artifactId)}&attemptId=${encodeURIComponent(focus.attemptId)}`, true);
}
function returnToLesson(): void {
  if (!lessonFocus.value) return;
  const target = lesson.value?.id ?? lessonFocus.value.artifactId;
  const pages = getCurrentPages();
  if (pages[pages.length - 2]?.route === 'pages/reader/index') {
    if (target !== lessonFocus.value.artifactId) uni.$emit('luma:reader-revision', { conversationId: store.currentId,
      fromArtifactId: lessonFocus.value.artifactId, artifactId: target, sectionId: lessonFocus.value.sectionId });
    uni.navigateBack();
  } else uni.redirectTo({ url: `/pages/reader/index?artifactId=${encodeURIComponent(target)}&sectionId=${encodeURIComponent(lessonFocus.value.sectionId ?? '')}&conversationId=${encodeURIComponent(store.currentId ?? '')}` });
}
function openConversation(id: string): void {
  menuOpen.value = false;
  if (id === store.currentId) return;
  endFocus();
  saved.value = false;
  void openLearning(id).then(restorePendingTurn, (err) => { store.error = err.message; });
}
function edit(): void {
  if (store.generating || store.confirmingSubject || store.editingSubject) return;
  focused.value = false;
  keyboardHeight.value = 0;
  editorError.value = '';
  editorOpen.value = true;
}
async function saveSubject(input: SubjectEdit): Promise<void> {
  editorError.value = '';
  try {
    if (await store.editSubject(input)) { endFocus(); editorOpen.value = false; uni.showToast({ title: '已保存，请重新核对', icon: 'none' }); }
  } catch (err) { editorError.value = err instanceof Error ? err.message : '保存失败，修改内容仍保留，请重试'; }
}
async function choosePart(index: number): Promise<void> {
  const subject = store.subject;
  if (!subject || (subject.activeSubquestionIndex ?? 0) === index) return;
  try { await store.editSubject({ content: subject.content, tags: subject.tags, subquestions: subquestions.value, subquestionIndex: index, expectedRevision: subject.version }); }
  catch (err) { store.error = err instanceof Error ? err.message : '小问切换失败，请重试'; }
}

function openTask(task: MaterialTaskView): void {
  if (!task.artifactId || task.status !== 'succeeded') return;
  navigateStudyPage(`/pages/${task.type === 'exercise_set' ? 'practice' : task.type === 'summary_card' ? 'summary-card' : 'reader'}/index?artifactId=${encodeURIComponent(task.artifactId)}&conversationId=${encodeURIComponent(store.currentId ?? '')}`);
}
async function retryTask(task: MaterialTaskView): Promise<void> {
  if (!task.jobId) return;
  try { await store.retryMaterial(task.jobId); }
  catch (err) { uni.showToast({ title: err instanceof Error ? err.message : '重试未能开始', icon: 'none' }); }
}
function rememberChat(): void { if (UI_MOCK && store.currentId) { try { rememberPreviewLocation(activeTopic.value?.id ?? store.currentId, 'chat'); } catch { /* 不阻断学习。 */ } } }
function upload(): void {
  if (!store.subject?.confirmedAt) { uni.showToast({ title: '请先核对当前题目', icon: 'none' }); return; }
  if (store.generating || switchingTopic.value) return;
  focused.value = false; processOpen.value = true;
}
function confirmProcess(text: string, subjectRevisionId: string): void {
  if (store.subject?.id !== subjectRevisionId) return;
  rememberChat(); void store.send(`这是我写的解题步骤，已核对转写与原稿一致（不代表解法正确）：\n${text}\n请先引导我检查过程。`);
}
async function save(): Promise<void> {
  if (!store.currentId || !store.subject?.confirmedAt || saving.value) return;
  saving.value = true;
  try { await saveCollection(exerciseFocus.value ? `exercise:${exerciseFocus.value.exerciseId}` : activeTopic.value?.id ?? store.activeSubjectId ?? store.currentId, {}); saved.value = true; if (UI_MOCK) notebook.refresh(); uni.showToast({ title: '已收藏到题集', icon: 'none' }); }
  catch (err) { uni.showToast({ title: err instanceof Error ? err.message : '保存失败，请重试', icon: 'none' }); }
  finally { saving.value = false; }
}
function syncPreview(): void {
  if (!UI_MOCK || previewStudy.value || !store.currentId) { previewMeta.value = null; return; }
  const root = previewRoot(store.currentId);
  previewMeta.value = root?.attachments?.length ? root : null;
}
// 上次因登录过期没发出去的文字：回到它所属的会话时放回输入框并清掉暂存。
function restorePendingTurn(): void {
  const pending = takePendingTurn(store.currentId);
  if (pending) draft.value = pending;
}
async function openLearning(id: string, topicId?: string): Promise<void> {
  clearTimeout(recognitionTimer);
  const root = UI_MOCK ? previewRoot(id) : undefined;
  switchingTopic.value = true;
  try {
    if (root?.topics?.length && (topicId || root.id !== id)) selectPreviewTopic(root.id, topicId ?? id);
    // 新页面实例的输入框恒为空：只有草稿确实属于 store 里的会话时才替它保存，否则会把上一个会话的草稿写成空串。
    if (!UI_MOCK && store.currentId && store.currentId !== id && ownsDraft(draftOwner, store.currentId)) await store.saveDraft(draft.value);
    await store.open(root?.id ?? id);
    if (!UI_MOCK && topicId && topicId !== store.activeSubjectId) await store.switchSubject(topicId, store.progress?.draft ?? '');
    syncPreview(); draft.value = UI_MOCK ? activeTopic.value?.draft ?? '' : store.progress?.draft ?? '';
    beginRecognition();
  } finally { switchingTopic.value = false; }
}
function beginRecognition(): void {
  clearTimeout(recognitionTimer);
  if (!pageActive || previewMeta.value?.recognition !== 'reading') return;
  const id = previewMeta.value.id, session = sessionVersion();
  recognitionTimer = setTimeout(async () => {
    if (!pageActive || session !== sessionVersion() || store.currentId !== id) return;
    try {
      recognizeAttachments(id); syncPreview(); await store.refresh();
    } catch { try { setRecognition(id, 'failed'); } catch { /* 保留原图。 */ } syncPreview(); }
  }, 900);
}
function recognitionAction(action: 'retry' | 'cancel' | 'fail'): void {
  const id = previewMeta.value?.id; if (!id) return;
  clearTimeout(recognitionTimer);
  try { setRecognition(id, action === 'retry' ? 'reading' : action === 'cancel' ? 'cancelled' : 'failed'); syncPreview(); void store.refresh(); if (action === 'retry') beginRecognition(); }
  catch { uni.showToast({ title: '状态未能保存，请重试', icon: 'none' }); }
}
async function selectTopic(id: string): Promise<void> {
  if (switchingTopic.value || store.generating || store.waitingJob || id === (activeTopic.value?.id ?? store.activeSubjectId)) return;
  const rootId = previewMeta.value?.id;
  switchingTopic.value = true; focused.value = false; keyboardHeight.value = 0;
  try {
    if (rootId) { selectPreviewTopic(rootId, id); await store.open(rootId); syncPreview(); }
    else { await store.switchSubject(id, draft.value); saved.value = false; }
    rememberChat();
    draft.value = UI_MOCK ? activeTopic.value?.draft ?? '' : store.progress?.draft ?? ''; scrollTarget.value = '';
    scrollToEnd();
  } catch (err) { uni.showToast({ title: err instanceof Error ? err.message : '切换失败，原进度仍保留', icon: 'none' }); }
  finally { switchingTopic.value = false; }
}
async function learnAll(): Promise<void> {
  if (!previewMeta.value) {
    if (!store.activeSubjectId) return;
    try { await store.switchSubject(store.activeSubjectId, draft.value, true); uni.showToast({ title: '已记下，按顺序逐项学习', icon: 'none' }); }
    catch (err) { uni.showToast({ title: err instanceof Error ? err.message : '保存失败，请重试', icon: 'none' }); }
    return;
  }
  try { planPreviewTopics(previewMeta.value.id); syncPreview(); uni.showToast({ title: '已记下，按顺序逐项学习', icon: 'none' }); }
  catch { uni.showToast({ title: '未能保存安排，请重试', icon: 'none' }); }
}
function simulate(): void {
  uni.showActionSheet({ itemList: ['模拟识别失败'], success: () => recognitionAction('fail') });
}
</script>

<template>
  <StudyDiscussion v-if="previewStudy" />
  <view v-else class="chat-page" :style="pageStyle">
    <LearningHeader :title="store.title || '新建对话'" @menu="menuOpen = true" @new="newChat" />
    <PreviewNotice />
    <view v-if="exerciseFocus" class="focus-note"><text>正在讨论 · {{ studyPreview(exerciseFocus.heading) }}</text><view><button @tap="returnToPractice">返回练习</button><button @tap="finishFocus">结束追问</button></view></view>
    <view v-else-if="lessonFocus" class="focus-note"><text>正在讨论 · {{ studyPreview(lessonFocus.heading) }}</text><view><button @tap="returnToLesson">返回讲解</button><button @tap="finishFocus">结束追问</button></view></view>
    <TopicNavigator v-if="topicNavigation && (!previewMeta || previewMeta.recognition === 'ready')" :root="topicNavigation" :disabled="store.generating || store.waitingJob || switchingTopic || store.editingSubject || busy" @select="selectTopic" @all="learnAll" />
    <view class="task-toolbar">
      <text class="stage">{{ previewMeta && previewMeta.recognition !== 'ready' ? '先读取图片，再核对内容' : status }}</text>
      <view class="toolbar-actions">
        <CollectionAction v-if="exerciseFocus" :subject-id="store.activeSubjectId ?? ''" :collection-key="`exercise:${exerciseFocus.exerciseId}`" /><button v-else :disabled="!store.subject?.confirmedAt || saving" @tap="save"><LumaIcon name="star" :size="12" /><text>{{ isSaved ? '已保存' : isKnowledge ? '保存记录' : '收藏这道题' }}</text></button>
      </view>
    </view>
    <view v-if="store.archivedAt" class="archive-notice"><LumaIcon name="archive" :size="14" /><text>这段对话已归档，继续提问会恢复到最近学习。</text></view>
    <scroll-view class="thread-scroll" scroll-y :scroll-into-view="scrollTarget" :scroll-with-animation="false" @scroll="onThreadScroll" @scrolltoupper="loadOlder">
      <view class="thread">
        <view v-if="store.loadingOlder" class="older-state"><view class="pulse" /><text>正在加载更早的消息…</text></view>
        <LearningRoute v-if="!UI_MOCK && store.learningRoute && !lessonFocus && !exerciseFocus" :route="store.learningRoute" :disabled="store.reconnecting || store.needsReconnect || store.generating || store.waitingJob || store.stopping || store.updatingRoute || store.editingSubject" @action="routeAction" @continue="continueRoute" />
        <view v-if="!UI_MOCK && sourceIds.length" class="source-attachments">
          <view class="source-heading"><text>已添加 {{ sourceIds.length }} 张图片</text><button @tap="previewRemoteAttachments(sourceIds)">查看原图</button></view>
          <text v-if="store.recognition?.text" class="source-prompt">{{ store.recognition.text }}</text>
        </view>
        <view v-if="!UI_MOCK && pendingRecognition" class="recognition-state">
          <view v-if="['queued', 'running'].includes(store.recognition?.status ?? '')" class="pulse" />
          <text>{{ ['queued', 'running'].includes(store.recognition?.status ?? '') ? '正在读取图片里的内容…' : store.recognition?.status === 'cancelled' ? '已暂停读取' : '这次未能读清图片' }}</text>
          <text class="check-note">{{ recognitionError || store.recognition?.error?.message || '多道题会分别列出，核对后再开始学习。' }}</text>
          <button v-if="recognitionError" @tap="store.refresh().then(scheduleRealRecognition)">重新连接</button>
          <button v-else-if="['queued', 'running'].includes(store.recognition?.status ?? '')" :disabled="recognitionBusy" @tap="realRecognitionAction('cancel')">取消本次读取</button>
          <button v-else-if="store.recognition?.status !== 'superseded'" :disabled="recognitionBusy" @tap="realRecognitionAction('retry')">重新读取</button>
        </view>
        <view v-if="previewMeta" class="source-attachments">
          <view class="source-heading"><text>本次添加 · {{ previewMeta.attachments?.length }} 张图片</text><button v-if="previewMeta.recognition === 'ready'" @tap="previewAttachment(previewMeta.attachments ?? [], 0)">查看原图</button><button @tap="simulate">模拟异常</button></view>
          <AttachmentStrip v-if="previewMeta.recognition !== 'ready'" :images="previewMeta.attachments ?? []" readonly />
          <text v-if="previewMeta.text" class="source-prompt">{{ previewMeta.text }}</text>
          <text class="mock-extraction">示例识别结果 · 当前未读取图片真实内容</text>
        </view>
        <view v-if="previewMeta && previewMeta.recognition !== 'ready'" class="recognition-state">
          <text class="empty-symbol">✳</text>
          <text>{{ previewMeta.recognition === 'reading' ? '正在整理图片里的内容…' : previewMeta.recognition === 'failed' ? '这次没能读清图片' : '已暂停读取' }}</text>
          <text class="check-note">{{ previewMeta.recognition === 'reading' ? '多道题会分别列出，你可以选择从哪一道开始。' : '图片和你的文字都在，可以重试，或返回首页更换。' }}</text>
          <button v-if="previewMeta.recognition === 'reading'" @tap="recognitionAction('cancel')">取消本次读取</button><button v-else @tap="recognitionAction('retry')">重新读取</button>
        </view>
        <view v-if="store.subject?.confirmedAt" class="subject-summary">
          <button class="summary-toggle" :aria-label="summaryOpen ? '收起已确认内容' : '展开已确认内容'" @tap="summaryOpen = !summaryOpen"><view><text class="summary-label">{{ sourceIds.length ? (isKnowledge ? '学习范围已确认' : '题目已确认') : (isKnowledge ? '当前学习范围' : '当前题目') }}<text v-if="activePart"> · 第 {{ (store.subject.activeSubquestionIndex ?? 0) + 1 }} 问</text></text><view v-if="!summaryOpen" class="summary-preview">{{ studyPreview(store.subject.content.text ?? "") }}</view></view><LumaIcon :name="summaryOpen ? 'chevron-up' : 'chevron-down'" :size="14" /></button>
          <view v-if="summaryOpen" class="summary-details"><view class="subject-text"><StudyText :text="store.subject.content.text ?? ''" /></view><view v-if="activePart" class="check-note"><StudyText :text="`当前小问：${activePart}`" /></view><button class="edit-action" :disabled="store.generating || store.confirmingSubject" @tap="edit">{{ isKnowledge ? '修改学习范围' : '修改题目' }}</button></view>
        </view>
        <view v-if="!store.messages.length && !store.subject && !previewMeta && !store.recognition" class="empty"><text class="empty-symbol">✳</text><text>从你卡住的那一步，开始。</text><text class="empty-caption">写下题目或知识点，我陪你一起想。</text></view>
        <view v-for="msg in store.messages" :key="msg.id" :id="`msg-${msg.id}`">
          <MessageBubble :role="msg.role" :text="msg.text" :reasoning-summary="msg.reasoningSummary" :reply="msg.reply" :diagrams="msg.diagrams" :incomplete="msg.incomplete" :streaming="store.generating && msg.runId === store.currentRunId" />
          <view v-if="msg.practiceClosureOffer && !msg.incomplete && !store.messages.some(message => message.practiceWrapUp?.attemptId === msg.practiceClosureOffer?.attemptId)" class="practice-closure-actions">
            <button :disabled="!ready" @tap="confirmPracticeEnd(msg.practiceClosureOffer.attemptId)">结束本轮</button>
            <button :disabled="!ready" @tap="continuePracticeDiscussion">继续讨论</button>
          </view>
          <view v-if="msg.collectionOffer && !msg.incomplete" class="collection-invitation"><text>{{ msg.collectionOffer.reason }}</text><CollectionAction :subject-id="store.activeSubjectId ?? ''" :collection-key="msg.collectionOffer.key" /></view>
          <view v-if="msg.collectionConfirmation && !msg.incomplete" class="collection-invitation"><text>要收藏的题目</text><StudyText :text="msg.collectionConfirmation.question" /><CollectionAction :subject-id="store.activeSubjectId ?? ''" :collection-key="msg.collectionConfirmation.key" label="确认收藏" /></view>
          <view v-for="offer in !msg.incomplete ? msg.collectionOffers ?? [] : []" :key="offer.key" class="collection-invitation"><text v-if="offer.reason">{{ offer.reason }}</text><StudyText v-if="offer.question" :text="offer.question" /><CollectionAction :subject-id="store.activeSubjectId ?? ''" :collection-key="offer.key" :label="offer.label" /></view>
          <LearningCompletion v-if="msg.completion" :completion="msg.completion" :celebrate="store.completedLearning?.id === msg.completion.id"
            :has-task="store.materialTasks.some(t => t.type === 'summary_card' && t.runId === msg.completion?.runId)"
            :disabled="msg.completion.subjectRevisionId !== store.subject?.id || latestNoteOffers[msg.completion.nodeId] !== msg.completion.id || store.learningRoute?.nodes.find(n => n.id === msg.completion?.nodeId)?.status !== 'checked'"
            :requesting="store.requestingSummaryId === msg.completion.id" :error="store.summaryErrors[msg.completion.id]"
            @generate="generateSummary(msg.completion)" />
          <view v-for="task in cardsByMessage[msg.id] || []" :id="`material-${task.id.replace(/[^a-zA-Z0-9_-]/g, '-')}`" :key="task.id"><MaterialTaskCard :task="task" :busy="store.generating || store.waitingJob" :retrying="task.jobId === store.retryingJobId" :can-stop="!task.historical && store.waitingJob" @open="openTask(task)" @retry="retryTask(task)" @stop="onStop" /></view>
        </view>
        <view v-if="unanchoredTarget" :id="`material-${unanchoredTarget.id.replace(/[^a-zA-Z0-9_-]/g, '-')}`"><MaterialTaskCard :task="unanchoredTarget" :busy="store.generating || store.waitingJob" :retrying="unanchoredTarget.jobId === store.retryingJobId" @open="openTask(unanchoredTarget)" @retry="retryTask(unanchoredTarget)" /></view>
        <view v-if="store.subject && !store.subject.confirmedAt" class="confirmation">
          <view class="card-heading"><text>{{ isKnowledge ? '核对学习范围' : '确认题目内容' }}</text><text class="revision">{{ store.subject.version > 1 ? '已修改 · 待确认' : '待确认' }}</text></view>
          <view class="subject-text"><StudyText :text="store.subject.content.text ?? ''" /></view>

          <view v-if="subquestions.length > 1" class="part-options"><text class="check-note">这次先学哪一问？</text><button v-for="(part, index) in subquestions" :key="index" :class="{ selected: (store.subject.activeSubquestionIndex ?? 0) === index }" :disabled="store.editingSubject || store.generating || busy" @tap="choosePart(index)"><text class="part-index">{{ (store.subject.activeSubquestionIndex ?? 0) === index ? '●' : '○' }}</text><view class="part-copy"><StudyText :text="part" /></view></button></view>
          <text class="check-note">{{ store.subject.version > 1 ? '后续讲解与练习将依据修改后的内容。' : isKnowledge ? '确认要学习的内容，不清楚的范围可以先补充。' : '请检查题干、公式和已知条件。' }}</text>
          <text v-for="(item, index) in uncertainties" :key="index" class="check-note">待核对：{{ item }}</text><view class="confirmation-actions"><button class="edit-action" :disabled="busy || store.generating || store.editingSubject" @tap="edit">{{ isKnowledge ? '补充内容' : '修改题目' }}</button><button class="confirm-action" :disabled="busy || store.generating || store.editingSubject" @tap="onConfirm">{{ busy ? '正在确认…' : confirmLabel }}</button></view>
        </view>
        <ThinkingIndicator v-if="store.generating && !streaming && !store.reconnecting" :label="progressLabel" />
        <view v-if="store.waitingJob && !currentTaskPending && !store.reconnecting" class="progress-state"><view class="pulse" /><text>Luma 正在整理回复…</text></view>
        <view v-if="store.reconnecting" class="progress-state"><view class="pulse" /><text>正在重新连接，核对已保存的回复…</text></view>
        <view v-if="store.error && !store.reconnecting" class="error"><text>{{ store.error }}</text><text class="error-caption">已完成的对话仍会保留。</text><button v-if="store.needsReconnect" class="retry-link" @tap="store.reconnect">重新连接</button><button v-else-if="store.retryRunId && !store.generating && !store.waitingJob" class="retry-link" @tap="store.retry">重新生成这次回复</button></view>
        <button v-if="store.generating || (store.waitingJob && !currentTaskPending)" class="stop" @tap="onStop">停止本次生成</button>
        <view v-if="previewMeta?.recognition === 'ready' && ready && nextTopic" class="next-topic"><text>{{ previewMeta.learnAll ? '逐项学习已安排，按自己的节奏继续' : '当前内容先学到这里，也可以继续追问' }}</text><button :disabled="store.generating" @tap="selectTopic(nextTopic.id)">看看下一{{ unit }}<LumaIcon name="arrow-diagonal" :size="13" /></button></view>
        <view id="thread-end" class="thread-end" />
      </view>
    </scroll-view>
    <view v-if="(!previewMeta || previewMeta.recognition === 'ready') && !pendingRecognition" class="input-dock">
      <button v-if="newOutput" class="new-output" @tap="scrollToEnd">查看新回复 ↓</button>
      <view class="composer">
        <textarea v-model="draft" class="input" :maxlength="2000" :focus="focused" placeholder="写下你的思路，或继续追问…" placeholder-style="color:#a0ad92;font-size:14px" :show-confirm-bar="false" :adjust-position="false" :disabled="menuOpen || accountOpen || editorOpen" @blur="focused = false" @keyboardheightchange="keyboardHeight = editorOpen ? 0 : $event.detail.height" />
        <view class="composer-bar"><button class="upload" @tap="upload"><LumaIcon name="plus" :size="14" /><text>上传过程</text></button><button class="send" :disabled="!draft.trim() || store.reconnecting || store.needsReconnect || store.waitingJob || store.generating || store.stopping || store.editingSubject || store.confirmingSubject" aria-label="发送消息" @tap="onSend"><LumaIcon name="arrow-up" white :size="21" /></button></view>
      </view>
    </view>
    <AccountPanel :open="accountOpen" @close="accountOpen = false" />
    <SubjectEditor :open="editorOpen" :subject="store.subject" :saving="store.editingSubject" :error="editorError" @close="editorOpen = false" @save="saveSubject" />
    <ProcessSheet v-if="store.currentId && store.subject" :conversation-id="store.currentId" :subject-revision-id="store.subject.id" :key="`${activeTopic?.id ?? store.currentId}:${store.subject?.version}`" :open="processOpen" :scope="activeTopic?.id ?? store.currentId" :revision="store.subject?.version ?? 1" @close="processOpen = false" @confirm="confirmProcess" />
    <LearningDrawer :open="menuOpen" @close="menuOpen = false" @new="newChat" @select="openConversation" @account="accountOpen = true" />
  </view>
</template>

<style scoped>
.chat-page { display:flex; flex-direction:column; box-sizing:border-box; background:#f8f7f2; color:#354a37; overflow:hidden; }
.chat-page button { margin:0; padding:0; border:0; background:transparent; font-weight:400; line-height:1.6; }
.chat-page button::after { border:0; }
.task-toolbar { display:flex; align-items:center; justify-content:space-between; gap:12rpx; min-height:74rpx; padding:0 32rpx; border-bottom:1rpx solid #e4e8dc; background:#fafbf5; flex-shrink:0; }
.stage { max-width:49%; font-size:18rpx; color:#8c9c7e; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.toolbar-actions { display:flex; align-items:center; gap:24rpx; }
.toolbar-actions button { display:flex; align-items:center; gap:5rpx; min-height:72rpx; color:#718661; font-size:20rpx; white-space:nowrap; }
.toolbar-actions button[disabled] { opacity:.45; }
.archive-notice { display:flex; align-items:center; gap:14rpx; padding:18rpx 32rpx; flex-shrink:0; color:#8c9279; background:#eef0e6; font-size:21rpx; line-height:1.8; }
.thread-scroll { flex:1; height:0; min-height:0; }
.thread { position:relative; padding:36rpx 32rpx 0; }
.older-state { position:absolute; top:0; left:0; right:0; height:36rpx; display:flex; align-items:center; justify-content:center; gap:12rpx; color:#94a086; font-size:21rpx; }
.empty { display:flex; flex-direction:column; align-items:center; gap:24rpx; padding:100rpx 20rpx; font-size:28rpx; color:#6a7d5d; }
.empty-symbol { font-size:48rpx; color:#92a27c; }
.empty-caption { font-size:23rpx; color:#a1ad94; }
.confirmation { margin:0 0 36rpx 68rpx; padding:24rpx 0 8rpx; border-top:1rpx solid #dfe5d5; border-bottom:1rpx solid #e5e9df; }
.card-heading { display:flex; justify-content:space-between; gap:14rpx; font-size:25rpx; color:#54694b; }
.revision { font-size:19rpx; color:#a38b69; flex-shrink:0; padding-top:4rpx; }
.subject-text { display:block; margin:22rpx 0; white-space:pre-wrap; overflow-wrap:anywhere; font-size:27rpx; line-height:1.9; color:#3e4a37; }
.check-note { display:block; font-size:21rpx; color:#9aa58c; line-height:1.8; }
.confirmation-actions { display:flex; align-items:center; justify-content:space-between; gap:12rpx; margin-top:24rpx; }
.chat-page .edit-action { color:#80916f; font-size:22rpx; padding:16rpx 4rpx; text-align:left; }
.chat-page .confirm-action { min-height:80rpx; padding:18rpx 4rpx 18rpx 16rpx; box-sizing:border-box; color:#4f6652; font-size:24rpx; font-weight:500; }
.chat-page .confirm-action[disabled],.chat-page .edit-action[disabled] { opacity:.5; }
.subject-summary { margin-bottom:32rpx; border-bottom:1rpx solid #e3e8dc; }
.chat-page .summary-toggle { display:flex; align-items:center; justify-content:space-between; gap:20rpx; width:100%; padding:0 0 24rpx; text-align:left; }
.summary-toggle>view { flex:1; min-width:0; }
.summary-label { color:#879779; font-size:21rpx; }
.summary-preview { margin-top:10rpx; font-size:23rpx; color:#667b5a; overflow:hidden; white-space:nowrap; text-overflow:ellipsis; }
.summary-details { padding-bottom:16rpx; }
.summary-details .subject-text { margin-top:0; }
.part-options { margin:20rpx 0; }
.chat-page .part-options button { display:flex; align-items:flex-start; gap:12rpx; width:100%; text-align:left; padding:14rpx 0; font-size:22rpx; color:#97a18d; }
.part-options button.selected { color:#4f6652; }
.part-index { flex-shrink:0; }
.part-copy { flex:1; min-width:0; overflow-wrap:anywhere; }
.focus-note { padding:20rpx 32rpx; border-bottom:1rpx solid #e1e7d8; background:#f0f3e9; font-size:23rpx; color:#6b805f; flex-shrink:0; }
.focus-note>view { display:flex; gap:32rpx; }
.focus-note button { font-size:22rpx; color:#78916a; min-height:64rpx; }
.progress-state { display:flex; align-items:center; gap:14rpx; padding:20rpx 0 24rpx 68rpx; color:#94a086; font-size:23rpx; }
.pulse { width:10rpx; height:10rpx; background:#91a27c; border-radius:50%; }
.error { margin:12rpx 0 16rpx 68rpx; padding:22rpx; background:#f4eee5; border-radius:16rpx; color:#a47d61; font-size:24rpx; }
.error .retry-link { display:inline-block; margin-top:16rpx; color:#566e4e; font-size:23rpx; border-bottom:1rpx solid #b9c4af; }
.error-caption { display:block; margin-top:9rpx; color:#a59a88; font-size:20rpx; }
.chat-page .stop { color:#a08464; font-size:22rpx; padding:16rpx; }
.thread-end { height:20rpx; }
.input-dock { padding:14rpx 24rpx max(24rpx,env(safe-area-inset-bottom)); flex-shrink:0; background:#f8f7f2; }
.chat-page .new-output { margin:0 auto 12rpx; width:fit-content; padding:10rpx 20rpx; color:#718861; font-size:22rpx; }
.composer { padding:22rpx 26rpx 18rpx; border:1rpx solid #dde5d1; border-radius:38rpx; background:#fffefa; }
.input { box-sizing:border-box; width:100%; height:76rpx; max-height:180rpx; font-size:29rpx; line-height:1.75; color:#405443; }
.composer-bar { display:flex; align-items:center; justify-content:space-between; margin-top:8rpx; }
.chat-page .upload { display:flex; align-items:center; gap:6rpx; min-height:72rpx; font-size:22rpx; color:#8e9b81; }
.chat-page .send { display:flex; align-items:center; justify-content:center; width:72rpx; height:72rpx; flex-shrink:0; background:#4f6652; border-radius:50%; }
.chat-page .send[disabled] { background:#b9c4b2; }
.source-attachments { padding-bottom:24rpx; margin-bottom:30rpx; border-bottom:1rpx solid #e4e8dd; }
.source-heading { display:flex; align-items:center; justify-content:space-between; color:#9ba58d; font-size:20rpx; }
.source-heading button { display:flex; align-items:center; min-height:72rpx; color:#ad9b81; font-size:19rpx; }
.source-prompt { display:block; color:#6f8262; font-size:25rpx; line-height:1.8; }
.mock-extraction { display:block; color:#ad997a; font-size:19rpx; line-height:1.8; }
.recognition-state { display:flex; align-items:center; flex-direction:column; gap:24rpx; padding:50rpx 20rpx; text-align:center; color:#6a815d; font-size:28rpx; }
.recognition-state button { min-height:88rpx; color:#8b9e7c; font-size:24rpx; }
.next-topic { display:flex; justify-content:space-between; gap:16rpx; align-items:center; margin-top:36rpx; border-top:1rpx solid #e0e6d8; color:#a1aa94; font-size:19rpx; }
.next-topic button { display:flex; align-items:center; gap:10rpx; min-height:96rpx; color:#718a60; font-size:23rpx; flex-shrink:0; }
</style>

<style scoped>
.practice-closure-actions { display:flex; gap:24rpx; margin:16rpx 0; }
.practice-closure-actions button { min-height:80rpx; padding:12rpx 24rpx; color:#546f48; background:#edf1e7; border-radius:18rpx; font-size:25rpx; }
.collection-invitation { margin:16rpx 0; padding:18rpx 0; color:#8d9a80; font-size:23rpx; line-height:1.8; }
</style>
