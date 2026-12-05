# Luma 数据与接口设计

依据：[系统设计](architecture.md)、[交互设计](interaction.md)、[Agent 设计](agent.md)。整理日期：2026-11-28。

**职责：定义实体归属、版本与唯一性、API、事件及鉴权边界。** 路由表以既有接口为基线；明确标为目标补充的内容需后续实施，不能当成当前已提供的接口。当前源契约位于 `packages/shared`，数据模型位于 `apps/server/prisma/schema.prisma`。

## 1 数据结构

本节定义多对象结构。字段以Prisma/shared为实现依据；当前接入状态只看[进度](../delivery/progress.md)，路由或表存在不等于页面及真实依赖已可用。

| 实体 | 关键字段及关系 |
| --- | --- |
| `User` | 账号标识、微信身份关联、昵称、头像 |
| `AuthSession` | 用户、会话凭据摘要、过期时间、撤销时间 |
| `Conversation` | 用户、标题、归档时间、最近学习时间、当前对象、逐项学习意愿 |
| `LearningSubject` | 会话、稳定对象标识和排序；类型、内容及确认状态在对象版本中 |
| `SubjectRevision` | 会话、对象标识、版本号、题目或知识点类型、内容、标签、小问、确认时间、原图引用及只读兼容的旧教学进展JSON |
| `TeachingMemory` | 对象版本、作用范围、来源证据、候选/有效/解决/替代/冲突状态与并发版本；见§5.3 |
| `ContextSummary` | 对象版本、焦点/权限哈希、摘要版本、notes、覆盖末消息ID/时间、累计覆盖数 |
| `ProcessTranscript` | 会话、作答图片、转写步骤、学生修正、逐步确认状态及来源版本 |
| `Message` | 会话、对象标识、角色、结构化内容、来源版本、请求标识、完成状态、时间 |
| `LearningProgress` | 会话、对象标识、教学阶段、并发版本、输入草稿、恢复目的地、当前来源版本、当前讲义及段落、练习轮次与追问题目 |
| `Artifact` | 会话、来源版本、讲义或题组类型、材料版本、结构化内容、发布状态 |
| `Exercise` | 题组、题序、题干、考点、难度、目的、参考答案与解析 |
| `PracticeAttempt` | 题组、用户、所选题目、阶段、当前题号、提交与完成时间 |
| `PracticeAnswer` | 轮次、题目、文字草稿、照片、暂不会、自评、提示及解析查看记录 |
| `CollectionEntry` | 用户、会话、对象标识、笔记、待复习或已复习、是否收藏 |
| `Attachment` | 用户、对象键、用途、格式、大小、原图与预览关系 |
| `AgentRun` | 会话、请求标识、来源版本、目标与任务进度、等待及恢复状态、提示词版本、分项计数、耗时及消耗 |
| `ToolExecution` | 运行、决策与工具调用标识、批次顺序、执行状态、幂等键、参数摘要、结果引用、错误及耗时 |
| `GenerationJob` | 运行、任务类型、来源版本、状态、当前步骤、结果引用、幂等标识 |

### 数据约束

- 学习对象内版本号唯一；题目更新创建新版本，旧练习继续引用旧版本。
- 用户与学习对象的收藏关系唯一；再次保存恢复或更新原记录。
- 轮次与题目的作答记录唯一；草稿更新使用该组合定位。
- 消息请求标识唯一，任务幂等标识唯一，避免重试重复新增。
- 作答快照、图片关联和自评保留在原轮次，重做创建新轮次。
- 练习追问按用户、会话、来源版本、轮次及焦点题投影：题干、本人草稿、暂不会、提示次数、自评、解析查看时间及轮次提交/完成时间。`assessmentSource=student_self_report`明确自评来源，不等于判分或掌握度；缺失记录保留缺失。看过解析不自动授予当前答案权限。作答中经授权加载解析时记录并保留首次暴露时间，本次上下文直接使用已保存记录；其他题作答与答案不加载。
- 题组与单题发布后不修改题目和参考答案；需要修订时生成新材料版本。
- 显示材料入口时区分未生成、生成中、已完成及失败，收藏不触发伪造的完成状态。

### 1.1 运行记录字段约束

以下编排字段已纳入既有模型与迁移设计，后续接入需保持这些约束；代码存在不代表真实教学模型验收通过：

| 实体 | 补充内容 |
| --- | --- |
| `AgentRun` | 会话与请求标识的唯一约束、输入摘要、截止时间、重试来源及用户消息引用；`TaskFrame`、等待任务与工具调用引用、恢复所需协议片段、执行领取/租约字段；权限及焦点快照、提示词版本；决策、工具往返、工具执行及各类模型请求分别计数，记录累计用量 |
| `GenerationJob` | 固定输入 `payload`、任务调用计数与消耗、总截止时间、草稿检查点、重试来源；B04-R 已固定局部讲义来源和权限快照；约束见 §5，worker 不从可变的“当前页面”重建局部修订输入 |
| `ToolExecution` | `decisionId`、原生 `toolCallId`、状态、幂等键及任务引用；支持批次待执行队列与每个调用唯一结果 |
| `Message` | 保留当前结构化内容和完成状态；用户消息与助理消息分别关联运行，重试不重复创建用户消息 |

前台任务创建、消息与终态更新遵守同会话短事务约定。学习对象修改与后台发布共用会话记录锁，保证版本检查和更新不交错。后台任务完成不自动覆盖学生后来选中的练习或讲义焦点。生成任务额外快照发起消息的studentRequest（真实messageId/text），不依赖模型可选记忆复述本轮要求；worker按当前请求和target解释范围，完整题干仅作背景，学生暂不讨论的内容不得因此进入讲义。

## 2 接口与事件

额度错误统一为`MODEL_QUOTA`（HTTP 429、`retryable=false`），覆盖对话、数学复核、材料及摘要调用；智谱1113/1308/1309/1310和明确的通用quota/balance错误按此分类，1302/1305等临时限流/过载保留暂时故障路径。只解析明确的额度代码与日历恢复时间，不透传上游原文、URL或凭据；`publicRunError`与材料投影重新生成安全学生文案。当前流及重新读取会话均按`retryable=false`撤下重试，清除本机兜底重发输入；后台任务不自动重排，待处理工具结果若含额度错误则直接结束等待，不再额外调用模型。旧失败记录本身不作为服务额度永不恢复的判断，不建立会话永久锁。

接口统一位于 `/api` 下；除登录和不含用户数据的健康检查外，业务接口均校验应用登录态。新运行和任务通过请求标识去重，草稿更新需版本校验。练习普通开始采用题组行锁下的ensure语义，复用最近轮次；显式重做使用独立命令及持久化请求标识，不共用普通开始命令。

| 接口 | 用途 |
| --- | --- |
| `POST /auth/wechat/login` | 服务端校验小程序登录 code，签发应用会话凭据 |
| `POST /auth/web/login` | H5 演示体验码登录；服务端校验配置中的个人体验码，复用应用会话凭据；未配置时不开放 |
| `GET /auth/me`、`POST /auth/logout` | 当前账号、退出 |
| `POST /uploads`、`POST /uploads/:id/complete` | 获取受限上传地址，确认文件有效并可引用 |
| `GET /conversations`、`POST /conversations` | 最近或归档列表、创建会话 |
| `PUT /conversations/:id`（兼容 PATCH） | 修改名称、归档、恢复 |
| `GET /conversations/:id` | 当前题目、进度和材料概览 |
| `GET /conversations/:id/messages` | 分页读取消息 |
| `POST /conversations/:id/turns` | 消息或学习操作，返回流式事件 |
| `POST /conversations/:id/subjects` | 创建独立对象；旧 action=update/confirm 仅为历史契约兼容 |
| `PUT /conversations/:id/focus` | 切换 subjectId，可保存 learnAll；只恢复不生成 |
| `POST /conversations/:id/subjects/:subjectId/revisions` | expectedRevision 校验后新增对象版本 |
| `POST /conversations/:id/subjects/:subjectId/confirm` | 确认指定版本；重复确认幂等 |
| `PUT /conversations/:id/subjects/:subjectId/progress` | 保存 destination/draft/artifact/section/attempt/exercise；校验 expectedRevision + expectedVersion |
| `GET /artifacts/:id/attempts` | 本人该题组的历史轮次，含exerciseCount/阶段/时间，按createdAt和id倒序；不创建轮次、不揭示答案 |
| `POST /conversations/:id/process-transcripts/:transcriptId/confirm` | 确认或修正解题过程步骤 |
| `GET /artifacts/:id` | 按权限与当前阶段返回讲义或题组 |
| `GET /artifacts/:id/practice?version=N` | 只读查找该讲义版本的默认整份配套题组，返回none/queued/running/succeeded/failed及对应jobId/artifactId；不生成、不返回答案 |
| `GET /jobs/:id`、`POST /jobs/:id/retry` | 任务状态、重试 |
| `POST /runs/:id/cancel` | 取消本轮及其关联未完成任务 |
| `GET /runs/:id` | 查询运行状态与目标进度，用于断线后恢复 |
| `POST /practice-attempts` | 首次开始或继续最近轮次；重复/并发请求不新建轮次 |
| `GET /practice-attempts/:id` | 读取题目、进度及本人作答 |
| `PUT /practice-attempts/:id` | 保存当前exerciseId；已完成轮次只读 |
| `PUT /practice-attempts/:id/answers/:exerciseId` | 保存草稿、图片、提示记录或自评 |
| `POST /practice-attempts/:id/submit` | 旧版自评接口，仅兼容历史客户端 |
| `POST /practice-attempts/:id/complete` | 学生主动结束本轮，未完成题不视作掌握 |
| `POST /practice-attempts/:id/redo` | `{mode: all / needs_practice, requestId}`；最新完成轮次显式重做，返回新轮次AttemptView |
| `GET /collections`、`GET/PUT /collections/:subjectId` | 对象级查询/保存；支持 view=all/question/knowledge/lesson/practice、keyword、reviewStatus、cursor、limit |
| `GET /conversations/:id/resume` | 只读续学投影：最近对象、目标页面、章节或最新练习轮次及标签；失效位置返回chat与notice，归档/越权拒绝 |
| `DELETE /collections/:subjectId` | 软取消收藏，保留笔记、复习状态、材料和练习 |
| `POST /feedback` | 记录模型内容错误反馈 |

收藏列表在分页前按最新对象版本过滤题干与标签；搜索按字面匹配，`%/_`不作为通配符。讲解/练习视角以该对象存在已发布对应材料为条件，允许读取旧版本。按`collectedAt DESC, id DESC`稳定排序，cursor为收藏记录ID；返回`items/nextCursor/total`，total为该账号全部有效收藏数，不是当前筛选计数。详情以collectionKey读取（历史收藏兼容subjectId，具体题为exercise:ID或check:ID），未收藏返回null，软取消后仍可读；包含最新内容、本人可读原图ID、该对象全部已发布材料的版本/原内容版本/历史标志及本人轮次元数据，不附带题目答案或解析。正式作答/解析权限仍由材料与练习接口控制。笔记最长2000字，复习状态独立于练习自评；重复保存与重新收藏保留原笔记/状态。

续学从会话内最近更新的LearningProgress选择对象，校验内容版本、材料、章节和本人轮次；练习始终恢复对应题组的最新轮，历史只读不成为当前轮。GET不写焦点、时间、不创建轮次或触发模型；真实学习位置保存更新会话lastActiveAt。

对话在微信目标端通过 wx.request 的 enableChunked 与 onChunkReceived 接收 `text/event-stream`，在 uni-app 平台适配层实现增量 UTF-8 解码和事件拼接，处理跨块字符及半条事件。事件类型包含 `run.started`、`run.progress`、`thinking.summary`/`thinking.reset`、`text.delta`/`text.reset`、工具、材料及运行终态事件。`thinking.summary`承载按增量生成的学生可见解题过程说明，与正文分开显示并各自支持重置；不得传输私有内部推理。服务端代理关闭响应缓冲；真机需验证首段、停止及断线恢复。

结构性变更携带 `expectedRevision`，来源已更新时返回冲突并刷新。草稿按题目防抖保存，显示保存中、已保存及失败；请求携带递增版本，服务端拒绝旧草稿覆盖新草稿。同一请求重试复用 `requestId`，学生发起新操作生成新的标识。

断线后通过会话和任务接口重新拉取状态，不重放原请求。材料任务在页面可见时每 2 秒查询一次，完成、失败或离开后停止轮询；返回时立即查询。

共享事件契约包括：`subject.updated` 返回已保存的题目版本及核对状态；`job.created` 返回可查询的任务引用；`run.waiting` 区分等待学生与等待材料，前者结束自动执行，后者仅结束当前流并保留后续决策；运行状态查询返回目标进度与新增消息。运行失败显式重试携带新的 `requestId` 及 `retryOfRunId`。这些事件已在共享契约基线中定义，subject.updated/artifact.updated 已包含稳定 subjectId 和 subjectRevisionId；真实正文流已在 B02 接入，断流恢复仍需按场景补验。显式重试复用原用户消息和经过验证的输入；修改内容应发送新消息，不伪装成重试。重复请求的已完成结果可按存储内容重放，运行中仅返回已有运行引用，不再启动一次模型调用。

错误返回 `code`、用户可读的 `message`、`retryable` 和请求引用。重点区分未登录、无权限、版本已更新、会话忙碌、格式错误、超限、模型不可用及生成中断。

### 2.1 材料任务卡投影

`GET /conversations/:id`返回`materialTasks: MaterialTaskView[]`，包含稳定卡ID、当前jobId、原runId/userMessageId、subjectRevisionId、type、status、artifactId、title、summary、historical及安全错误信息。前端优先绑定该运行的助理回复，否则绑定原学生消息；无匹配消息时不挂到其他轮次。重试链归并到原卡，保留原轮次归属并更新当前任务引用。

未发布时不投影任务payload中的题干/目标或草稿正文；生成卡仅展示动画和生成提示。已发布才从正式成果提取标题/章节摘要，题组不投影题干或答案。历史版本明确标记；成果缺失不能冒充成功。`step`兼容字段不作为学生端卡片内部阶段展示。

`TaskFrame.goals`的lesson仅由学生请求产生：规划字段为`source=student_request`、`requestKind=explicit|accept_offer`、`studentQuote`；同意建议另有`offerMessageId`。服务端核对当前学生逐字来源（引文须出自学生自己输入的话，至少4个字或就是整条消息；核对按钮续学只认学生随题目输入的原话，识别出的题干不算），同意建议必须关联同对象版本/同焦点最近完成回复的`Message.content.lessonOffer={target,question}`。`respond.lessonOffer.question`须原样出现在正文，且`disposition=wait_user`，只保存建议，不创建任务。服务端在目标写入`consent={kind,quote?,offerMessageId?}`；UI显式生成操作记录`kind=action`。缺失来源、旧自主目标、核对按钮不视为授权。没有授权不向模型开放createLesson，执行器也拒绝绕过。重试保留已核验授权，不重复索要同意；旧建议失效后不能用历史“好”复活。上下文提供同版本当前权限下最多8份已发布讲义标题/章节，复用仍验证归属、版本、解析权限及焦点；局部改写不复用旧版冒充新成果。

### 2.2 教学回复展示契约

新模型 `respond` 返回 `content: [{type: "paragraph" | "heading" | "formula", text: string}]`，由共享 `TeachingReply` 校验。独立公式块使用不带定界符的LaTeX，正文可含行内公式；模型不能指定展示HTML。消息保存 `content.reply`，原 `blocks[type=text]` 为服务端生成的兼容文本投影，供上下文和检索使用，不要求迁移历史消息。

`POST /content/render` 接收 `{text, content?}`；有合法content时优先按块渲染，返回 `{blocks, failed}` 受控节点/公式图片。旧消息继续解析Markdown，包括加粗内嵌公式。流式未闭合公式不显示源码；排版失败显示明确占位并可单独重试排版，不重发教学请求。

## 3 登录与数据边界

小程序通过 uni.login 获取微信 code，提交服务端调用微信登录校验接口；服务端按本 AppID 下的 openid 关联用户，签发高随机度、带有效期且可撤销的应用会话凭据。数据库保存凭据摘要，客户端使用受控本地存储并在 HTTPS 请求头中携带凭据，不放入 URL；过期后重新进行微信登录。微信 AppSecret 和 session_key 不下发。前端仅展示应用获取的资料，不假定微信自动返回昵称头像。

应用只提供个人学习功能。微信平台的体验版进入资格与应用登录态分别校验；服务端始终按本人归属校验学习数据，撤销应用访问时同步撤销会话。

- 请求中传入的所有会话、材料、图片和练习标识均验证本人归属及对应关系。
- 上传检查格式、真实文件类型、8 MB 限制及可解码性，文件引用使用私有对象访问方式。
- 模型密钥与存储凭据仅在服务端环境变量中配置；小程序不提供配置入口。
- Markdown 禁用原始 HTML，链接和图片来源受控，避免直接执行模型内容。
- 所有受保护操作校验有效的应用凭据和数据归属，不以客户端传入的用户标识、AppID 或请求来源作为鉴权依据。
- 退出使登录态失效，清除页面内存与该账号本地草稿缓存；已同步服务端的数据保留。
- 服务端存储只返回必要字段；运行日志记录引用、错误和消耗，避免复制原图、密钥和完整学生内容。

## 4 多对象兼容与迁移约束

- 会话详情返回 `subjects[]`、当前 `subject`（版本）、`progress`、当前对象材料和 `activeRun`。`SubjectView.id` 是版本 ID，`subjectId` 是稳定对象 ID；禁止混用。
- 消息按 `subjectId` 筛选，省略时取当前焦点；发送带 `subjectId` 与 `expectedRevision`。与当前焦点不符的迟到输入被拒绝。
- 修改题干只增加当前对象版本并清除该对象的材料定位；旧材料和轮次继续保留。后台发布及运行保护按来源对象内的最新版本检查，不按整段会话最大版本检查。
- 学习进度并发版本独立于题干版本。材料/章节/轮次/题号必须属于该版本；损坏或过期定位在读取时回退对话入口，不以 GET 改写历史。
- `PracticeAttempt`共享DTO包含conversationId及`exercises[].myAnswer`，无顶层answers；历史查询接口已提供。普通开始锁定题组并复用最近轮次，不通过重复POST实现重做；显式重做持久化redoRequestId、redoOfAttemptId、redoMode，用户与请求标识联合唯一；题组行锁串行创建，仅允许从本人最新已完成轮次发起。相同请求同来源/模式返回原结果，异内容冲突；不同请求不能从同一个旧轮次重复创建。mode=all选择原题组全题，mode=needs_practice在新流程选择未作答或尚未correct的题，旧流程选择自评partial/stuck题，空范围拒绝。新轮次doing、答案隐藏且作答/照片/自评为空，旧轮次完整保留。同版本同内容的草稿重试幂等，不同内容的旧版本拒绝。submit/complete重复调用返回现有结果，不重设完成时间；新流程提交固定草稿版本但允许后续修改，修改即清除旧反馈；完成后整轮只读，旧自评流程提交后仍冻结原稿。
- 配套练习的生成与作答轮次分开去重。讲义入口提交`generate_practice + practiceMode=ensure`及准确artifactId/artifactVersion，不接受章节/练习焦点。服务端在会话锁下按`practiceSource={artifactId,artifactVersion,subjectRevisionId,scope:whole_lesson,count:2,difficulty:basic}`查找或创建；复用成功/生成中任务，失败不自动付费重试，停止或失效任务不复用。普通自由输入未带ensure时可请求新一组，不覆盖原题。任务保存来源讲义内容快照供生成/复核，发布再核对来源版本。旧任务只通过已有evidence.focus中的准确整份讲义引用和相同训练参数关联，无法确认来源时不猜测。
- 取消收藏记录 `removedAt`，重新收藏复用原行。列表只展示未取消项，详情可读回保留的笔记。
- 归档/恢复/重命名不更新学习时间；真实新消息在创建运行事务内取消归档，前端不预先发恢复请求。
- 迁移`20261105090000_learning_subjects`为每个旧会话建立首对象，保留旧字段和既有材料/练习；其他环境执行增量migrate deploy，不使用reset。执行证据只在verification维护。
- 小程序正式路径只调用真实服务，不因接口未接入回退示例数据；各页面完成状态见progress。

## 5 对象级教学上下文（B04-R）

### 5.1 数据与来源

`SubjectRevision.teachingState`是只读兼容JSON，对应迁移`20261106090000_teaching_state`。旧结构为version/notes，notes包含difficulty、method、openQuestion、来源消息/材料/焦点及containsSolution；旧12条限制只用于解释历史数据，**不再作为新记忆的写入或保留策略**。旧JSON不再随回复更新，不按旧resolved字段清空。新记录统一走§5.3的TeachingMemory及`planTurn.memories`/`respond.teaching.operations`。

页面位置`LearningProgress`、语义记忆`TeachingMemory`和过程摘要`ContextSummary`各自负责不同数据，不能相互覆盖。

滚动摘要独立存 `ContextSummary`：`subjectRevisionId + scopeKey` 唯一，scopeKey包含材料版本/段落、练习轮次/题目及本轮解析权限；body.notes 保存 kind/text/refs/可选quote。条件、计算和要求必须逐字引用，原消息ID必须属于输入或已有摘要。`throughMessageId / throughCreatedAt / coveredMessages` 固定已覆盖边界，`version` 用于并发保存；更新与取消共用会话锁及活动运行校验。ContextSummary保留最新检查点；每个新摘要版本及覆盖清单另写内部ToolExecution审计，同事务提交，不删除原文。迁移 `20261106110000_context_summary` 已应用本地库；本批复用现有JSON和执行记录，无新增迁移。

新的运行不预先按token裁掉历史；驱动器按覆盖游标加载后续原文，必要时将旧摘要与新增旧轮次交教学模型合并，保存成功再继续。失败保留原文与已提交检查点；摘要不通过校验不得推进覆盖游标。旧权限、其他焦点和旧题干版本的摘要均不装配。

`teachingMode` 由 policy 按当前对象和确认过程产生，不存成学生长期属性。实际作答通过事件与学生显式请求手记分为两个幂等阶段，不以自述理解替代验证。状态内部更新使用会话锁/活动运行检查，不新增客户端任意写入接口。

### 5.2 按需读取与修订

- `readLearningContext` 已支持当前对象版本内的材料引用和消息 cursor/有限条数或messageIds精确读取，过滤归属、版本、完成状态、焦点及解析权限；不支持直接回读旧题干版本。旧版本跨版本工具读取仍后置，不冒充当前事实。
- 章节追问输入固定 `subjectId / subjectRevisionId / artifactId / artifactVersion / sectionId`；练习追问另带 attemptId/exerciseId。服务端验证归属和对应关系，再按权限投影。
- 页面返回位置仍写 `LearningProgress`，与教学理解记录分别维护；结束追问清除本轮局部焦点，不删除教学记录。
- 局部重讲任务固定上述来源及原材料快照、原段落、学生要求和创建时权限。worker 不重新读取当前焦点作为输入；发布前复验来源版本及权限。只有指定段落变更，其余段落沿用原内容和稳定标识；产生新材料版本，不覆盖旧成果。
- 切题加载该对象自己的状态；题干修订使旧语义记录不参与当前装配，旧数据仍保存在数据库，当前工具不跨题干版本回读。切换练习轮次不继承旧解析授权。完成/取消/修订的迟到更新按并发版本拒绝。

### 5.3 教学记忆与回读契约

§5.1旧JSON保留兼容历史，新依据从TeachingMemory读取。迁移`20261106160000_teaching_memory`保留旧JSON和消息，旧条目为candidate，不补造原话或核验结论；不提供客户端任意写记忆接口。下文定义覆盖清单和结果回读协议；实现与验收状态只在progress维护。

| TeachingMemory字段 | 约束 |
| --- | --- |
| id / subjectRevisionId / scope | 对象版本内的稳定条目标识；scope区分对象通用、材料段落、练习轮次/题目；归属从会话关联验证，模型不可自选账号 |
| kind / text | constraint、request、difficulty、method、attempt、open_question；字段是通用学习语义，不固定数学考点 |
| sourceKind / evidence | student_statement、model_inference、reviewed_material或verified_tool；原消息/材料/执行结果ID、版本及必要逐字片段。来源存在不等于结论正确 |
| status / supersedesId | candidate、active、resolved、superseded、conflicted；替代对象必须同作用范围且带更正来源；模糊冲突不自动覆盖 |
| containsSolution / verificationRef | 带答案证据的记录须经过现有权限投影；验证类别由受控程序依据真实来源赋予，模型不得自报已核验 |
| version / createdAt / updatedAt | 受保护事务并发更新；取消、过期运行及旧对象版本不得提交；历史不因上下文预算删除 |

- respond的内部teaching更新扩展为带证据的add/resolve/supersede候选；范围、引用和状态转移由服务端验证。学生表达及模型推测分别保存，不用语义text去重替代稳定ID。题干更正仍通过SubjectRevision确认流程，不借记忆写接口更改已确认题目。
- 现有12条notes迁移为有来源的候选或材料引用，不补造逐字原话，不标记已核验。迁移保留原JSON和消息，不reset数据库；讲义章节目录由Artifact提供，不再占学生卡点保留名额。
- 摘要仍用ContextSummary检查点；每批学生消息的coverage包含messageId、disposition（retained/duplicate/resolved/process）、refs、reason。按消息ID恰好覆盖本批学生消息；保留项有摘要来源、重复项有保留来源、解决项有后续证据。条件/计算/要求的有效逐字引用继续保留；未解决问题是否被错误归类仍需语义评测。内部ToolExecution的tool为contextSummaryCheckpoint，resultRef保存scopeKey、完整检查点、coverage及retired来源，toolCallId=`context:<scopeKey>:<version>`；同检查点CAS事务提交，不向模型注册该审计工具、不计作业务工具调用、不把累计全量清单注入后续请求。
- readLearningContext扩展query检索模式，与现有messageIds精确读取/游标分页互斥。query限制长度，禁止任意正则/SQL；参数化查询先过滤当前账号、对象版本及可见焦点/答案，再作受控字面匹配。返回短命中片段、原消息ID、排序/分页引用；独立读取命中轮次及相邻上下文，每次有总token预算。
- 明确历史指代/来源冲突在TaskFrame增加回读要求，保存触发消息、候选引用和pending/read/clarified状态；程序检查已读有效来源或已澄清，再允许相关目标完成。自由语义仍由教学模型理解，字段不伪装成数学正确性证明。
- 历史工具正文已与Message历史分离，原run.protocol/ToolExecution保留完整调用/结果，当前轮不改写toolCallId或裁剪工具配对。学习数据携带最近30个候选中最多5个可读纯读引用；`readLearningContext(ref=tool_result, executionId, offset?)`只恢复原resultRef，不执行原操作。仅subject/artifacts/messages的成功纯读可进入目录，排除attempt副作用、失败、写工具和嵌套结果回读。按账号/对象版本/焦点/原解析权限/本轮时间上界过滤，并复验材料版本、发布状态和消息可见性；旧引用失效返回STALE_REFERENCE。返回encoding=json-chunk、text、offset、complete、nextOffset，每块预算6000 tokens，须续读至complete才是完整快照。
- 主Agent与后台统一使用版本化EvidencePack：对象/来源版本、目标、创建时权限、相关条目ID及版本、必要原文/材料快照。任务创建时固定并验证，重试沿用，不临时采集其他焦点的新状态；按任务只投影需要的字段。

具体消息读模式：query/messageIds/aroundMessageId互斥，query可配beforeMessageId分页；offset用于单条messageIds续读。tool_result以executionId独立读取，不与消息搜索/游标混用，其offset是JSON快照字符偏移。每次原文正文预算6000 tokens，返回truncated/nextRead/pendingMessageIds；搜索最多扫描1000条已授权消息、返回最多10条短索引并给nextCursor。NFKC及数学符号规范化后作字面匹配，不支持任意SQL/正则。SQL先过滤账号/对象版本/焦点（含材料版本）/解析权限。

摘要保护边界由倒序历史分页计算，最近3个完整用户轮次及未回复尾部不进入覆盖游标。旧检查点已侵入保护区时按原文重建，沿用原DB版本CAS，不删除历史审计；已存摘要体无法解析时同样按原文重建。resolved/superseded条目按原消息+逐字片段过滤相应摘要引用，同消息其他要求保留；该过滤每次装配都执行。无法用来源证明失效的语义冲突仍回读/澄清，不凭摘要自动改题。

状态变更需targetId/expectedVersion/kind/scope及当前学生原话匹配；错误尝试和模型推断为candidate，学生要求为active，条件更正为conflicted并回题干核对。superseded/resolved保留原记录、替代关系及解决证据。证据包装入上下文超过预算时按状态与先后淘汰并注明数量（见 agent §4.6），库内记录不删；相同来源和文本写入使用稳定ID去重。拒绝原因记入TaskFrame.memoryWrite.rejected。

主Agent与材料使用同一EvidencePack装配函数，schemaVersion=1，含对象版本/焦点/解析权限及相关条目ID、版本、来源。planTurn.memories在已有规划调用内提取并在工具前保存，材料payload固定该快照；讲义及练习生成/复核都收到依据。Artifact承担材料目录，不将章节标题作为学生记忆。

引用不符或能力未接入返回明确错误，不能默默退回旧12条截断或无证据摘要；实际检查见verification。

## 6 上传识别

开发环境使用服务端`.luma/uploads`私有目录，原图与方向校正后的视觉PNG分开保存，不挂静态目录；仅服务端凭附件ID与本人归属读取。生产环境拒绝启用该适配器，COS另行实现/配置。`POST /uploads`签发pending票据；`POST /uploads/:id/file`接收鉴权multipart；`POST /uploads/:id/complete`验证并幂等置ready；`GET /attachments/:id`鉴权返回原图且private/no-store。请求体按实际流限制大小，校验真实格式/解码/像素、拒绝动画。

接口层统一保护由`withRoute`提供：按`content-length`限制请求体（默认1MB，上传文件接口放宽到单张上限加表单余量，超出返回413），请求体不是合法JSON时返回400；错误日志带requestId与路由，不记请求体和凭据。会触发模型调用的入口按账号做进程内限流——发消息30次/分，材料重试与识别重试各10次/分，上传凭证与上传文件各30次/分，公式排版60次/分，建会话30次/分；登录按客户端IP 10次/分。超出返回`RATE_LIMITED`（429、可重试）；单实例计数，重启清零，多实例各算各的。任务重试链沿`retryOfJobId`最多5层，到顶后只能重新生成。微信登录请求8秒超时，上游不可用返回502且不使用`UNAUTHENTICATED`，微信错误详情只写服务端日志；登录成功时清理该账号已撤销、已过期的会话凭据。

`POST /conversations/:id/recognitions`创建识别GenerationJob，GET读取状态，`PUT /conversations/:id/recognitions/:jobId`显式取消/重试。相同附件/输入/版本去重，worker使用同一教学模型视觉与预算机制；不自动付费重试。独立题分别建立待确认对象，小问留在同一对象；解题过程保存待确认转写，只有确认步骤进入教学上下文。来源修订或取消后拒绝迟到发布。正式练习作答转写复用此任务，额外携带attemptId/exerciseId/subjectRevisionId，类型为answer；只生成待核对steps/uncertainties，不创建学习对象或全局ProcessTranscript，不直接覆盖PracticeAnswer。

上传请求声明 purpose（题目、课堂材料、解题过程、练习作答）及对应会话/对象/轮次引用；全部验证本人归属。签发受限私有对象键，附件先为 pending；complete 按附件 ID 幂等验证真实格式、可解码性及不超过 8 MB 后变为 ready，失败不可引用。临时本机路径不作为正式来源。

练习照片purpose为`answer_photo`，scope必须含conversationId、subjectRevisionId、attemptId和exerciseId。上传与保存答案都核验所属账号/轮次/题目/doing阶段，每题最多3个不同ready附件。提取任务还要求照片已存入本题PracticeAnswer；提交、移除照片或来源修订后拒绝迟到发布。学生核对后通过现有answers草稿接口写入textDraft，保留photoIds及版本冲突保护；关闭/重开仅查询已有任务，不自动重新付费识别。

携题追问只加载当前焦点题的作答文字与最多3张本人照片，通过私有受控读取交给主Agent视觉；不把其他题照片/隐藏参考答案放入上下文，不另开识别模型调用。标明照片是本人原作答、识别歧义须澄清，无法读取列明缺失，不能假装已看过。图片预算每张保守预留4096 token，非实际计费承诺；不将图片二进制作为文本JSON估算。未应用的转写草稿不作为学生确认事实。

识别工具只收 ready 的 attachmentId，不接受任意网络地址；服务端受控读取图片交给教学模型。保存附件引用及结构化识别结果：独立题列表、共享题干小问、公式/图形条件、不确定片段。独立题各建学习对象，核对后才能据其解题；解题过程单独确认步骤，不默认为学生已认可。识别任务GET额外返回`transcriptConfirmed`与已确认时的`confirmedSteps`，回看采用正式步骤，不用识别初稿覆盖学生修改；确认接口校验活动对象，切题后拒绝确认旧题步骤。以请求及附件/来源版本去重，修订后拒绝旧识别结果覆盖当前内容。作答照片仅对所属轮次和题目可见。

## 7 知识点手记（B04-S）

- `summary_card`是独立成果/任务。知识点实际作答的pass评价通过已有条件/来源/帮助程度校验后，只在助理消息中持久化`learningCompletion`并发完成事件，不创建任务。学生点击“生成知识手记”后调用`POST /conversations/:id/summary-cards {completionId}`；服务端核验账号、完成消息、Evaluation/Check/Node/Route、当前确认题目版本及焦点后，在会话锁内快照来源和作答证据并创建任务。未点击无任务、无构图调用。旧的自动任务继续读取/重试。
- 邀请中由服务端固定sourceMessageIds、evaluationIds与coverageHash；来源限当前对象版本及该知识点的已绑定作答/助手消息；额外同知识点追问由summaryOffer.sourceMessageIds引用实际已读消息，不默认全收单节点会话。安全消息上限24条（学生/助手区分），评价历史上限100条。保存已验证知识点目标、各次check/evaluation ID、本人答案原文及条件结果，不只用最后一题。后续点击只读该邀请快照，不混入之后的对话。模型不得提供任意地址、来源或凭据；总结只覆盖该知识点，不把下一节点待答题写成已学结论。
- 幂等键`summary:completion:<userId>:<revisionId>:<nodeId>`，作为首次邀请兼容键；后续邀请为该知识点生成:recap:<coverageHash>快照键，同一邀请重复点击返回原任务，新增学习快照允许新任务，任何邀请本身不自动创建任务。来源hash用于追溯，重试链沿用`retry:<jobId>`，原卡归属不变。
- `learning.completed`事件包含id、runId、subjectRevisionId、routeId/nodeId、objective、routeCompleted；首次邀请使用稳定键，后续recap=true并带覆盖快照引用，不包含新任务jobId。事件与回复保存后才发出；刷新只读持久化完成反馈，不重新庆祝。显式点击后图卡队列独立于主对话，客户端按材料状态只读轮询；不阻止继续输入。
- 最小任务仅一次教学模型构图调用（复用对话适配层的submitKnowledgeNote原生工具）→本地结构/边界/排版检查及绘图→私有PNG发布。不调用独立图片模型或额外数学复核；生成来源单独提供knowledgeScope（节点objective和原始passCriteria），题干与作答仅作证据而非内容模板。新版模型只交付内容和语义分格，不接受坐标或文字框尺寸；本地自然排版按内容撑开高度，避免尺寸不足造成生成失败。结构或实际资源渲染失败时最多进行一次内容结构修复，不以增加模型调用解决文字框高度。仍失败则原卡显式重试，不重跑新自动任务的学习评价。检查点包含engine=knowledge-note-flow-v3、version=2的内容结构、imageKey；无效构图另存candidate及有界diagnostics，仅供服务端诊断，不能当合法note发布；排版失败清除无效构图以供下次显式重试重新生成，存储失败可复用合法构图。发布标记validation=local、reviewed=false，不冒充模型复核通过；旧reviewed=true成果仍可读取。读取成果不返回内部构图和存储键。
- 成果读取及`GET /artifacts/:id/images/0`校验本人/已发布及有效图片状态（本地校验的新引擎或已复核旧成果），图片private/no-store。独立页支持放大、保存稳定学习对象及返回来源；收藏不是额外生图。图像暂存沿用开发私有目录，部署存储另见B07。
- 首次全部通过后完成反馈保持历史稳定。再次有效通过或主回复summaryOffer提出同知识点阶段收束邀请时，产生本轮learningCompletion并带recap=true，当前掌握状态未全部checked或原话/节点来源不符则不开放邀请。recap只表示再次整理，不写新通过记录或重复庆祝；模型同时在content总结当前掌握情况。旧邀请的按钮在有更新时退为历史；新任务runId关联最新邀请，快照级去重。当前未重新通过则拒绝新生成，已有任务仍可查看/原卡恢复。旧独立图片适配器只保留兼容，当前手记不走专用图片模型。

## 8 伴学学习路线与短验证（T02）

FR-13的最小存储为LearningRoute、LearningRouteNode、LearningCheck、LearningCheckEvaluation和LearningRouteEvent，独立于TeachingMemory/TaskFrame与页面LearningProgress。通过SubjectRevision关联会话及账号，不重复存储可矛盾的归属字段。respond.learning候选与完整教学回复在withActiveRun会话锁事务内一并校验提交；无效更新回滚并内部记录待保存，正文保留，不增加独立评价模型调用。

同次respond.plan或必要的planTurn包含`learningIntent: start | continue | none`，随TaskFrame、决策结果及恢复保存；旧运行缺失不补造。start在范围允许时要求respond.learning.create，遗漏走有限修正；continue/none不强迫每轮写进度。意图不是已保存路线。`solutionRequest={quote}`逐字引用学生原话，核验后才记录解析权限；不读取旧布尔授权。规划前允许只读readLearningContext，不先加一次无价值的规划调用，其他写工具仍须决策及授权。

### 8.1 学习路线

`LearningRoute` 代表一个学习对象版本下围绕一个学生目标的短路线。`LearningRouteNode` 代表可观察的学习节点。路线只保存当前学习目标和推进证据，不保存长期人格画像、跨学科知识图谱或模型内部推理。

| 实体/字段 | 约束 |
| --- | --- |
| `LearningRoute.id / subjectRevisionId` | 稳定主键；会话/账号由对象版本关联验证，题干修订后只取新版本路线，旧证据保留 |
| `LearningRoute.goal` | 学生可理解的一句话目标；来源为学生请求或已确认范围，不由模型凭空扩展课程 |
| `LearningRoute.status` | `active` / `paused` / `ended`；结束不表示所有节点通过 |
| `LearningRoute.currentNodeId` | 显式记录当前节点；必须属于本路线，全部通过/跳过时可为空。回访固定焦点，不按第一个待巩固节点推测位置 |
| `LearningRoute.version / createdAt / updatedAt` | 条件更新与幂等；迟到任务不得覆盖新版本 |
| `LearningRouteNode.id / routeId / position` | 同一路线内稳定顺序；依赖只用于推荐，不能作为权限绕过 |
| `key / objective / prerequisites` | 路线内稳定key、可观察目标和前置key；依赖必须是同路线更早节点，不能形成循环 |
| `status` | `pending` / `learning` / `checked` / `needs_review` / `skipped` |
| `passCriteria` | 节点级通用能力及独立作答要求；具体题目条件存到该题criteria，不得只存一个模型生成的百分比 |
| `checks / evaluations` | 节点关联短验证及追加评价，保存学生原话和帮助；材料/正式作答直接引用后续再接 |
| `version / updatedAt` | 状态转移带期望版本；历史状态保留，不能无条件覆盖 |

路线建议通常 3～5 个节点，但数量不是接口硬限制；简单目标可少于 3 个。学生跳过、暂停或调整目标时保存原因和来源，不删除旧路线证据。跨对象、旧题干版本和新练习不继承 `checked` 状态。

路线固定contentProfileId/contentProfileVersion，通过sourceMessageId/sourceQuote/sourceRunId保留目标依据；profile表示内容规则、工具与评价依据，不是学科菜单。首期只注册math@1；其他内容为unconfigured@1。换例、变式可继续当前节点；目标变化用replaces引用旧路线及版本，旧证据不转为新目标已通过。材料/例题仍由当前对象与教学记忆提供，不冒充短验证直接作答来源。

### 8.2 教学验证

`LearningCheck` 是对话内针对一个节点的短验证，不等同 FR-06～08 的正式练习、自评或考试成绩。它可引用一段变式题、一个关键判断或一个解释任务；通过条件和依据必须在创建时保存。

| 字段 | 约束 |
| --- | --- |
| `id / nodeId / sourceRunId / issuedMessageId` | 通过节点关联路线与对象版本；验证随完整助手回复保存，后续学生回答才可评价 |
| `taskKind / rubricVersion` | 描述验证方式及评价规则版本，可为判断、解释、比较、应用或作品任务；不把所有学习限定为唯一数值答案，首期仅实现所需数学任务 |
| `prompt / criteria` | 任务须原样展示在回复中；initialCheck/check.issue/check.replace/followupCheck均提交本题专属criteria，条件对应prompt的具体范围；保留节点条件ID与独立要求，不存/注入参考答案。后续评价读取该快照 |
| `LearningCheckEvaluation.attemptMessageId / answerSnapshot` | 当前本人学生原文，可逐条件通过sourceMessageId引用同题已绑定的此前作答；引用必须晚于该题发布、早于本轮，且归属同对象版本。缺少消息ID时，仅对同题范围内唯一逐字匹配的历史消息补来源；显式外来ID绝不改写。当前仍须有新证据，同回答对同check不重复累计；照片/正式作答直接引用后续再接 |
| `evaluation` | `pass` / `needs_review` / `insufficient_evidence` / `uncertain`；由受控评价结果提出，程序校验完整性 |
| `supportLevel` | `independent` / `hinted` / `explained` / `solution_seen` / `skipped` |
| `rubricVersion / criteriaResults` | profile与条件快照；逐项覆盖criterionId/met/evidenceType/学生逐字quote/简短反馈，自述、复述和不明确证据不得pass；引用不等于数学证明 |
| `status / createdAt` | 验证active/paused/superseded；学生中途换题时原题paused，保留原题、帮助及追加评价；已pass评价只读 |

只有 `pass` 且满足该题预存 `criteria`（覆盖节点通用能力）的验证，才可提出节点转为 `checked`；学生自述、助手讲解、一次自评或看过解析后的复述不能单独触发。`uncertain` 与 `insufficient_evidence` 不应伪装成失败分数；允许学生继续、重试或跳过。误解记录仍写入 `TeachingMemory`，通过关联 `evidenceRefs` 与节点，不另建一套无来源画像。

`needs_review`须至少有一个`met=false`的条件，引用实际学生回答的非空逐字证据，且evidenceType不能为self_report/repetition/unclear；全部条件满足、仅自述、空引用或不明确时拒绝写入该结论，沿用有限协议修正。依据不足/不确定不把节点改成新失败，也不推进checked，原有待巩固状态保留。提示后答对可保存内容条件已满足但独立依据不足的评价，并用followupCheck换新任务；若模型提议pass但实际帮助不足以支持独立通过，服务端保留正确性证据并写insufficient_evidence，不以记录故障中断。伪造/缺失证据仍拒绝，不借降低结论绕过来源校验；帮助级别和旧评价不清零，不能将其降回independent以凑通过。字段校验仍不能自动判断数学错误的真实性。

`learning.update.check.evaluate`可携带`followupCheck: { nodeId, prompt, taskKind, criteria }`，在同一活动运行事务内保存旧任务评价、节点推进及下一任务。followupCheck不能脱离evaluate使用，也不能与暂停/结束并存；目标须是评价及显式节点操作后实际继续的节点。未通过时可在当前节点设置新任务，通过后可进入下一未完成节点；新题保存自身评分条件，并原样出现在当前完整回复中。后续任务非法则连同评价和正文一起回滚，仍使用共享有限修正；同运行重试不重复写评价或出题。新任务不能被本轮旧题答案评价。

短验证应覆盖当前节点预存条件，并在prompt中给足必要规则、范围和作答要求；页面回访后不机械继承历史回复的下一题。学生主动中途换题使用check.replace，包含当前请求原话studentQuote；旧题由服务端从学生消息的learningCheckId绑定定位，previousCheckId仅兼容旧协议，若提供必须匹配，不做ID纠错或模糊匹配；旧题暂放与新题创建在同一事务中，不为换题伪造评价。新题保存失败保留原题。check.resume或页面resume_check恢复同路线的paused题，当前未通过题转为paused，已通过题历史保留。学生消息在会话锁内绑定learningCheckId，评价必须匹配；帮助记录也按题隔离。同节点仍有暂放题时不宣布全部通过，学生可自行返回、跳过或结束。条件覆盖的数学语义仍由模型判断及真实教学抽验确认，不能以字段校验冒充语义证明。

`learningFocusNodeId`为可选的本条回复讨论节点，不是更新后的下一待学节点。省略时程序依据本轮check.evaluate、显式node操作或更新前currentNodeId确定；评价通过后的下一焦点由程序计算。引用须属于本路线及本轮任务/显式操作，不要求与更新后currentNodeId相等。身份、版本、作答来源和评价证据仍与回复在同一事务提交，避免正文成功而成绩未保存。学习事务失败诊断保留在run counters.learningFailure；独立可选字段的错误写recordWarnings，不与学习保存结果混淆。学生端不显示登记修复任务。

同次回复understanding先声明clear或needs_clarification。后者仅输出具体问题并保存clarification（answer_ambiguous/reasoning_missing），不创建Evaluation、不改变节点及帮助级别。后续结合原作答与补充继续判断。完整自然语言终答缺少工具元数据时仅保留对话，不据此授权工具或判分。

### 8.3 事件与页面同步

SSE统一发布route.updated完整可读快照，不另维护node.updated/check.recorded两套增量投影。事务提交后才发送节点状态与最新短验证提示/结论，不下发条件详情、参考答案或内部评价反馈。正文仍流式，结构化状态等待完整校验；前端按对象版本、routeId/version和路线创建顺序过滤迟到状态，重进从会话详情learningRoute恢复。

PUT /api/conversations/:id/subjects/:subjectId/learning-route接收requestId、routeId、expectedVersion、action=pause/resume/skip/revisit及可选nodeId。本人当前对象、空闲运行和版本CAS在会话锁内核验；相同requestId同内容幂等、异内容冲突。跳过不写checked，当前节点跳过后指向下一未完成项。revisit只针对已跳过/已通过节点：跳过转learning、已通过转needs_review，固定currentNodeId并将旧验证标为superseded。恢复不改变原焦点；没有当前节点时仍可暂停/恢复。操作不调用模型，“接着学”只预填输入。

帮助按none/hint/explanation/solution单调升级；缺省保守记explanation，同对象验证未完成时进入阅读页也记讲解暴露。评价前还回读验证发布与学生回答之间的助手消息：中断或旧消息缺失帮助元数据时保守记讲解，避免停止后丢失已展示帮助。只允许当前节点最新验证参与推进，旧验证被替代后不可借其通过当前节点。评价保存回答发生前的帮助，当前回复的进一步帮助只影响后续回答。条件覆盖、引用及帮助校验不能证明模型语义评价正确，也不能证明学生未使用应用外帮助。

回访也可由respond.learning.node.action=revisit提出，须studentQuote引用本轮真实请求并通过路线版本检查；允许同一回复revisit+issue；当前路线全部checked且currentNodeId为空时，针对该路线已通过节点的issue在同一事务内自动回访，不要求冗余node操作；未完成焦点绝不隐式切换。不能用旧验证或回访前回答重新通过。新验证复制原节点条件，必须原样出现在回复中，精确同文旧题由程序拒绝；语义变式是否确为未示范任务仍须教学验收。currentNodeId决定当前评价与帮助归属，其他未完成节点保留；完成当前验证后再指向下一未完成项。迁移`20261111020000_learning_revisit`只增加焦点与验证生命周期并回填旧焦点，不删除旧证据。

推进或跳过后，焦点与节点状态须一起更新：被选中的pending节点转learning，needs_review保留，已通过/跳过证据不被覆盖。旧版本若留下“当前焦点为pending”，下次有效模型更新在同一事务中纠正，不能在页面显示正在学却拒绝其验证。

## 9 教学回复与轻量续学契约

`respond`优先输出disposition/content，决策随plan同次返回。短验证prompt由程序附到正文，避免两字段重复措辞；只有同一题目确实展示才允许保存。无效候选及精确字段问题只进入内部一次修正协议，不执行其工具或泄漏内部数据。增量解析只读顶层content白名单，不依赖对象字段顺序，不暴露plan/refs。`diagramRefs`最多2项，含artifactId/artifactVersion/sectionId；服务端核验本人会话、当前对象版本、发布状态及答案权限后，把可展示图保存为消息inlineDiagrams。新讲义卡只提供阅读入口，不附首图预览。

TaskFrame.backgroundMaterials及goal.background标识独立交付，payload.delivery=background允许前台正常结束后继续受预算保护的生成。queued不表示成功，任务发布只读轮询，不再为通知学生调用教学模型。材料重试保留原run及来源，不锁输入或取消正在进行的教学。

RunCounters.timing区分firstTeachingEmittedAt/firstTeachingMs与replyCompletedAt；客户端另存当前轮firstVisibleMs（发送至nextTick渲染）。两者不是上游推理耗时。

首次自动召回从本人最近20条路线按当前目标的保守词项重合排序至多5条；明确主题的接续仍按相关性筛选，仅无主题的“继续上次没学完的内容”保留最近候选供澄清。候选标注candidate_only，词项检索可能漏同义表达，不能冒充语义证明；显式`readLearningContext(ref=prior_learning,query)`仍可按目标搜索。新会话明确接续通用方法且实际加载到相关路线时，readback可记录read及sourceRouteIds，不要求再搜索当前空会话；原话、具体条件、更正、第二种方法等仍须精确回读/澄清。只读取method/difficulty/open_question，不将旧题request升级为新题偏好。`readLearningContext(ref=prior_learning)`只查询本人其他版本的近期路线与无答案的通用讲法/卡点，historicalStatus明确是历史证据，不传旧题条件或答案权限。证据包在SQL按当前范围和权限过滤后再裁剪一般记录；相关conflicted单独保护，不先用其他范围的新记录挤掉。

题组读取和练习轮次投影的答案隔离同时包含purpose：提交前返回空字符串，答案解析按原规则隐藏；新流程不因提交开放训练目的；旧流程的自评/回顾按历史权限读取。手记材料与images/0读取共用summaryCardImageReady：published归属守卫之外，须有imageKey，且reviewed=true或受支持新旧engine及validation=local。新engine不得只更新worker而遗漏两个读取入口。

### 学习记录保存恢复

`POST /api/runs/:id/learning-record`仅重试原运行保留的pendingLearning候选；不新建运行、不调用模型。持会话锁校验所有者、无活动运行、对象版本及原评价依据，沿用saveLearningReply和完成事件事务；已保存重试幂等。过时或无效候选返回冲突，原文保持。消息content.learningRecord投影pending/saved和retryable，不向客户端暴露候选评分参数。收藏查询view支持summary_card，列表hasSummary表示已发布手记。

完成当前路线的全部节点后，学生请求学习新的知识点时，可在原路线追加不同key节点，保留旧节点、考察条件、评价和手记来源；新前置只能引用该路线既有已完成节点或本批前序节点。未完成路线的目标变更仍须显式版本匹配，不覆盖原进度。

知识手记输出预留使用模型已配置最大输出能力与扣除本次完整输入后的剩余窗口两者较小值，不再写死10000 token。仅知识手记工具请求对GLM关闭额外思考并指定提交工具；对话教学的思考配置不变。输出类型只记录字符数量与耗时，不记录或展示私有思考内容。

### 对话练习与具体题收藏（2026-12）

PracticeAttempt.flowVersion区分旧自评和新对话流程；PracticeAnswer.assessment存固定draftVersion、幂等请求ID、主回复来源runId、verdict及feedback。POST /practice-attempts/:id/review固定当前题版本，重复提交复用请求；TurnRequest.practiceSubmission仅接受与该版本匹配的请求，主回复同事务保存反馈、对话中补充的answerText与累计帮助来源，原始草稿不被覆盖；旧版本/外题/无作答依据不登记。返回doing继续引导，全部correct转summary；自评字段保留历史兼容。

练习结束确认按钮使用TurnRequest.practiceWrapUp及attemptId，服务端按轮次派生唯一requestId，校验本人、当前来源版本与summary阶段并快照最终反馈。GET /practice-attempts/:id/wrap-up只读取已有收尾run/message供重进定位；没有学生明确确认时只读，不调用turn。最后一道题评价事务验证全轮有效反馈后写消息practiceClosureOffer；自然语言确认由respond.practiceClosure提交action及studentQuote，校验本轮原话和本人当前未收尾轮次后，同次主回复采用快照收尾。GET和按钮去重也识别自然语言确认的run。TaskFrame.practiceWrapUp固定allCorrect、题目、最终作答、帮助来源及可收藏候选；旧反馈从其run学生消息恢复补答。收尾模型只读该快照，不重放历史错稿，不更新路线或创建材料。回复存practiceWrapUp.attemptId及含真实题干的collectionOffers数组，收藏候选须来自本轮已正确且获得帮助的题，并二次排除已收藏/已邀请。失败显式重试沿用原学生消息与快照；重复进入只读恢复。

CollectionEntry.collectionKey按原学习对象ID、exercise:题ID或check:验证题ID唯一，source保留服务端解析的题干、知识点、来源版本及作答引用。迁移将旧收藏key填回subjectId，保留数据。/collections/:key复用增删查改接口，所有来源先校验账号所有权；具体题目收藏不退化为整段会话。

### 明确文字请求的知识手记

respond.knowledgeNoteRequest携带studentQuote、objective及同知识点sourceMessageIds；语义由本次主模型理解，不做关键词模板路由。queueRequestedKnowledgeNote在当前运行事务内校验学生引文、本人当前已确认对象版本及已讲消息来源，生成固定SummarySource和sourceHash，按同版本同主题同来源去重；trigger=student_request、delivery=background、confirmationMessageId绑定实际学生授权，任务卡归属本次run。无路线也可整理已讲知识，不产生LearningCompletedEvent或改变掌握评价。worker付款构图前再次校验请求与来源，使用既有分格渲染引擎；重试保留原快照且不锁输入。普通学习数据的recentPracticeResults投影本人当前版本最新轮次的有效反馈与帮助来源，不泄漏参考答案，避免以旧待作答历史覆盖已完成记录。knowledgeNoteSources只供模型选择本知识点来源，不自动整段聊天入卡。

知识卡设计使用knowledgeNoteSourcePrompt投影知识范围与已讲来源，不将判分/作答快照作为设计任务目录；数据库完整payload不删改。明确请求的sourceHash包含KNOWLEDGE_NOTE_POLICY_VERSION，同策略同主题同来源仍幂等，新内容策略下学生新请求可创建新版，不覆盖旧手记。

知识手记语义协议中pitfall为可选，panels允许仅text/formula，graphic/relationship都不是必填；旧发布成果不改写。render v6统一知识笔记字号层级和轻量小节导航编号、按真实分格高度自然填充双栏，按实际内容自然撑高，保留原尺寸。可选graphic数据的校验诊断保留panels/element/graphic完整路径，便于一次有限修正。

relationship.links.connector支持arrow/line/none，默认line，不由程序替所有关系添加箭头。prose格式检查拦截JSON误转义导致的控制字符与跨行行内公式，诊断保留具体字段路径；不重写公式数学内容，不执行答案验算。错误沿用既有一次有限结构修正。该检查不涉及文本框宽高或画布比例。

normalizeNoteCandidate仅对完整relationship误包在graphic字段的等价结构展开容器；有额外冲突字段或节点/连线不合法时不适配，不推断内容。显式原卡重试时，未发生render失败且适配后合法的candidate直接本地绘制，不重新调用模型，原草稿和诊断保留。
