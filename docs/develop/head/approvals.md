# Approvals in the head

How the head draws and decides what needs a person's yes: the approval cards a model writes and a voice presents, the frame every question shares, the message preview, the receipt that stops a retried write from going twice, and the wording a refusal gives the model. The rules and what each card may do are in `docs/develop/write-approval-gate.md`; this page is the head's side and the lines an upstream merge must keep.
## Approval cards a model composes

All `TENANT-ONLY`; the contract, the rules and what is built are in `docs/develop/write-approval-gate.md` ("Cards a model composes"), the decisions behind them are in `docs/develop/decisions.md`.

- **Head, server side.** `packages/api/src/agents/hitl/card.ts` is the pure half (the composer's request, the schema its answer must fit, the facts band, the call's hash, `resolveCardClick`); `api/server/services/cardComposer/index.js` is the call (`TENANT_CARD_COMPOSER`, `{ model }`, written by `render-env.mjs` when `models.services.cards` or the title model is set) and reuses `services/quickPrompts/model.js` `completeForPerson`, which takes a `context` (the ledger row, `approval-card`) and a `signal`. `AgentClient`'s interrupt handler (`api/server/controllers/agents/client.js`) publishes the pause at once with the card code draws from the call (`waitingCardFor`: `pendingAction.card`, `status: composing`, and the server-only `cardBinding`), and `exposePendingApproval` then starts `finishCard`, which asks the model and writes its words into the stored pause through `ApprovalLifecycle.amendPending` (a guarded write that loses to a decision) and sends the pause again, filled, or without a card when the composer failed; `toClientPendingAction` strips the binding. `api/server/controllers/agents/resume.js` replaces the posted `decisions` with `resolveCardClick`'s when the body names a `card`. The `Agents.ApprovalCard*` types are in `packages/data-provider/src/types/agents.ts`.
- **The group memory's sentence.** The gate renders one reason for every call, so it says nothing of the group memory. `noteGroupMemory` (`packages/api/src/agents/hitl/groupMemory.ts`) adds "shared with everyone" to the description of a paused call on the server with `groupMemory`, and of no other: the card writer reads it there.
- **Client.** `client/src/components/Chat/ActionCard/` (`ActionCard`, `ComposedApprovalCard`, `CardNote`, `ApprovalPointer`, `useComposedCard`, `drawnCards.ts`, `model.ts`); `ThreadToolApproval` (`Messages/Content/ToolApproval.tsx`) and `QuestionBand` (`ToolResultCards/BrowserSessionCard.tsx`, which the browser panel draws too) draw the card for a call that has one; `Chat/approval/Review.tsx` (the app's wrapper of the composer's review) draws the pointer and no toggle for an action whose card a mounted `ComposedApprovalCard` has declared ("A subagent's call is answered where it can be seen", below), and the review panel for any other.
- **Edits to `packages/chat`** a merge must keep: `useResumeSubmit`'s `submitToolApproval(actionId, card?)` and the host's `submitToolApproval` body carry `card` (`components/approval/context.tsx`, `react/approval.ts`), and the app's `submitToolApproval` mutation posts it (`client/src/data-provider/SSE/mutations.ts`).
- **An edited call says so.** When the person changes a call on its card, its result opens with one line naming what was really sent in the changed fields, or what was tried when the call failed (`editedCalls` and `editedNote`, `packages/api/src/agents/hitl/edited.ts`, a `PostToolUse` hook on the resume), for the voice and for a subagent alike, and the thread's record of the call holds the arguments that ran. On the composed card a note that quotes a changed text is hidden.
- **Specs.** `packages/api/src/agents/hitl/card.spec.ts`, `client/src/components/Chat/ActionCard/__tests__/`, the Settings services rules (`TenantSettings/__tests__/services.rules.test.ts`), `src/tenant/tenant.test.mjs` and `render-env.test.mjs`, and the deterministic scenarios `write-composed-card` and `write-composed-decline` (the driver waits for the composer's words before it presses a button when a scenario pins them).

## Text in your name

All `TENANT-ONLY`. What leaves in a person's name is written by `models.services.writing` (docs/self-host/tenants.md), whichever model the chat or the voice is on.

- **Where.** A `PreToolUse` hook rewrites the text arguments of a call before it runs and before its card: the `vera.MessageDraft` of a `present` surface, the send, reply, post, comment, ticket, document and calendar tools listed in `packages/api/src/agents/writer/texts.ts`, and prose (12 words or more) typed into a page by a browser mount. Every other hook of the run, the browser gate included, reads the rewritten arguments.
- **What the writer is told.** The person's last messages, the drafts already shown, the voice's draft of the text fields and the call's short arguments (who it goes to), as data. They go to the provider of the writing model: the setting's, or the chat's own. It answers those fields and nothing else, in one JSON object.
- **Only new items.** An update is left as the voice wrote it, since it often resends a text somebody else wrote: `save_issue` with an `id`, a comment or a Gmail draft named by its id, any `manage_event` that is not a `create`; modifying an existing document is not in the table.
- **What is never rewritten.** First of all, a call whose draft was shown in the prose the person's last message answers ("ok, send it"): the lines found there hold most of its words, Markdown aside, so a sign-off added at the send or a quoted layout changes nothing. Then a text the person dictated, one they have read in the chat, one shown on a draft surface (with their own edits) or on a card they approved or declined. A call that failed, was denied by a policy or ran with no card showed nothing. A copy that differs from a shown draft only in spacing within a line or in quotes is put back as shown; a text that carries an approved one (with a signature, as HTML) or sends part of it stays as the voice wrote it. A draft surface answers with `drafts`, the words that exist, which the voice sends. Only the branch of the conversation the person is on counts.
- **What the voice is told.** The text the call ran with, the person's edits on the card included.
- **Across a pause.** What was written is kept on the pause (server only), so the card, the resume and the call carry the same bytes and nothing is written twice; a call the person was asked about is never written again.
- **Who writes.** The setting's model if the person may use it, else the strongest one they may, their chat's provider first ("The model of a job, for one person", `docs/self-host/tenants.md`). A voice already on that model writes its own text. With no Settings service (`features.settings` off) the writer is the voice's own model on an API key, for a run on another model.
- **Failure.** No model, no account, no answer in 60 seconds, a refusal or an unusable answer leaves the voice's text. A call cut off is metered for its prompt.
- **Record.** The call is metered as `writing` in the ledger and in the answer's usage, and the answer's `metadata.writing` names the model of each call.
- **Limits.** A draft a voice writes as prose, not on a surface, stays as written (the prompt tells voices to use the surface). Text typed into a page cannot be told new from edited.
- **Specs.** `packages/api/src/agents/writer/writer.spec.ts`, `writer/wiring.spec.ts`, `api/server/services/textWriter/__tests__/textWriter.spec.js`.

## A decided call keeps its line

`client/src/components/Chat/ActionCard/decisions.tsx` reads the chat's decisions once (`GET /api/approvals/decisions`, `ChatView`'s `DecisionsProvider`), refetched when a card is submitted; `DecidedCall.tsx`, mounted by `Part.tsx`'s `wrapTool` beside the call's row, draws the line, and `groupToolCalls.ts` keeps such a call out of a collapsed group. A delegated voice's decided calls get their lines under its row (`DelegatedDecisions.tsx`, which asks for the run's stored part where the message has a decision). A row is matched by call id and response message. It is read again when the thread mounts, when a run ends and when the window returns; a refused or unknown outcome never shows the done tick; a long call held as a preview is fetched whole when its line opens. An edited call's sent fields are read from the note `editedNote` puts in its result (`data-provider/src/decidedCall.ts`). A presented surface's folded line opens from its own stored call (`PresentedSurface.tsx`); the answer stamp says when (`answeredAt`, `resume.ts`). A shared link has no decisions, so it shows the steps alone.

## Surfaces a voice presents

All `TENANT-ONLY`; what the tool does and every rule it keeps is in `docs/develop/write-approval-gate.md` ("Surfaces a voice presents").

- **Head, server side.** `packages/api/src/agents/hitl/present.ts` (the tool, its checks, `presentAsQuestions`, `presentOutcome`); `run.ts` equips it as a second `graphTools` entry wherever `ask_user_question` is equipped, with the names the agent holds (`agent.tools`, `toolDefinitions`, `toolRegistry`, read before the ask tool is taken off them), exempts it from the approval policy the way the ask tool is, and keeps it off eager execution. `isAskToolName` (`askUserQuestionTool.ts`) is how the stamping, the answer provenance and the abort filter (`resume.ts`, `protection.ts`, `GenerationJobManager.ts`) treat the two tools alike; `intent.ts`, `background.ts` and `schedules/authorization/run.ts` list its name beside the other.
- **History.** `agents/graphTools.ts` builds the two ask tools and names every graph tool; `buildRunToolSet` (`tools.ts`) keeps those names, without which the SDK drops the stored call from the next turn. `hitl/answers.ts` quotes each presented card, and the card answers a delegated voice's result carries (`cardAnswerLines`), with the retained answers, past a summary. `hitl/presentHistory.ts` gives the prompt a paused call's arguments as the tool takes them, rebuilt from the stored surface (the row keeps the pause request the head draws from), and gives the memory agent only a card's title, the button pressed and what was filled in.
- **Shared rules.** `packages/data-provider/src/a2ui/` (the validator, the builder `presentSurface`, the values) and `cards.ts` (`resolveOpenTarget`): the server and the client read the same surface and the same link rule.
- **Client.** `Chat/Surface/` (`SurfaceView.tsx` draws any surface, `PresentedSurface.tsx` the live pause, the stored call and a saved call of the retired card, `presented.ts` reads them back); `Part.tsx` draws the live pause in its `claim` renderer and the stored call in its `tools` map under `present`.
- **Tenant.** `voices[].asks` (`src/tenant/tenant.mjs`, on unless `false`; `sync-agents.mjs` puts `ask_user_question` in the agent's tools when the two fit under the voice's ceiling, `askToolsFor`, and `render-prompt.mjs` then tells the voice to present choices, drafts and previews).
- **Specs.** `present.spec.ts`, `present.integration.spec.ts`, `resume.spec.ts`, `data-provider/src/cards.spec.ts`, `Surface/__tests__/`, and the det scenarios `present-*`.

## Every ask on the action card's frame

All `TENANT-ONLY`. One frame, six states and one loader draw every question the head puts to a person; each ask keeps what is its own.

- **The frame (`packages/chat/src/components/card/`, exported from `@librechat/chat/components`).** `CardFrame` (the hairline whose colour is the state's, the padding and radius, an arrival of its own only when no `Reveal` brings the card in, a `bare` mode for a card placed by its own classes, a `tone` for a card that asks nothing of the person who reads it), `CardHeader`, `CardChip`, `CardFacts`, `CardActions`, `CardButton` (`intent`: approve, decline, primary, secondary, destructive; `loading` draws the V inside the pressed button and ignores a second press, the other buttons of the card go `disabled`), `CardFailure`, `CardStatus`, `CardFolded`. The states are `waiting`, `working`, `done`, `declined`, `expired`, `failed` (`state.ts`; `cardStateOfAsk` maps the model's own question's submit status). The package holds no wording: every label arrives said, and the chip's words are keys of the app's locales (`com_ui_action_card_state_*`).
- **Drawn on it.** `ActionCard` (approvals and a voice's own cards), `Chat/Asks/SecretAsk.tsx`, `PublishedArtifacts/ArtifactQuestions.tsx` (a `bare` frame floating over the page), and the model's own question in the thread, single and batch (`packages/chat/src/components/parts/ask/Question.tsx`, `Questions.tsx`). `Asks/AskCard.tsx` and its `AskFrame` are gone.
- **What stays each ask's own.** A password lives in the input's DOM node and never in state, a prop, a log or the page; an artifact answer is recorded as it is given; the browser's approval resumes the action and call its card names with the pressed button. The composer's popover (`AskUserQuestionPopover`) is composer chrome that the same question moves into and out of, and keeps its own surface and its buttons' size.
- **Edits to `packages/chat`** a merge must keep: the `card/` directory and its exports in `components.ts`; `Question.tsx` and `Questions.tsx` draw the thread card with `CardFrame` and take `promptId` (the id the active question's text carries, which names the frame).
- **Specs.** `packages/chat/src/components/card/__tests__/Frame.spec.tsx`, `parts/ask/__tests__/Question.spec.tsx` ("on the action card"), `Chat/Asks/__tests__/Asks.spec.tsx` (the password in no log, storage or page), `ActionCard/__tests__/ComposedApprovalCard.spec.tsx` ("the browser band").

## Messages leave first

All `TENANT-ONLY`. The decision and its reason are in `docs/develop/decisions.md`, "Messages leave first".

- **Which calls are messages.** A server's `messageTools` (`BaseOptionsSchema`, types in `packages/data-provider/src/messageTools.ts`), written by the renderer from `src/services/settings/connector-catalog/messages.mjs`, which also puts each of those tools on the policy's `ask` list. A server without it is judged tool by tool from the schema (`packages/api/src/agents/messages/describe.ts`). The description is on the paused request and on the saved `tool_call` part (`message`), so a client, the writing model and the `present` tool keep no list of their own.
- **Everything that leaves is shown.** Every argument of a described tool is named by a field: `details` is what else leaves or changes who gets it, `at` when a scheduled one leaves, `hidden` what reaches nobody. `messages.test.mjs` fails on an argument no field names, against the schemas recorded from the connectors (`message-schemas.fixture.json`): record a connector's new schema there when its version changes.
- **Order.** `agents/messages/order.ts` wraps the SDK's model node: a step with calls of different kinds is cut into the messages, what cannot ask, and what may ask (a subagent, a question, a call the policy asks about, a browser mount), run as steps of their own with no model call between, and checkpointed each on its own. A read of a server stays behind a call of it that may ask. The model is always shown the step as it wrote it. `agents/messages/send.ts` wraps the tool executor: messages of a batch go one at a time, and each emits its own completion as it leaves.
- **Decisions.** `POST /api/agents/chat/resume` takes `partial: true` with decisions for some of a pause's messages: the rest come back on a new pause, the model not asked in between. An approved message that did not leave comes back the same way, with `message.failed` or `message.stopped`, and with the arguments the person left it with. With `typed`, the head judges what was written (`agents/messages/held.ts`): a plain go-ahead takes the posted decisions; anything else sends nothing, enters the turn as the person's message, and the waiting messages come back beside any new one, which replaces one only when it goes to the same people on the same channel.
- **May have left.** A timeout, a closed connection or a stop while a message is on its way does not prove it stayed: its result and the receipts' errors open with `[may have happened]`, it comes back with `message.unknown`, a written go-ahead skips it, and only a decision with `twice: true` runs it again (the receipts then claim the call instead of refusing it).
- **A restart.** Before each approved message leaves, the saved answer says of it that it may have left and of the ones behind it that they were not sent. No card comes back: the texts stay in the answer for the person to ask again. A subagent's sends are not written ahead.
- **Never twice.** A part that already ran is in the checkpointed state and does not run again on a resume; a retry of a send meets its receipt (below, "Third-party writes").
- **Specs.** `agents/messages/messages.spec.ts`.

## Questions inside a subagent

A subagent of a run that can wait keeps `ask_user_question` and `present` (`run.ts`, `childrenMayAsk`): only under a voice that has the tool itself, never for a caller with no resume surface, and not in a scheduled run that cannot hold the pause (`subagentsMayAsk` in `client.js`). Its interrupt is the parent's pause, answered in the parent's thread, where the card carries the subagent's name (`askingSubagentName`, the pause's `from`). Two subagents asking at once are asked one after the other. A background subagent has nothing to pause: the SDK takes the ask tool off it, and `present` there answers that it cannot stop. Spec: `subagentApprovalResume.e2e.spec.js`.

## Approvals inside a subagent

Approving a gated tool called by a subagent resumes the child where it stopped. Without the fix, each Approve restarted the child from its task message and asked again, so the gated call never ran.

Cause: `LazyMongoSaver` (`packages/api/src/agents/checkpointer.ts`) keeps a checkpoint only when a resumable write for it arrives first, which holds for the parent run (it asks LangGraph for `durability: 'exit'`) but not for the child graph the SDK starts itself. The child's checkpoints were dropped, so the SDK found nothing to resume and forked a fresh child. The patch persists every checkpoint and write whose `thread_id` starts with `subagent:` (the SDK's private prefix, mirrored as a constant) and prunes those threads with the generation. `api/server/controllers/agents/__tests__/subagentApprovalResume.e2e.spec.js` drives the real run, SDK executor, saver and resume controller with a fake model and a fake gated tool, and fails if the prefix drifts after an SDK bump.

### A subagent that has read a lot

The gap (21 December): seven mail attachments put 16.6 MB into one step of a subagent, past what one MongoDB document holds. The saver refused that checkpoint and every later one, the SDK said nothing (a child's failed save does not reach the parent), the approval was asked anyway, and the answer resumed the child from minutes earlier: it ran tools again and never ran the approved call.

- **Any size a run reads is stored.** `createMongoCheckpointRepository` (`packages/data-schemas/src/checkpoints/mongo.ts`) splits a checkpoint or a pending write above 8 MB into chunk rows of the writes collection, under the checkpoint's own thread, namespace, id, owner and root, so every deletion and the TTL index reach them. The saver's own limit is now 256 MB, a bound on memory and not MongoDB's.
- **A state that was not saved is not asked about.** `LazyMongoSaver.saveFailure` holds the first save that was refused or failed; `AgentClient.handleRunInterrupt` reads it (`getRunCheckpointFailure`) and, instead of pausing, adds `com_error_agent_state_not_saved` to the answer (a scheduled run fails as before). Nothing is resumed, so no tool runs again.
- **What the child loaded stays loaded.** A resumed child is built with every tool deferred. `discoveryRestore.ts` keeps what each subagent execution loaded (by `tool_search`, by a skill, by calling it), the pause stores it (`pendingAction.subagentTools`, server only) and the resume hands it to `createRun`.
- **Pictures** are kept as previews (`docs/develop/head/tool-files.md`, "A tool's picture is kept as a preview"), so the state stays small in the first place.

Specs: `subagentApprovalResume.e2e.spec.js` (over 15 MB, the save that fails, six pictures), `mongo.spec.ts`, `discoveryRestore.spec.ts`. A merge of upstream must keep the chunk rows in the repository, `saveFailure` and its check, and `subagentTools` on the pause.

### A question survives a restart and an update

The gap (21 December): an approval was waiting when an update replaced the head. Without Redis the head holds its jobs in memory, so the question went with the process and the chat stopped with no line about why.

- **The waiting job is also stored.** `PausedJobStore` (`packages/api/src/stream/implementations/PausedJobStore.ts`, the in-memory store `createStreamServices` builds) writes a job to `agent_paused_jobs` when it pauses, with its answer so far and run steps. Any process reads it (status, active chats, resume, the expiry sweep). Answering marks the record taken, so only one can, and a taken record is never written back; when the database cannot say, the answer is refused with a retry. A turn that replaces it removes it, and a TTL index does after the deadline.
- **The child resumes under its old definition.** The SDK refuses to resume a subagent whose configured definition changed, and an update changes prompts. The pause stores each subagent's definition id (`pendingAction.subagentDefinitions`, server only) and the resumed run keeps it (`subagentPins.ts`). The tools the approval was given for are still checked.
- **When nothing holds it** the chat says `com_error_approval_question_lost`, with a button that asks for the step again: a record of a version this build does not read, or an unfinished newest answer whose saved state still holds an interrupt while no job and no record exists (a question asked by an earlier release, one that could not be stored, one that expired while the head was away; `stream/lostQuestion.ts`, read on `GET /api/messages/:conversationId`).

Specs: `pausedJobStore.spec.ts`, `subagentApprovalResume.e2e.spec.js` (the head replaced under a waiting approval), `QuestionLost.spec.tsx`.

### A subagent's call is answered where it can be seen

A subagent's tool call is not a part of the thread: the thread draws the subagent's one line, and the call sits inside the subagent's panel, which is closed until the person opens it. While the run is live the child's content is held in the subagent's own atoms, not on the message's part, so `applyPendingAction` finds no nested call to tag with the approval; after a reload the saved message carries the nested call and the panel can draw it, once it is open. A composed card (above, "Approval cards a model composes") is drawn under the call that paused, so for a subagent's call it was drawn nowhere while the composer swapped the review panel for the pointer "Vera aspetta la tua risposta". On 2026-12-15 a carousel run of a client voice (a subagent of the chat voice) waited 50 minutes on a pointer to a card nobody could see; the approvals log showed no pending approval, and reloading changed nothing.

The rule now is the browser band's: the composer's review panel stands down only while a mounted card holds the question. `ComposedApprovalCard` declares its card id while it is mounted (`drawnCardIdsFamily` in `ActionCard/drawnCards.ts`, claimed in a layout effect, one entry per mounted copy), and `Chat/approval/Review.tsx` draws the pointer, and hides the review button, only when the pending action's card id is declared. A call whose card is not drawn, for any reason (a subagent's call, a card that threw, a second chat pane), is answered by the review panel, which draws every request of the pause from the pending action and so also after a reload. A card that is drawn (a subagent's panel left open after a reload) still takes the question, and the pointer scrolls to it.

The Approvals page lists the chat as waiting (`docs/develop/head/approval-ledger.md`, "What waits, at its top"). Specs: `Review.test.tsx` ("a call the card composer worded"), `ComposedApprovalCard.spec.tsx` ("the question the composer leaves to a card"), and `subagentApprovalReload.e2e.spec.js`, which pauses a real subagent on a gated call, reads the status route a reload rebuilds from (the pause, the nested call, the card and no server-only binding) and the waiting route (the chat listed), approves over the real resume route and checks the child continued and the chat left the list.

### A subagent's steps from before the pause are kept

A subagent's steps are saved on the parent's `subagent` call as `subagent_content`, folded from the child's updates by one aggregator per call that lives as long as one request. A turn that pauses for an approval and is resumed is two requests: the resumed one started its aggregators empty, and the save when the turn ended wrote only what the child did after the approval, over the row the pause had saved. A client voice's run of about eighteen minutes kept only the steps after its approval, and lost the approved call with the dozen before it.

The resume route now reads the content the paused row was saved with (`readPausedContent` in `controllers/agents/resume.js`) and hands it to `AgentClient.resumeCompletion` as `pausedContent`. `restoreSubagentContent` starts each call's aggregator from the child steps in it (`createSeededSubagentAggregator`, `packages/api/src/agents/aggregation.ts`), which the SDK's aggregator reads as already placed: the approved call's result lands on its own part by call id, nothing is announced twice, and new steps go after the old ones. A row saved at a second pause holds the merged steps, so the next resume carries them on. A failed read of the row logs a warning and resumes without it, as for the row's attachments. Specs: `aggregation.spec.ts`, `client.test.js` ("resumed after an approval"), `resume.spec.js` and, with a real subagent run, `subagentApprovalResume.e2e.spec.js` ("the saved message keeps every step of the child").

## Refusing at execution a tool the agent does not hold

The gap: a voice's mount list and `deny` list only decided which tools the model was shown. `loadToolsForExecution` resolved any `<tool>_mcp_<server>` name the model returned against every configured server, so a chat agent that did not list `drop_note_mcp_double` still ran it, and a call to a server the voice does not mount (`read_secret_mcp_vault`) ran too. Only `approval.deny` and the approval card refused at call time.

- **The hold check** keeps only the MCP names the executing agent holds: a key in its own tool
  list, a whole-server entry (`sys__all__sys_mcp_<server>`) for the server the key resolves to,
  or a name in the registry of definitions it loaded (which includes deferred tools
  `tool_search` can surface). Names are resolved with the loader's own helper
  (`api/server/services/mcpKeyServers.js`, shared with `handleTools.js` on purpose), so a server
  named `<prefix>_mcp_<held server>` or a user-owned server needing normalizing resolves exactly
  as at load. Each agent is judged by its own context, so a subagent keeps its own set.
- **A per-batch `updatedAt` re-check** re-reads the agent, so a tool its voice lost mid-turn is
  refused on the next batch too.
- **What the model sees**: the existing `Tool X not found` error. The running turn is not
  aborted; the model is told and carries on.
- **No approval card for a name nobody holds.** The approval policy asks about any name it
  does not match, so a call to a name no agent holds (a model naming `mcp__<word>_<word>__web_search`, the alias the
  subscription proxy gives a tool it could not map back) used to pause the run for the person and then fail. In
  `buildHITLRunWiring` (`packages/api/src/agents/hitl/unknownTool.ts`) a `PreToolUse` hook now answers `deny` at once
  for a name that looks like an MCP tool (the `_mcp_` key delimiter or an `mcp__` prefix) and that no agent of the run
  holds: its tools, its definitions and registry (deferred tools included), the other spelling of an aliased tool, the
  eager subagents and each lazy subagent once it resolves (`addResolvedAgent`). The model reads, as the tool result, that
  no such tool exists and, when a held name equals, starts with or ends with the name minus the proxy prefix (case, `_`
  and `-` ignored) or is a few edits away, which one it probably meant. A held tool keeps the decision the policy
  gives it. The hook abstains, so the call goes to the policy as before, for a name that does not look like an MCP tool
  (built-ins are never refused, so no list of them is kept), for a call from an agent the run has not seen (a lazy
  subagent still unresolved), and when an agent mounts a whole server by marker. Spec: `hitl/unknownTool.spec.ts`.
- **No approval card for a scratch file.** `create_file` and `edit_file` are LibreChat's skill authoring tools. With `features.skills` on, a voice does not
  have them: skills are written through the skills service into the person's library, and the head offers
  neither tool when `TENANT_SKILLS_URL` is set (`isAgentSkillAuthoringEnabledForRun`, `skillDeps.js`). Where they are offered (`features.skills` off): a path under
  `skills/` writes a skill, and any other path goes to the code environment, which a Vera voice does not have (its files and
  scripts are the workspace's, `docs/develop/servers/workspace.md`). A voice used them to write a throwaway script instead of
  `write_mcp_workspace`, and the owner was asked to approve a call nobody could explain. The same hook answers `deny` at
  once for either tool when the path is not a skill file and the calling agent holds the workspace's `write_mcp_workspace`
  or `edit_mcp_workspace`, or has no code environment at all (the call could only fail). The model reads that the tool only
  writes skill files and, when the agent holds them, which workspace tool to use; the tools stay offered, so a skill is still
  authored with them, and a skill path keeps the decision the policy gives it. The agent that makes the call is judged by its
  own tools, so a client voice running as a subagent is refused even when the chat voice that delegated holds no workspace.
  An agent with a code environment and no workspace keeps the policy's decision for a sandbox path, and the card of a `create_file` or `edit_file` that is asked says in one sentence which file it writes, in the person's language (`fileApprovalWording`, `client/src/components/Chat/approval/wording.ts`), not the English text the model was told. Specs: `hitl/unknownTool.spec.ts`, `wording.test.ts`.
- **Failure behaviour**: if the re-check read fails, only that batch's MCP names are refused.
  Non-MCP and action tools are untouched.
- **Not covered**: the Assistants `processRequiredActions` path. It is unreachable while only
  the anthropic endpoint is configured.
- **Each upstream merge must keep `mcpKeyServers.js` in step with `handleTools.js`**: the hold check
  and the loader must split names identically, or the check refuses what the loader would run
  (or the reverse).

## The message preview in the approval panel

A gated send is shown as a message preview, not as a JSON block with an escaped `to` string. It is a head React component keyed by the mounted tool name (`send_gmail_message_mcp_<any server>`, WhatsApp's `MessageSendText`, `MessageReply`, `MessageSendImage` and `MessageSendDocument`, and Telegram's and Slack's `send_message`, `reply_to_message`, `forward_message` and `schedule_message`, each read by its tool's name) and built only from the approval arguments: not an MCP Apps view, no iframe, no `ui://` resource behind it, nothing fetched (the head does draw a third-party server's `ui://` resources, "What the head renders of an MCP server's `ui://` resource"). The reasons are in `docs/develop/decisions.md`.

- **It draws the object that will run.** The interrupt's arguments, or the parsed Edit text while
  Edit is the active decision (the resume route sends it as `updatedInput`). Invalid edit JSON
  hides the preview. The same rule now applies to the JSON block of every other tool: it used to
  keep showing the original arguments after an edit.
- **Subject and text are edited in place** where the call's `allowed_decisions` include `edit`: the field writes the Edit draft (the
  arguments with that one value changed), so it is the same approval with edited arguments as the card's Edit. While the draft
  differs from what the model proposed, Approve reads "Approve edited" and sends the edit. A forwarded Telegram message has no
  text to edit.
- **The recipient, the text and the answered message are read by the tool's name**, never from which arguments are present: a
  server ignores the ones it does not know. An argument that is another send's recipient, text or reply, or a WhatsApp image or
  document with both a `url` and a `base64`, keeps the JSON block. Only `send_message`, whose server the head's name does not
  tell, is Slack's when it names a `channel_id`, and then naming `chat_id` too keeps the JSON.
- **Recipients are a ledger.** From, To, Cc, Bcc, Subject, Attachments, a count. Header strings
  are split into addr-specs; the address is the value, the display name is secondary and flagged
  when it holds an `@` or names another domain, and an invalid address, an unterminated quote or
  angle bracket, and any non-ASCII or invisible character in an address are flagged too. What it
  draws by default is bounded (below), so the ledger no longer grows with the argument.
- **What the server adds is listed, not guessed**, in amber, read against workspace-mcp 1.24.1
  (`gmail_tools.py`): `reply_all` (it needs a `thread_id`), the Gmail signature
  (`include_signature` defaults to true), `quote_original` (also needs a `thread_id`), the `Re: `
  subject prefix (when `in_reply_to` is set, and `in_reply_to` is derived from `thread_id`), the
  HTML part the server generates, and the quoted WhatsApp message. **A forward is a separate path
  in the server**: it keeps only `to`, `cc`, `bcc`, `subject`, `body` and the sender, so the
  preview lists the forwarded content as added and the reply options and `attachments` the
  server drops as "ignored", never as sent.
- **An attachment is drawn the way the server resolves it**: a `url` key wins and drops `path` and
  `content`, `path` wins over `content`, and inline `content` with no filename is skipped. A path
  on the server disk and a URL the server downloads are flagged.
- **An HTML body is drawn as it arrives, and can run or fetch nothing**
  (`approval/formatted.tsx`): a `DOMParser` document is copied element by element from an
  allow-list (any other element gives up its text; only scripts, style sheets, the head and
  templates are left out; a field's value and a form's target are written out), keeping of `style`
  only weight, italics, decoration and alignment. What the mail itself hides (`hidden`,
  `display:none`, zero size, the colour of its ground, by its attributes or its style sheet) is
  shown and marked as hidden. A Telegram HTML message keeps its line breaks. It goes into an iframe with `sandbox="allow-same-origin"` (no scripts, forms or popups; same
  origin only to read its height) whose policy is `default-src 'none'`. A link is drawn without its
  address and listed underneath with it, an image is named, and a toggle shows the source as text.
- **A chat message's markers are drawn** as WhatsApp, Slack or Telegram (`parse_mode`) reads them,
  as elements built from the text; a Telegram send with no `parse_mode` is shown as written.
- **Invisible characters are revealed** (zero-width and format characters, on top of the existing
  bidi and control reveal); only the emoji joiner is left alone in free text.
- **Any argument it does not draw is listed under "Other parameters"** (a long value is cut, with
  the count left out), and arguments of an unexpected shape fall back to the JSON block.
- **A merge of upstream must keep the seams exhaustive.** The `KIND_LABELS` record in `packages/chat/src/components/approval/Review.tsx` is typed
  over `ApprovalPreview['kind']`, so a kind added upstream is a type error, not a silent gap.

### Bounded by default, so Approve stays reachable

- **Recipient rows (To, Cc, Bcc) draw their first 3 addresses**, "Showing 3 of 4000" and "Show all
  4000"; the count line under the ledger is unchanged. Opened, the list scrolls inside a 14rem box
  of its own, so 4000 addresses never push the buttons away and the last one is reachable.
- **Attachments clamp to 3 and "Other parameters" to 5** the same way. The fixed list of keys a
  forward drops is not clamped, it cannot grow.
- **Long text is cut and keeps its length on the control**: a subject at 200 characters, an
  address, display name, attachment label, WhatsApp chat id and quoted id at 120, every other
  value at 300 ("Show all 15000 characters"). The cut never ends inside a surrogate pair. Opened,
  the text scrolls in the same 14rem box.
- **A warning on an address that is not drawn is counted** beside the control ("2 of the entries
  not shown are flagged"), so the clamp cannot hide an invalid address or an impersonating name.
- **The body keeps its six-line well**, the raw arguments stay one tap away.
**A send above 65,536 bytes of arguments never reaches the card, and that is upstream's behaviour, not this fork's.** `@librechat/agents` (3.8.6, `llm/streamLimits`) counts the streamed arguments of every tool call and aborts the generation past `maxToolCallArgBytes` (default 65,536; `create_file` is raised to 131,072 in `packages/api/src/agents/config.ts`). The head shows its generic "The model provider could not complete this request." box; the real sentence ("Streamed tool call arguments exceeded the 65536-byte safety limit (tool call: ...)") is one tap away under "Provider response". It is a circuit breaker for a runaway tool call, configurable per tenant in `librechat.yaml` (`endpoints.agents.maxToolCallArgBytes`, `maxToolCallArgBytesByTool`), and this deployment sets neither. Not changed here: the limit protects the stream, and the card never having been shown is the safe direction.

### The thread card cannot decide for a call the panel is not showing

The panel's Collapse reveals the card in the thread, which carried the reason text and Approve,
Reject, Edit, Respond and Submit, and no arguments. A collapsed panel, Approve and Submit sent a
write the person had not seen after the collapse. The invariant is that nobody can approve a card
that is not showing what will run; the panel is the one place that draws it. The commit
(`fix(client): hold the thread card's decisions...`) changes `ToolApproval.tsx`, `Review.tsx` and
`approval/state.ts`.

- **A card outside the panel is held** (decision buttons, Edit text and Submit disabled) unless the
  panel is expanded and draws this action id and this tool call. A line says why and a button
  expands the panel. A decision made in the panel stays visible on the held card; after Edit and a
  collapse the Edit text is held too, so what will run cannot change while it is off screen.
- **Only the panel's own cards pass `surface="composer"`**. A card from any other caller (the thread, a
  subagent card) is held by default, and one for another action, another call, or a conversation
  with no pending action stays held.
- **Upstream's record-only card.** While the composer's panel presents the same action, the thread card draws the
  record only and defers to the composer (`useComposerPresentsApproval` in `approval/state.ts`, pane 0 only); our hold still applies
  after a collapse.
- **Not a second preview.** Drawing the preview inline would put two views of one Edit draft in
  step and a second copy of a 100,000 character body in the thread.
- **Side by side chats.** The panel is mounted for the first chat pane only (`index === 0`), so a
  card in a second pane stays held and "Open the review" has nothing to open.
- **Upstream's record-only card, checked by `ToolApproval.test.tsx` and the mock e2e.** While the panel
  presents the same action the thread card is upstream's record-only card: it draws the record and offers no decision, the
  composer decides. Collapsed, the thread card is held as above (buttons disabled, the line, "Open the review") until the
  panel shows the call again. `tool-approvals.spec.ts` decides in the composer's review (Approve, Reject, Edit, Respond and
  Continue, which is drawn only once every call has a decision), asserts the thread's card is the record while the panel is open,
  and in the batch case collapses the panel, checks the held card and opens the review again from the chip with every decision
  kept; `composer-tool-approval.spec.ts` covers the hand-over between the two.

## Third-party writes: a receipt per approved call

The gap: the approval card sits in front of every gated call, so it cannot tell a retry from a new request. A turn whose tool response was lost, a model that re-issues a call it never saw answered, or a resume delivered twice ends with a second card for a send that already left, and approving it sends twice. The servers where this matters are third-party ones: `gws`, `openwa` and `slack` keep no record.

- **Where.** `_call` is the one place every MCP tool call passes after its approval and before the
  server (the only `mcpManager.callTool` call site), so no server changes. The call goes through
  `callUpstream`, which replays or tracks; the existing `callTool` argument object is untouched.
- **Which tools.** Only a tool `endpoints.agents.toolApproval` would ask about: deny, ask, allow,
  then the mode's fallthrough (`default` asks, `bypass` and `dontAsk` do not), the SDK's order,
  so a tenant rendered with `writeTools`, `approval.ask` or `gateUnclassified` is covered by the
  same list that draws the card (a tool with `readCalls` rules is gated unless the call's arguments
  are one of its reads, and a tool with `askCalls` rules is gated only for a call that matches one, `docs/develop/write-approval-gate.md`). The policy is read per call through `getAppConfig`; if that
  read fails the call runs as before this patch and a warning is logged, since there is no way to
  say it was gated. A gated call with no resolved user id is not receipted (logged at error
  level), since its identity would be shared by every such caller. `draft_gmail_message` and
  every other ungated write are not receipted. The matcher mirrors `globToRegex` in
  `packages/api/src/agents/hitl/policy.ts`: **a merge of upstream must keep the two in step**.
- **Identity.** Hash of user (the id `_call` resolved for the connection), conversation (the
  request body's `conversationId`, else the graph `thread_id`), server, upstream tool name and
  canonical arguments (keys sorted). The arguments are only hashed, never stored, and an Edit in
  the approval card changes them, so an edited send is a new call.
- **Record.** One directory per identity and one file per generation in it,
  `<identity>/<generation>.json` (six digits), mode 0600, fully written to a temp name and linked into place, under `MCP_WRITE_RECEIPTS_DIR` (default
  `/app/data/mcp-write-receipts`). `/app/data` is the api container's named volume
  `librechat-data`, so a record survives `restart`, `up -d` and an image rebuild, and is lost only
  with the volume. It holds server, tool, tool call id, state, time, the writer's pid, process start time
  (`procStart`, field 22 of `/proc/<pid>/stat`) and boot id, and an outcome cut to 2000 characters. A second small file per user, conversation and server
  (`scopes/<hash>.json`, the scope pointer, below) names the latest write that settled. An hourly lazy prune on a later
  call deletes, after 24 hours, only the files this module wrote (an identity directory of 64 hex characters holding six-digit
  generations, then `.json`, `.tmp-*` or `.bad-*`; the scope pointers; and the flat files of the first
  layout, which are no longer read, only pruned), one entry at a time, so a failing entry does
  not stop the sweep.
- **States and what a later identical call gets.**
  - `done`: the recorded outcome, prefixed `[replay, not executed]`, and the server is not called.
    It counts for 5 minutes whatever the tool call id, and for 24 hours when the call id is the
    same one (the SDK re-running a resumed node), unless it was **superseded**: a different gated
    write of the same user, conversation and server settled `done` or `unknown` after it, so set X,
    set Y, set X runs the third call. A record's own call id, and any call id among the last 8 the
    scope settled, is a re-run and never a deliberate revert, so a node that is re-run replays
    every write it made while a model retry of the batch with new ids runs them again. An
    identical retry with nothing in between replays. Past the window the same words are a
    deliberate second send and run.
  - `failed` (a tool result with `isError`, a JSON-RPC `McpError` answer other than timeout or
    closed connection, a login refusal): the retry runs, because the server said nothing was done
    and a retry is the only way a failed send can ever go out. A failed write does not move the
    scope pointer, so it does not supersede an earlier `done`.
  - `unknown` (a timeout, a closed connection, an abort, an error of unrecognized shape, or a
    `pending` whose process is gone): the retry is refused once with "may or may not have gone
    through", whatever the call id and for 24 hours, the record is acknowledged (never removed), and
    the person's next approval runs. It does move the scope pointer.
  - `pending`: refused as already running while its call is alive, in this process or another process of the container (the record carries a pid, the writer's process start time and a boot id. A record without a start time, or a pid whose start time `/proc` cannot give now, keeps the bare pid check). Two identical calls arriving together reserve the identity in process before the first await. A pending write does not move the scope pointer.
  - a corrupt record is refused once and quarantined as `.bad-<time>`.
- **The scope pointer.** `scopes/<hash of user, conversation, server>.json` holds the identity of the
  latest write that settled `done` or `unknown` and the last 8 tool call ids that did. It is
  replaced whole and is never a claim, so a plain read is enough.
- **Claiming, with no lock.** A call claims by creating the next generation of its identity
  exclusively: the record is written to a temp file and `link`ed to `<identity>.<n+1>.json`, so the
  name appears with its full content or not at all, and EEXIST means another call won that
  generation. The loser reads the winner's record (a live `pending` is refused as running, a
  `done` is replayed) and decides again. Taking over a record that no longer applies (expired,
  failed, superseded) is the same claim of the next generation, and nothing is renamed or removed
  before it succeeds, so two api processes sharing `/app/data` (`api/server/experimental.js`
  clusters) cannot both run a call, and there is no lock state that could refuse a first send.
  Older generations are removed after a win and by the prune; **the newest generation is never
  deleted**, so a generation number, once claimed, stays taken and a contender that listed the
  identity earlier cannot claim a freed name and run over a newer record.
- **Settling is in place.** The outcome of a call replaces the call's own generation file, with one rename, unless a newer generation exists: a call that was acknowledged as `unknown` and re-approved, or a later call, owns the newest record and the late result is not written over it (logged, no outcome). A record that is listed and gone when it is read (a newer generation won) is read again from a fresh list, not taken for "no record", and a call lists only its own identity's directory, never the whole store.
- **A disk that cannot serve.** A record that cannot be read (EACCES, EPERM, ENOTDIR, EIO) or
  written (read-only, full) is not an error to the person and never refuses a call for good:
  records fall back to a bounded in-memory map (500 records, 24 hours) with the same states,
  consulted by every call and **winning a tie with the disk copy** (it exists only because a disk
  write failed, so a `pending` that reached the disk and a `done` that did not still replays),
  **lost when the api process restarts**, and each failure is logged at error level. A call with
  no record at all is a first one and runs: a missing record never skips a send, and an
  unavailable store never makes one run twice within the process.
- **Why `isError` needed a seam.** `formatToolContent` drops it, so at `_call` a failed send and a
  sent one looked alike. `MCPManager.callTool` now takes an optional `resultObserver`, called with
  the raw result before it is formatted; unset, nothing changes.
- **What the model sees.** A refusal is thrown as `WriteReceiptRefusal`, which `_call` rethrows
  before its error mapping, so the text arrives as written even when a timestamp or a server name
  contains `401`, `OAuth` or `authentication` (the mapping would otherwise replace it with a login
  error). A replay is an ordinary tool result.
- **Tests** (fork, all new, all pass): `__tests__/mcpWriteReceipts.spec.js` (a counting fake tool, including the supersede and re-run rules, the memory fallback and its tie, two stores with `Promise.all`, three real node processes on one directory, and four takeover races of 100 trials each over a failed, an expired, a superseded and a stale pending record, with exactly one execution per trial), `MCP.writeReceipts.spec.js` (`createMCPTool` with a fake manager, gated and ungated, the `401` text, no user id), `MCP.writeReceipts.wire.spec.js` (`createMCPTool` through the real `MCPManager` and `MCPConnection` to a loopback stub MCP server that counts real executions, including a send whose response times out after the server acted), and a `resultObserver` case in `MCPManager.test.ts`. The start-time check adds to the first spec a live pid with another start time (unknown, the next approval runs), the stamp on a written record, the legacy record without one, and `processStart` of a live, a gone and a later-started process.
- **Not covered.** Any write the policy does not ask about; a tool call that never reaches `_call`; the Assistants `processRequiredActions` path (unreachable here); a send whose first attempt was made before this patch; processes that do not share a pid namespace and the directory (the liveness check of a `pending` assumes one container, and `procStart` assumes Linux `/proc`); a filesystem without hard links on the store directory (the claim then fails like any disk error and falls back to memory, logged).

## Answering once: a repeated approval is not "already handled"

The resume route consumes a paused action with a one-way CAS, so a second submit of the same decision found the action spent and was
answered 409, which the client draws as `com_ui_approval_expired` ("This request expired or was already handled.") although the
person's own answer had just been applied. The route adds `api/server/services/resumeReplay.js`: per paused action (user, stream, generation, action id) a digest of the decision applied
(the decisions, or the answer of a question), in memory, ten minutes, 500 entries. `resume.js` records it when the claim is won and
acknowledges a repeat of exactly that decision with 200 `{ status: "resuming", repeated: true }` on the three paths that used to
409 it (the job no longer requires action, the action id is no longer pending, the claim lost the race); it forgets the entry when a
stale schedule aborts the run after the claim. A different decision, another action and an action nobody answered still get the
409. A restart forgets the record, which only brings the 409 back for a repeat that crosses it. The client is unchanged: it draws a retry as answered only when the server says so with a 200, and every 409 still says expired (a heuristic that
drew a 409 after its own unanswered attempt as answered was dropped, since the 409 can also mean the action expired or the opposite answer was applied elsewhere). Tests: `resumeReplay.spec.js`, the `answering once` block of `resume.spec.js`
and two cases of `ApprovalContext.test.tsx`. The escalation service's side (an answered ask is not asked again, two tool-use ids
for one action share one question) is in `docs/develop/servers/browser.md`.

## A no tells the model it did not run

When a person declines a gated write (a mail, `retain` on the group memory), nothing runs, and the model must know that. Without a reason of its own, the model read the card's own question text and went on saying the action was waiting on the card. The SDK stores a declined call as the tool result "Blocked: <reason>" and, when the decision carries no reason, uses the policy's `reason`: for a tenant's `writeTools` that is `WRITE_TOOLS_REASON` (`src/render/render-librechat.mjs`: "... It has not happened yet: approve to let it through, edit the arguments first ... or reject to stop it."). The thread card sent `reason: undefined` for a no with nothing typed, so the model was handed a sentence that says the call can still be approved.

- **The fix is where the decision is adapted for the run, not in each card.** `mapToolApprovalResolutions`
  (`packages/api/src/agents/hitl/resume.ts`, the one adapter the resume route uses) gives every `reject` a reason of its own,
  `approvalDeclinedReason(resolution.reason)` from `packages/data-provider/src/approvalDecline.ts`: "The person answered no to this
  action in the chat. It did not run. Do not retry it or reach the same result another way; tell them you left it and ask what they
  want instead." A note the person typed in the card is kept, after the outcome and quoted, and the text then lets the model act
  on it instead of retrying the same call. A reason that already starts with the outcome (a tab opened before this) is not wrapped
  twice. So the thread card, the browser band, the panel's card and any other client get the same words, and a policy's `reason`
  can never be what the model reads after a no. An approval needs nothing: the model reads the real result, with a one-line
  "[Approved in chat]" note on an MCP call.
- **The words are shared with the client** (`librechat-data-provider`, like `hasConfiguredFooter`): the browser card reads a stored
  result back, after a reload, as "the person said no" when it begins with `Blocked: ` plus `APPROVAL_DECLINED_PREFIX`, and the
  two disagreeing would turn a no into a failed step. The band no longer sends a reason of its own (its `DECLINED_FOR_MODEL` is
  gone), so a plain no from it no longer writes that English sentence into the approval ledger as the person's reason; a note
  typed in a thread card still does.
- **Not changed:** what is gated, who may decide, the allowed decisions, the ledger, the receipts, `respond` (the person's text is
  the result the model reads) and the fail-closed rejection of an unrecognized decision.
- **Tests (fork, new).** `api/server/controllers/agents/__tests__/hitlDecisionOutcome.e2e.spec.js` drives a real run with the
  tenant's policy (`ask` plus the `reason` above) over the real resume route and checks, with a model that records what it is
  sent: a gated write pauses with one model call and no answer to give; a reject resumes with nothing sent and the model's tool
  result says the person said no and it did not run, never "has not happened yet" (before the fix the result was the card text
  verbatim); a reject with a typed note keeps the note; an approve resumes, sends once and the model reads the real result.
  `hitl/resume.spec.ts`, `approvalDecline.spec.ts`, the reload case of `browserSessions.test.ts` and the band's no in
  `BrowserSessionCard.test.tsx`.
