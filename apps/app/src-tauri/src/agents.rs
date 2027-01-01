//! Making an agent and changing how it looks, over `vera_device::Gate`.

use tauri::State;
use vera_device::Failure;
use vera_protocol::{AgentId, Look};

use crate::door::Door;

#[tauri::command]
pub async fn create_agent(
    door: State<'_, Door>,
    name: String,
    look: Look,
) -> Result<AgentId, Failure> {
    door.gate.create_agent(name, look).await
}

#[tauri::command]
pub async fn change_look(door: State<'_, Door>, agent: AgentId, look: Look) -> Result<(), Failure> {
    door.gate.change_look(agent, look).await
}
