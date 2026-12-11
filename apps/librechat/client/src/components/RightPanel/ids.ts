/** The entry points and the panels they open, by id: a toggle's `aria-controls`, and where focus goes back to. */
export const TASKS_PANEL_ID = 'tenant-tasks-panel';
/** The chip over the composer that opens one agent's transcript: focus goes back to it when the panel closes. */
export const agentChipId = (identifier: string) => `agent-chip-${identifier}`;
