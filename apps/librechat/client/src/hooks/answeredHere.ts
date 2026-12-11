/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * The gates this browser answered in a run's task panel (LOR-731). The escalation service lists a gate that closed in the last minute so
 * that another device sees a question end (`head-ask-route.mjs`), and it cannot tell the run panel's answer from a card's: once the run no
 * longer waits on the gate, the question card of the same gate would say "answered on another device" under the very panel that was just
 * used. A gate answered here is not drawn as a card at all: the panel already shows what happened.
 */
const answered = new Set<string>();

/** The run panel answered this gate. */
export function noteAnsweredHere(gateId: string): void {
  answered.add(gateId);
}

/** Whether this browser answered the gate in a run's panel. */
export function wasAnsweredHere(gateId: string): boolean {
  return answered.has(gateId);
}

/** Tests only. */
export function forgetAnsweredHere(): void {
  answered.clear();
}
