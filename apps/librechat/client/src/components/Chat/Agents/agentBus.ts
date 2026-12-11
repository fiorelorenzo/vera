/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * How something outside the right panel slot (a launch card's "Open", a chip over the composer) asks it to open on an
 * agent's transcript. A window event rather than a store: the asker is a message or the composer, the reader is the slot
 * mounted once in `Presentation`, and neither owns the other. Nothing listening is a no-op.
 */
export const OPEN_AGENT_EVENT = 'tenant-agents:open';

export function openAgentRun(identifier: string) {
  window.dispatchEvent(new CustomEvent<string>(OPEN_AGENT_EVENT, { detail: identifier }));
}
