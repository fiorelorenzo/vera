//! The accounts of the person's models: the commands, over `vera_device::Gate`.

use tauri::State;
use tauri::ipc::Channel;
use vera_device::{Failure, SigningIn, Started};
use vera_protocol::{
    AgentId, ConversationId, ModelAccount, ModelChoice, ModelChoices, ModelProvider, ModelUsage,
    SignInTyped, SpaceId, StartSignIn,
};

use crate::door::Door;

#[tauri::command]
pub async fn model_providers(door: State<'_, Door>) -> Result<Vec<ModelProvider>, Failure> {
    door.gate.model_providers().await
}

#[tauri::command]
pub async fn model_accounts(door: State<'_, Door>) -> Result<Vec<ModelAccount>, Failure> {
    door.gate.model_accounts().await
}

#[tauri::command]
pub async fn model_usage(door: State<'_, Door>, id: uuid::Uuid) -> Result<ModelUsage, Failure> {
    door.gate.model_usage(id).await
}

#[tauri::command]
pub async fn name_model_account(
    door: State<'_, Door>,
    id: uuid::Uuid,
    label: Option<String>,
) -> Result<(), Failure> {
    door.gate.name_model_account(id, label).await
}

#[tauri::command]
pub async fn remove_model_account(door: State<'_, Door>, id: uuid::Uuid) -> Result<(), Failure> {
    door.gate.remove_model_account(id).await
}

#[tauri::command]
pub async fn team_plans(door: State<'_, Door>) -> Result<Vec<SpaceId>, Failure> {
    door.gate.team_plans().await
}

#[tauri::command]
pub async fn set_team_plan(
    door: State<'_, Door>,
    space: SpaceId,
    yes: bool,
) -> Result<(), Failure> {
    door.gate.set_team_plan(space, yes).await
}

#[tauri::command]
pub async fn model_choices(
    door: State<'_, Door>,
    agent: Option<AgentId>,
) -> Result<ModelChoices, Failure> {
    door.gate.model_choices(agent).await
}

#[tauri::command]
pub async fn set_model_choice(
    door: State<'_, Door>,
    agent: Option<AgentId>,
    choice: ModelChoice,
) -> Result<ModelChoices, Failure> {
    door.gate.set_model_choice(agent, &choice).await
}

#[tauri::command]
pub async fn set_paid_goes_on(door: State<'_, Door>, on: bool) -> Result<ModelChoices, Failure> {
    door.gate.set_paid_goes_on(on).await
}

#[tauri::command]
pub async fn go_on_job(
    door: State<'_, Door>,
    conversation: ConversationId,
    always: bool,
) -> Result<(), Failure> {
    door.gate.go_on_job(conversation, always).await
}

#[tauri::command]
pub async fn stop_paying(
    door: State<'_, Door>,
    conversation: ConversationId,
) -> Result<(), Failure> {
    door.gate.stop_paying(conversation).await
}

#[tauri::command]
pub async fn forget_model_choice(door: State<'_, Door>, agent: AgentId) -> Result<(), Failure> {
    door.gate.forget_model_choice(agent).await
}

#[tauri::command]
pub fn watch_model_sign_ins(door: State<'_, Door>, to: Channel<Vec<SigningIn>>) -> u32 {
    let mut sign_ins = door.gate.model_sign_ins();
    door.watch(async move {
        loop {
            let now = sign_ins.borrow_and_update().clone();
            if to.send(now).is_err() || sign_ins.changed().await.is_err() {
                break;
            }
        }
    })
}

#[tauri::command]
pub async fn resume_model_sign_ins(door: State<'_, Door>) -> Result<(), Failure> {
    door.gate.resume_model_sign_ins().await
}

#[tauri::command]
pub async fn start_model_sign_in(
    door: State<'_, Door>,
    way: String,
    replaces: Option<uuid::Uuid>,
    accept_risk: bool,
) -> Result<Started, Failure> {
    let start = StartSignIn {
        way,
        replaces,
        accept_risk,
    };
    door.gate.start_model_sign_in(start).await
}

#[tauri::command]
pub async fn tell_model_sign_in(
    door: State<'_, Door>,
    id: uuid::Uuid,
    typed: SignInTyped,
) -> Result<(), Failure> {
    door.gate.tell_model_sign_in(id, typed).await
}

#[tauri::command]
pub async fn cancel_model_sign_in(door: State<'_, Door>, id: uuid::Uuid) -> Result<(), Failure> {
    door.gate.cancel_model_sign_in(id).await
}

#[tauri::command]
pub fn forget_model_sign_in(door: State<'_, Door>, id: uuid::Uuid) {
    door.gate.forget_model_sign_in(id);
}
