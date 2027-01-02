//! The commands for agents: what they do in a conversation, and what the person does about it.

use tauri::State;
use tauri::ipc::Channel;
use vera_device::{Detail, Problem, Reviewed, Team, WorkChange};
use vera_protocol::{
    AgentId, ConversationId, Decision, FileDiff, JobFolder, MessageId, Mode, Reach, Reply,
    RequestId, SpaceId,
};

use crate::door::{Door, forward};

#[tauri::command]
pub async fn watch_team(door: State<'_, Door>, to: Channel<Team>) -> Result<u32, Problem> {
    let team = door.device().await?.team();
    Ok(door.watch(forward(team, to)))
}

#[tauri::command]
pub async fn watch_work(
    door: State<'_, Door>,
    conversation: ConversationId,
    to: Channel<Vec<WorkChange>>,
) -> Result<u32, Problem> {
    let changes = door.device().await?.work(conversation);
    Ok(door.watch(forward(changes, to)))
}

#[tauri::command]
pub async fn start_with(
    door: State<'_, Door>,
    space: SpaceId,
    title: String,
    reach: Reach,
    agent: AgentId,
    origin: Option<ConversationId>,
    folder: Option<JobFolder>,
) -> Result<ConversationId, Problem> {
    let device = door.device().await?;
    let started = device
        .start_job(space, title, reach, agent, origin, folder)
        .await;
    started.map_err(|error| Problem::from(&error))
}

#[tauri::command]
pub async fn chat(door: State<'_, Door>, agent: AgentId) -> Result<ConversationId, Problem> {
    let chat = door.device().await?.chat(agent).await;
    chat.map_err(|error| Problem::from(&error))
}

#[tauri::command]
pub async fn seen(door: State<'_, Door>, conversation: ConversationId) -> Result<(), Problem> {
    let done = door.device().await?.seen(conversation).await;
    done.map_err(|error| Problem::from(&error))
}

#[tauri::command]
pub async fn queue(
    door: State<'_, Door>,
    conversation: ConversationId,
    text: String,
    field: Option<ConversationId>,
) -> Result<MessageId, Problem> {
    let queued = door.device().await?.queue(conversation, text, field).await;
    queued.map_err(|error| Problem::from(&error))
}

#[tauri::command]
pub async fn send_now(
    door: State<'_, Door>,
    conversation: ConversationId,
    message: MessageId,
) -> Result<(), Problem> {
    let done = door.device().await?.send_now(conversation, message).await;
    done.map_err(|error| Problem::from(&error))
}

#[tauri::command]
pub async fn take_back(
    door: State<'_, Door>,
    conversation: ConversationId,
    message: MessageId,
) -> Result<(), Problem> {
    let done = door.device().await?.take_back(conversation, message).await;
    done.map_err(|error| Problem::from(&error))
}

#[tauri::command]
pub async fn stop(door: State<'_, Door>, conversation: ConversationId) -> Result<(), Problem> {
    let done = door.device().await?.stop(conversation).await;
    done.map_err(|error| Problem::from(&error))
}

#[tauri::command]
pub async fn decide(
    door: State<'_, Door>,
    conversation: ConversationId,
    request: RequestId,
    decision: Decision,
) -> Result<(), Problem> {
    let done = door
        .device()
        .await?
        .decide(conversation, request, decision)
        .await;
    done.map_err(|error| Problem::from(&error))
}

#[tauri::command]
pub async fn work_in(
    door: State<'_, Door>,
    conversation: ConversationId,
    request: RequestId,
    folder: JobFolder,
) -> Result<(), Problem> {
    let done = door
        .device()
        .await?
        .work_in(conversation, request, folder)
        .await;
    done.map_err(|error| Problem::from(&error))
}

#[tauri::command]
pub async fn answer_offer(
    door: State<'_, Door>,
    conversation: ConversationId,
    request: RequestId,
    given: bool,
) -> Result<(), Problem> {
    let done = door
        .device()
        .await?
        .answer_offer(conversation, request, given)
        .await;
    done.map_err(|error| Problem::from(&error))
}

#[tauri::command]
pub async fn answer(
    door: State<'_, Door>,
    conversation: ConversationId,
    request: RequestId,
    answers: Vec<Reply>,
) -> Result<(), Problem> {
    let done = door
        .device()
        .await?
        .answer(conversation, request, answers)
        .await;
    done.map_err(|error| Problem::from(&error))
}

#[tauri::command]
pub async fn dismiss_question(
    door: State<'_, Door>,
    conversation: ConversationId,
    request: RequestId,
) -> Result<(), Problem> {
    let done = door
        .device()
        .await?
        .dismiss_question(conversation, request)
        .await;
    done.map_err(|error| Problem::from(&error))
}

#[tauri::command]
pub async fn set_mode(
    door: State<'_, Door>,
    conversation: ConversationId,
    mode: Mode,
) -> Result<(), Problem> {
    let done = door.device().await?.set_mode(conversation, mode).await;
    done.map_err(|error| Problem::from(&error))
}

#[tauri::command]
pub async fn set_folder(
    door: State<'_, Door>,
    conversation: ConversationId,
    folder: Option<JobFolder>,
) -> Result<(), Problem> {
    let done = door.device().await?.set_folder(conversation, folder).await;
    done.map_err(|error| Problem::from(&error))
}

#[tauri::command]
pub async fn stop_running(
    door: State<'_, Door>,
    conversation: ConversationId,
    running: String,
) -> Result<(), Problem> {
    let done = door
        .device()
        .await?
        .stop_running(conversation, running)
        .await;
    done.map_err(|error| Problem::from(&error))
}

#[tauri::command]
pub async fn open_step(
    door: State<'_, Door>,
    conversation: ConversationId,
    step: String,
) -> Result<Option<Detail>, Problem> {
    let opened = door.device().await?.open_step(conversation, step).await;
    opened.map_err(|error| Problem::from(&error))
}

#[tauri::command]
pub async fn review(
    door: State<'_, Door>,
    conversation: ConversationId,
) -> Result<Option<Reviewed>, Problem> {
    let found = door.device().await?.review(conversation).await;
    found.map_err(|error| Problem::from(&error))
}

#[tauri::command]
pub async fn review_file(
    door: State<'_, Door>,
    conversation: ConversationId,
    path: String,
    whole: bool,
    unsaved: bool,
) -> Result<Option<FileDiff>, Problem> {
    let found = door
        .device()
        .await?
        .review_file(conversation, path, whole, unsaved)
        .await;
    found.map_err(|error| Problem::from(&error))
}

#[tauri::command]
pub async fn merge(
    door: State<'_, Door>,
    conversation: ConversationId,
    commit: String,
    into: String,
) -> Result<(), Problem> {
    let done = door.device().await?.merge(conversation, commit, into).await;
    done.map_err(|error| Problem::from(&error))
}
