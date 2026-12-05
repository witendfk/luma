<script setup lang="ts">
import { usePageViewport } from '@/composables/usePageViewport';
import { navigateStudyPage, rememberStudyPage } from '@/utils/study-navigation';
import { computed, ref } from 'vue';
import { onHide, onLoad, onShow, onUnload } from '@dcloudio/uni-app';
import LumaIcon from '@/components/LumaIcon.vue';
import StudyText from '@/components/StudyText.vue';
import AttachmentStrip from '@/components/AttachmentStrip.vue';
import AnswerTranscriptSheet from '@/components/AnswerTranscriptSheet.vue';
import CollectionAction from '@/components/CollectionAction.vue';
import { previewRemoteAttachments } from '@/api/uploads';
import { usePracticeStore } from '@/stores/practice';
import type { PracticeRedoMode } from '@luma/shared';

const study = usePracticeStore();
const keyboard = ref(0), scrollTop = ref(0), reviewTarget = ref(''), fullReview = ref(false);
const { pageStyle } = usePageViewport(keyboard);
const transcriptOpen = ref(false), applyingTranscript = ref(false);
const answerEditing = ref(false), historyOpen = ref(false);
const roundStatus = (stage: string) => ({ doing: '作答中', review: '待讨论', summary: '已完成', intro: '未开始' }[stage] ?? '练习');
const roundDate = (value: string) => { const date = new Date(value); return `${date.getMonth() + 1}月${date.getDate()}日 ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`; };
async function showHistory(): Promise<void> { await run(async () => { await study.refreshHistory(); historyOpen.value = true; }); }
async function switchRound(id: string): Promise<void> { await run(async () => { await study.switchAttempt(id); historyOpen.value = false; fullReview.value = false; answerEditing.value = false; transcriptOpen.value = false; keyboard.value = 0; goTop(); }); }
function redo(mode: PracticeRedoMode): void {
  uni.showModal({ title: mode === 'all' ? '全部重做' : '重做需巩固题', content: '将开始新一轮空白作答，原轮次的作答、照片和讨论记录会完整保留，可在历史轮次中查看。', confirmText: '开始重做', confirmColor: '#4f6652', success: (res) => { if (res.confirm) void run(async () => { await study.redo(mode); fullReview.value = false; answerEditing.value = false; goTop(); }); } });
}
function finishRound(): void {
  uni.showModal({ title: '先结束这轮练习？', content: '作答和讨论都会保留，尚未完成的题目以后可以继续练。', confirmText: '结束本轮', cancelText: '继续作答', success: res => {
    if (res.confirm) void run(async () => { await study.complete(); goTop(); });
  } });
}
let artifactId = '', attemptId: string | undefined, loaded = false;
const draft = computed({ get: () => study.current?.myAnswer?.textDraft ?? '', set: (text: string) => study.edit({ textDraft: text }) });
const difficultyLabel = (value: string) => ({ basic: '基础理解', variant: '同类变式', transfer: '综合应用', review: '复测' }[value] ?? '对点练习');
const feedbackLabel = (ex: any) => ex.myAnswer?.assessment?.status === 'pending' ? '等待讨论' : ({ correct: '本题已完成', partial: '还有一步待理解', incorrect: '继续检查思路', unclear: '待补充说明' }[ex.myAnswer?.assessment?.verdict as string] ?? (ex.myAnswer?.selfEval ? '历史自评记录' : '尚未讨论'));
onLoad(async (query) => { artifactId = query?.artifactId ?? ''; attemptId = query?.attemptId; await load(); if (!study.attempt && study.material) await study.start(); loaded = true; rememberStudyPage({ artifactId, attemptId: study.attempt?.id }); });
onShow(() => { if (loaded) void run(() => study.resume()); });
onHide(() => { keyboard.value = 0; void study.flush().catch(() => { /* 本机草稿保留，同步状态可重试。 */ }); });
onUnload(() => { void study.flush().catch(() => {}); });
async function load(): Promise<void> { if (!artifactId) { study.error = '缺少练习来源，请从对话中的练习卡进入'; return; } await study.open(artifactId, attemptId); }
async function run(action: () => Promise<unknown>): Promise<void> { try { await action(); } catch (err) { uni.showToast({ title: err instanceof Error ? err.message : '操作未完成，请重试', icon: 'none', duration: 2500 }); } }
function goTop(): void { scrollTop.value = scrollTop.value === 0 ? 1 : 0; }
async function back(): Promise<void> {
  if (study.busy) return;
  try { await study.flush(); } catch { uni.showToast({ title: '草稿未同步，请先重试保存', icon: 'none' }); return; }
  if (study.material && study.attempt?.stage === 'summary' && (study.attempt.flowVersion ?? 1) >= 2 && !study.isHistorical) {
    navigateStudyPage(`/pages/chat/index?id=${encodeURIComponent(study.material.conversationId)}&topic=${encodeURIComponent(study.material.subjectId)}&wrapUpAttemptId=${encodeURIComponent(study.attempt.id)}`, true);
    return;
  }
  if (study.material) navigateStudyPage(`/pages/chat/index?id=${encodeURIComponent(study.material.conversationId)}&topic=${encodeURIComponent(study.material.subjectId)}`, true);
  else if (getCurrentPages().length > 1) uni.navigateBack(); else uni.switchTab({ url: '/pages/home/index' });
}
async function jump(index: number): Promise<void> { transcriptOpen.value = false; await run(async () => { await study.jump(index); answerEditing.value = false; keyboard.value = 0; goTop(); }); }
async function applyTranscript(text: string, mode: 'append' | 'replace'): Promise<void> {
  if (applyingTranscript.value || !study.current) return;
  applyingTranscript.value = true;
  try { await study.applyTranscript(text, mode, study.current.id); transcriptOpen.value = false; answerEditing.value = false; keyboard.value = 0; }
  catch (err) { uni.showToast({ title: err instanceof Error ? err.message : '保存未完成，转写仍保留', icon: 'none' }); }
  finally { applyingTranscript.value = false; }
}
async function submit(): Promise<void> {
  await run(async () => {
    const result = await study.submitQuestion();
    await ask(study.current!.id, false, result.requestId);
  });
}
async function ask(id: string, hint = false, submissionRequestId?: string): Promise<void> {
  await run(async () => {
    await study.flush();
    if (study.pendingPhotos.length) throw new Error('请先上传或移除本题待上传照片，再追问');
    const doc = study.material, attempt = study.attempt;
    if (!doc || !attempt) return;
    rememberStudyPage({ artifactId: doc.id, attemptId: attempt.id });
    await study.jump(attempt.exercises.findIndex((ex) => ex.id === id));
    const question = submissionRequestId ? '这是我的作答，请帮我看看思路。' : hint ? '这道题我没思路，请给我一点方向提示。' : study.stage === 'doing' ? '这道题我卡住了，请结合我的作答引导我检查。' : '这道题的解析我还没理解，请结合我的作答讲讲。';
    navigateStudyPage(`/pages/chat/index?id=${encodeURIComponent(doc.conversationId)}&topic=${encodeURIComponent(doc.subjectId)}&artifactId=${encodeURIComponent(doc.id)}&artifactVersion=${doc.version}&attemptId=${encodeURIComponent(attempt.id)}&exerciseId=${encodeURIComponent(id)}&question=${encodeURIComponent(question)}${submissionRequestId ? `&practiceSubmission=1&submissionRequestId=${encodeURIComponent(submissionRequestId)}` : ''}`);
  });
}
</script>

<template>
  <view class="practice-page" :style="pageStyle">
    <view class="page-header"><button @tap="back"><LumaIcon name="chevron-left" :size="18" /><text>返回学习</text></button><text>配套练习</text><text class="header-space" /></view>
    <view v-if="study.loading" class="unavailable"><text>正在打开练习…</text></view>
    <view v-else-if="study.error" class="unavailable"><text>{{ study.error }}</text><button @tap="load">重新加载</button></view>
    <template v-else-if="study.material">
      <CollectionAction :subject-id="study.material.subjectId" :collection-key="study.current ? `exercise:${study.current.id}` : undefined" />
      <view v-if="study.attempt" class="round-tools"><text>第 {{ study.roundNumber }} 轮 · {{ study.isHistorical ? '历史记录 · 只读' : roundStatus(study.stage) }}</text><button :disabled="study.busy" @tap="showHistory">历史轮次 · {{ study.history.length }}</button></view>
      <view v-if="study.saveError" class="save-warning"><text>{{ study.saveError }}</text><button v-if="study.hasConflict" @tap="study.recoverDraft()">恢复本机草稿</button><button v-else @tap="run(() => study.flush())">重试同步</button></view>
      <scroll-view class="content-scroll" scroll-y :scroll-top="scrollTop" :scroll-into-view="reviewTarget">
        <view class="sheet">
          <template v-if="study.stage === 'intro'">
            <text class="eyebrow">PRACTICE</text><text class="page-title">试着自己走一遍。</text><text class="intro">{{ study.exercises.length }} 道同知识点练习，先写下尝试，遇到卡点随时回到对话。</text>
            <view class="route"><text class="route-active">独立尝试</text><text>对照解析</text><text>回顾巩固</text></view>
            <view v-for="(exercise, i) in study.exercises" :key="exercise.id" class="task-row"><text class="number">{{ String(i + 1).padStart(2, '0') }}</text><view><text class="task-title">{{ exercise.topic }}</text><text class="muted">{{ difficultyLabel(exercise.difficulty) }}</text></view></view>
            <text class="footnote">作答会自动保存，暂时不会也可以先记下来。</text>
          </template>
          <template v-else-if="study.stage === 'doing' && study.current">
            <view class="progress"><text>第 {{ study.index + 1 }} / {{ study.exercises.length }} 题</text><text>{{ study.answered }} 题已有记录</text></view>
            <view class="progress-line"><view :style="{ width: (study.index + 1) / study.exercises.length * 100 + '%' }" /></view>
            <view class="question-nav"><button v-for="(ex, i) in study.exercises" :key="ex.id" :disabled="study.busy" :class="{ active: study.index === i, recorded: study.attempt?.exercises[i]?.myAnswer?.textDraft || study.attempt?.exercises[i]?.myAnswer?.photoIds.length || study.attempt?.exercises[i]?.myAnswer?.markedUnknown }" :aria-label="`跳到第 ${i + 1} 题`" @tap="jump(i)">{{ i + 1 }}</button></view>
            <text class="eyebrow">{{ study.current.topic }} · {{ difficultyLabel(study.current.difficulty) }}</text><view class="exercise-stem"><StudyText :text="study.current.stem" /></view>
            <view class="answer-heading"><text>我的思路与答案</text><view class="answer-heading-tools"><button v-if="draft.trim()" :disabled="study.busy" @tap="answerEditing = !answerEditing; keyboard = 0">{{ answerEditing ? '查看排版' : '修改作答' }}</button><text class="saved">{{ study.saving ? '正在保存…' : study.dirty.length ? '待同步' : '已保存' }}</text></view></view>
            <textarea v-if="answerEditing || !draft.trim()" :key="study.current.id" v-model="draft" :disabled="study.busy" class="draft" :maxlength="8000" placeholder="写下第一步，或试着完整推一遍…" :adjust-position="false" :show-confirm-bar="false" @focus="answerEditing = true" @keyboardheightchange="keyboard = $event.detail.height" />
            <view v-else class="answer-preview"><StudyText :text="draft" /></view>
            <text v-if="answerEditing || !draft.trim()" class="input-note">普通写法就好：x^2、1/(x+1)、a5、3*2，也可以直接描述思路。</text>
            <view class="answer-photos">
              <button class="photo-add" :disabled="study.busy" @tap="run(() => study.addPhotos())"><LumaIcon name="photo" :size="15" />{{ study.busy ? '正在处理…' : '添加作答照片' }}<text class="photo-count">{{ study.current.myAnswer?.photoIds.length ?? 0 }}/3</text></button>
              <view v-for="(id, i) in study.current.myAnswer?.photoIds ?? []" :key="id" class="photo-row"><button :disabled="study.busy" @tap="previewRemoteAttachments(study.current!.myAnswer!.photoIds, i)"><LumaIcon name="photo" :size="14" />作答照片 {{ i + 1 }} · 查看</button><button :disabled="study.busy" :aria-label="`移除作答照片${i + 1}`" @tap="study.edit({ photoIds: study.current!.myAnswer!.photoIds.filter((p) => p !== id) })"><LumaIcon name="close" :size="13" /></button></view>
              <button v-if="study.current.myAnswer?.photoIds.length && !study.pendingPhotos.length" class="photo-add" :disabled="study.busy || study.saving || !!study.dirty.length" @tap="transcriptOpen = true">提取作答文字<LumaIcon name="arrow-diagonal" :size="12" /></button>
              <template v-if="study.pendingPhotos.length"><AttachmentStrip :images="study.pendingPhotos" :readonly="study.busy" :replaceable="false" @remove="study.removePendingPhoto" /><text class="pending-note">{{ study.busy ? '正在上传照片，请稍候…' : '照片尚未同步，可重新上传或移除；切题后仍会保留。' }}</text><button v-if="!study.busy" class="photo-add" @tap="run(() => study.addPhotos(true))">重新上传照片</button></template>
            </view>
            <text v-if="study.current.myAnswer?.assessment" class="help-note">{{ feedbackLabel(study.current) }}</text>
            <view v-if="study.current.myAnswer?.assessment?.answerText && study.current.myAnswer.assessment.answerText !== draft" class="my-answer"><text class="small-label">对话中补充的作答</text><StudyText :text="study.current.myAnswer.assessment.answerText" /></view>
            <StudyText v-if="study.current.myAnswer?.assessment?.feedback" :text="study.current.myAnswer.assessment.feedback" />
            <text v-if="study.current.myAnswer?.assessment?.assistance && study.current.myAnswer.assessment.assistance !== 'none'" class="help-note">{{ study.current.myAnswer.assessment.verdict === 'correct' ? '在提示帮助下完成' : '已获得提示，可继续尝试' }}</text>
            <view class="answer-tools"><button :disabled="study.busy" @tap="ask(study.current!.id, true)">给我一点提示</button><button :disabled="study.busy" class="ask-link" @tap="ask(study.current!.id)">聊聊这道题<LumaIcon name="arrow-diagonal" :size="12" /></button></view>
            <button class="unknown" :disabled="study.busy" :class="{ marked: study.current.myAnswer?.markedUnknown }" @tap="study.edit({ markedUnknown: !study.current?.myAnswer?.markedUnknown })"><text class="check">{{ study.current.myAnswer?.markedUnknown ? '✓' : '' }}</text><text>这题暂时不会，先记下来</text></button>
            <button class="unknown" :disabled="study.busy" @tap="finishRound">先结束这轮练习</button>
          </template>
          <template v-else>
            <text class="eyebrow">MY PRACTICE</text><text class="page-title">留下尝试，接着想明白。</text>
            <text class="intro">{{ study.stage === 'summary' ? '这轮作答已保存，可以回看讨论或再做一次。' : '已有作答保留在这里，接回对话继续讨论。' }}</text>
            <view v-for="(exercise, i) in study.attempt?.exercises" :key="exercise.id" class="review-section">
              <text class="task-title">{{ i + 1 }} · {{ exercise.topic }}</text><StudyText :text="exercise.stem" />
              <view class="my-answer"><text class="small-label">我的作答</text><StudyText :text="exercise.myAnswer?.textDraft || (exercise.myAnswer?.photoIds.length ? '已添加作答照片' : '暂未作答')" /><button v-if="exercise.myAnswer?.photoIds.length" class="photo-add" @tap="previewRemoteAttachments(exercise.myAnswer.photoIds)">查看作答照片</button></view>
              <view v-if="exercise.myAnswer?.assessment?.answerText && exercise.myAnswer.assessment.answerText !== exercise.myAnswer.textDraft" class="my-answer"><text class="small-label">对话中补充的作答</text><StudyText :text="exercise.myAnswer.assessment.answerText" /></view>
              <text class="help-note">{{ feedbackLabel(exercise) }}</text>
              <StudyText v-if="exercise.myAnswer?.assessment?.feedback" :text="exercise.myAnswer.assessment.feedback" />
              <button v-if="!study.isHistorical && study.stage === 'review'" class="ask-link" @tap="run(async () => { await study.jump(i); await submit(); })">提交这份作答，继续讨论</button>
              <button class="ask-link" @tap="ask(exercise.id)">继续讨论这道题<LumaIcon name="arrow-diagonal" :size="12" /></button>
            </view>
            <view v-if="!study.isHistorical && study.stage === 'summary'" class="result-links"><button v-if="study.needsPractice.length" @tap="redo('needs_practice')">再练待巩固题</button><button @tap="redo('all')">再做一次</button></view>
          </template>
        </view>
      </scroll-view>
      <view class="action-dock">
        <template v-if="study.isHistorical"><text class="dock-note">历史作答 · 只读保留</text><button class="primary" :disabled="study.busy" @tap="switchRound(study.history[0]!.id)">回到当前轮次</button></template>
        <template v-else-if="study.stage === 'intro'"><text class="dock-note">先给自己一点思考时间</text><button class="primary" :disabled="study.busy" @tap="study.start()"><text>{{ study.busy ? '正在开始…' : '开始作答' }}</text><LumaIcon name="arrow-diagonal" :size="14" /></button></template>
        <template v-else-if="study.stage === 'doing'"><button v-if="study.index < study.exercises.length - 1" class="secondary" :disabled="study.busy" @tap="jump(study.index + 1)">下一题</button><text v-else class="dock-note">作答自动保存</text><button class="primary" :disabled="study.busy" @tap="submit()"><text>{{ study.busy ? '正在保存…' : '提交作答，聊聊思路' }}</text><LumaIcon name="arrow-diagonal" :size="14" /></button></template>
        <template v-else-if="study.stage === 'review'"><text class="dock-note">作答已保留</text><button class="primary" @tap="ask(study.current!.id)">回到对话讨论</button></template>
        <template v-else><text class="dock-note">本轮已完成</text><button class="primary" @tap="back"><text>回到对话</text><LumaIcon name="arrow-diagonal" :size="14" /></button></template>
      </view>
    </template>
    <view v-if="historyOpen" class="history-layer luma-overlay"><view class="scrim" @tap="historyOpen = false" /><view class="history-sheet"><view class="history-heading"><text>练习轮次</text><button aria-label="关闭历史轮次" @tap="historyOpen = false"><LumaIcon name="close" :size="18" /></button></view><text class="history-note">旧作答与讨论完整保留，查看不会改变当前进度。</text><scroll-view class="history-list" scroll-y><button v-for="(round, i) in study.history" :key="round.id" :disabled="study.busy" @tap="switchRound(round.id)"><view><text class="history-title">第 {{ study.history.length - i }} 轮 · {{ round.exerciseCount }} 题{{ i === 0 ? ' · 当前' : '' }}</text><text class="history-date">{{ roundDate(round.createdAt) }}</text></view><text>{{ round.id === study.attempt?.id ? '正在查看' : roundStatus(round.stage) }}</text></button></scroll-view></view></view>
    <AnswerTranscriptSheet v-if="study.material && study.attempt && study.current && study.stage === 'doing'" :open="transcriptOpen" :conversation-id="study.material.conversationId" :subject-revision-id="study.material.subjectRevisionId" :attempt-id="study.attempt.id" :exercise-id="study.current.id" :photo-ids="study.current.myAnswer?.photoIds ?? []" :existing-text="draft" :applying="applyingTranscript" @close="transcriptOpen = false" @apply="applyTranscript" />
  </view>
</template>
<style scoped>
.practice-page { display:flex; flex-direction:column; overflow:hidden; background:#f8f7f2; color:#42563e; }
.practice-page button { margin:0; padding:0; background:transparent; border:0; font-weight:400; line-height:1.7; }
.practice-page button::after { border:0; }
.page-header { display:flex; align-items:center; justify-content:space-between; padding:8rpx 30rpx; min-height:84rpx; flex-shrink:0; border-bottom:1rpx solid #e4e9db; background:#fafbf7; font-size:27rpx; }
.page-header button { display:flex; align-items:center; gap:8rpx; min-height:80rpx; font-size:23rpx; color:#7e8e72; }
.header-space { width:80rpx; }
.preview-label { padding:10rpx 22rpx; text-align:center; font-size:19rpx; color:#9e8b70; background:#f4efe5; flex-shrink:0; }
.round-tools { display:flex; align-items:center; justify-content:space-between; padding:0 38rpx; flex-shrink:0; color:#a1ab96; font-size:20rpx; border-bottom:1rpx solid #e4e8dc; }
.round-tools button { display:flex; align-items:center; min-height:88rpx; color:#7b906d; font-size:22rpx; }
.content-scroll { flex:1; height:0; min-height:0; }
.sheet { padding:42rpx 38rpx 54rpx; }
.eyebrow { display:block; color:#a18763; font-size:19rpx; letter-spacing:3rpx; }
.page-title { display:block; margin:20rpx 0; font-family:'Songti SC','STSong',serif; font-size:43rpx; line-height:1.6; }
.intro { display:block; color:#91a083; font-size:25rpx; line-height:1.9; }
.route { display:flex; gap:28rpx; padding:32rpx 0 24rpx; border-bottom:1rpx solid #e2e8d9; font-size:21rpx; color:#a3ad96; }
.route-active { color:#5d7851; }
.task-row { display:flex; gap:24rpx; padding:32rpx 0; border-bottom:1rpx solid #e5e9df; }
.number { color:#ac9573; font-family:Georgia,serif; font-size:25rpx; }
.task-title { display:block; font-size:28rpx; color:#526c48; }
.muted { display:block; margin-top:10rpx; color:#96a08c; font-size:24rpx; line-height:1.8; }
.footnote { display:block; margin-top:34rpx; color:#a1ab94; font-size:22rpx; line-height:1.9; }
.progress { display:flex; justify-content:space-between; gap:20rpx; color:#8b9b7e; font-size:22rpx; }
.progress-line { margin-top:18rpx; height:4rpx; background:#e7ecdf; }
.progress-line view { height:100%; background:#9aaf87; }
.question-nav { display:flex; gap:22rpx; margin:26rpx 0 36rpx; }
.question-nav button { position:relative; display:flex; align-items:center; justify-content:center; width:88rpx; height:88rpx; border-radius:0; color:#9aa88d; font-size:27rpx; }
.question-nav button.active { color:#4f6d43; font-weight:500; box-shadow:inset 0 -2rpx #8ca27a; }
.question-nav button.recorded::before { content:''; position:absolute; bottom:8rpx; width:5rpx; height:5rpx; border-radius:50%; background:#a3b28f; }
.exercise-stem { display:block; margin:20rpx 0; color:#3e5239; font-size:32rpx; line-height:1.95; }
.purpose { display:block; color:#9daa92; font-size:22rpx; line-height:1.8; }
.answer-heading { display:flex; justify-content:space-between; gap:20rpx; margin:38rpx 0 18rpx; font-size:24rpx; color:#718568; }
.saved { color:#a2ad95; font-size:19rpx; }
.answer-heading-tools { display:flex; align-items:center; gap:24rpx; }
.answer-heading-tools button { font-size:21rpx; color:#7e916e; }
.answer-preview { min-height:280rpx; box-sizing:border-box; padding:24rpx; border:1rpx solid #dce4d1; border-radius:20rpx; background:#fffefa; font-size:28rpx; line-height:1.9; color:#40543c; }
.input-note { display:block; margin-top:12rpx; color:#a1ab96; font-size:20rpx; line-height:1.8; }
.draft { width:100%; height:280rpx; box-sizing:border-box; padding:24rpx; border:1rpx solid #dce4d1; border-radius:20rpx; background:#fffefa; font-size:28rpx; line-height:1.9; color:#40543c; }
.answer-tools { display:flex; justify-content:space-between; gap:20rpx; }
.answer-photos { margin-top:12rpx; }
.photo-add,.photo-row button { display:flex; align-items:center; gap:12rpx; min-height:76rpx; font-size:23rpx; color:#859675; }
.photo-count { color:#a4ad99; font-size:20rpx; }
.photo-row { display:flex; align-items:center; justify-content:space-between; border-bottom:1rpx solid #e6eadf; }
.photo-row button:last-child { min-width:72rpx; justify-content:center; }
.pending-note { display:block; color:#a28b6a; font-size:21rpx; line-height:1.8; }
.answer-tools button,.ask-link { display:flex; align-items:center; gap:10rpx; min-height:88rpx; color:#8a9c7b; font-size:23rpx; }
.hint { padding:24rpx; margin:20rpx 0; border-radius:16rpx; background:#eef2e7; color:#6d815f; font-size:25rpx; line-height:1.9; white-space:pre-wrap; }
.hint-label { display:block; margin-bottom:10rpx; color:#8d9e7f; font-size:20rpx; }
.practice-page .unknown { display:flex; align-items:center; gap:16rpx; min-height:88rpx; color:#a1ac93; font-size:23rpx; text-align:left; }
.unknown.marked { color:#7b8b6b; }
.check { display:flex; align-items:center; justify-content:center; width:30rpx; height:30rpx; border:1rpx solid #bdc9af; border-radius:7rpx; font-size:22rpx; }
.action-dock { display:flex; align-items:center; justify-content:space-between; gap:24rpx; padding:18rpx 30rpx max(24rpx,env(safe-area-inset-bottom)); border-top:1rpx solid #e0e7d7; background:#fafbf7; flex-shrink:0; }
.dock-note { color:#9ba68e; font-size:21rpx; }
.action-dock .primary { display:flex; align-items:center; justify-content:flex-end; gap:14rpx; padding:0 8rpx; min-height:88rpx; box-sizing:border-box; border-radius:0; color:#425f3f; background:transparent; font-size:26rpx; font-weight:500; }
.action-dock .secondary { display:flex; align-items:center; color:#829574; min-height:88rpx; font-size:24rpx; }
.review-section { padding:36rpx 0; border-bottom:1rpx solid #e0e6d8; }
.review-stem { display:block; margin:18rpx 0 26rpx; color:#4a5b43; font-size:28rpx; line-height:1.9; }
.my-answer { padding:22rpx; border-radius:16rpx; background:#edeee7; white-space:pre-wrap; color:#8b9682; font-size:25rpx; line-height:1.9; }
.small-label { display:block; margin-bottom:10rpx; font-size:20rpx; color:#99a38d; }
.reference { margin-top:24rpx; }
.answer-text { display:block; margin:10rpx 0 20rpx; color:#566e4c; font-size:28rpx; line-height:1.9; }
.rating-row { display:flex; flex-wrap:wrap; gap:8rpx 26rpx; margin-top:20rpx; }
.rating-row button { min-height:88rpx; font-size:23rpx; color:#a4ae98; }
.rating-row button.selected { color:#546f48; }
.rating-dot { margin-right:10rpx; font-size:22rpx; }
.result { margin-top:36rpx; color:#647e56; font-size:84rpx; font-family:Georgia,serif; }
.result-total { color:#9ba78d; font-size:26rpx; font-family:inherit; }
.self-label { display:block; margin:4rpx 0 32rpx; color:#a18e71; font-size:21rpx; }
.result-row { display:flex; justify-content:space-between; gap:20rpx; padding:24rpx 0; border-bottom:1rpx solid #e1e7d8; color:#728568; font-size:26rpx; }
.result-status { color:#a08f74; font-size:23rpx; }
.result-links { display:flex; flex-wrap:wrap; gap:0 30rpx; margin-top:12rpx; }
.result-links button { display:flex; align-items:center; gap:10rpx; min-height:88rpx; font-size:23rpx; color:#809470; }
.unavailable { display:flex; align-items:center; flex-direction:column; gap:20rpx; padding:110rpx 32rpx; font-size:30rpx; color:#819574; }
.unavailable button { color:#58754c; font-size:25rpx; min-height:88rpx; }
.history-layer { position:fixed; inset:0; z-index:120; }
.scrim { position:absolute; inset:0; background:rgba(38,51,40,.24); }
.history-sheet { position:absolute; bottom:0; left:0; right:0; padding:32rpx 36rpx max(36rpx,env(safe-area-inset-bottom)); border-radius:32rpx 32rpx 0 0; background:#fdfcf8; }
.history-heading { display:flex; align-items:center; justify-content:space-between; font-size:30rpx; color:#4b6344; }
.history-heading button { display:flex; align-items:center; justify-content:center; width:80rpx; height:80rpx; }
.history-list { max-height:50vh; max-height:calc(var(--luma-viewport-height, 100vh) * .5); }
.history-note { display:block; margin:4rpx 0 26rpx; color:#99a38d; font-size:22rpx; line-height:1.8; }
.history-title { display:block; color:#718967; font-size:25rpx; }
.history-date { display:block; margin-top:8rpx; color:#a4ad98; font-size:21rpx; }
.redo-links { border-top:1rpx solid #e1e7d8; margin-top:18rpx; }
.history-list button { display:flex; justify-content:space-between; gap:20rpx; padding:28rpx 0; border-top:1rpx solid #e3e9da; color:#718967; font-size:25rpx; text-align:left; }
.history-list button text:last-child { color:#a4ad98; font-size:22rpx; }
.save-warning { display:flex; align-items:center; gap:20rpx; padding:16rpx 30rpx; background:#f4eee5; color:#a08464; font-size:22rpx; line-height:1.7; }
.save-warning text { flex:1; }
.save-warning button { flex-shrink:0; color:#667e58; font-size:22rpx; }
.help-note { display:block; margin-top:18rpx; color:#a08d70; font-size:21rpx; line-height:1.8; }
.practice-page button[disabled] { opacity:.5; }
</style>
