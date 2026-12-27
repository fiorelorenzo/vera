// Who holds a browser profile right now, as an answer the browser shim can act on.
//
// While a handoff is open on a profile the person drives it, and an agent click landing in the
// middle of their typing is how a password ends up in the wrong field. When they hand back, the
// page is not the one the agent last read: the agent's snapshot uids are stale, so its next
// mutating call would act on a page it has not seen. Two refusals follow, and both are decided
// here from facts the shim cannot see (it runs inside the LibreChat container, without this
// box's state):
//
//   HUMAN_HAS_CONTROL    the profile's handoff is open.
//   SNAPSHOT_REQUIRED    a handoff on the profile ended after the shim's last `take_snapshot`.
//   PASSWORD_ASKED       asked only by a shim that runs with nobody watching (`unattended`, `guard/read-mode.mjs`): the person is
//                        being asked for a password on the profile, or typed one that has not been used yet.
//
// The shim reports its own last-snapshot time; this side owns the handoff record. A record that never
// exposed the screen (`exposed` false: setup failed first) demands no re-read.
import { escalationText } from "../../render/chat-strings.mjs";
import { isOpen } from "./handoff-state.mjs";
import { readHandoffRecord } from "./handoff.mjs";

/** Pure: the verdict for one non-read call on a profile, worded by `text` (`escalationText`). `lastSnapshotAt` is epoch ms or null.
 * `mutating` is whether the tool is one of the gated page-changing tools: every non-read call
 * is refused while a person drives (tab and viewport changes move their window too), but only a
 * page-changing one needs the fresh snapshot afterwards. */
export function controlVerdict({ record, lastSnapshotAt, mutating = true, text = escalationText("en") }) {
  if (!record) return { allowed: true };
  if (isOpen(record)) {
    return {
      allowed: false,
      code: "HUMAN_HAS_CONTROL",
      // Who opened it, for the browser panel: "person" is the panel's own tap (it may end it), anything else is not its to end.
      heldBy: record.requestedBy === "person" ? "person" : "other",
      reason: text.s.humanHasControl(text.who, record.reason),
    };
  }
  const endedAt = Date.parse(record.resolvedAt ?? "");
  if (mutating && record.exposed && Number.isFinite(endedAt) && (lastSnapshotAt ?? 0) < endedAt) {
    return {
      allowed: false,
      code: "SNAPSHOT_REQUIRED",
      reason: text.s.snapshotRequired,
    };
  }
  return { allowed: true };
}

const PORT_CACHE_MS = 60_000;
let portCache = { at: 0, byPort: new Map() };

// The registry owns which port belongs to which profile; ask the BrowserProfiles adapter rather
// than re-deriving `939<slot>` here. Cached: it is asked on every mutating call.
export async function profileForCdpPort(profiles, cdpPort, now = Date.now()) {
  if (now - portCache.at > PORT_CACHE_MS || !portCache.byPort.has(cdpPort)) {
    const listed = await profiles.list();
    if (listed.enabled === false) return null;
    portCache = { at: now, byPort: new Map(listed.profiles.map((p) => [Number(new URL(p.cdpUrl).port), p.name])) };
  }
  return portCache.byPort.get(cdpPort) ?? null;
}

/** The route body: `{ cdpPort, lastSnapshotAt }` in, a verdict out, worded by `text` (`escalationText`). An unknown profile or a
 * harness without browser profiles, or a handoff record that cannot be read, allows the call (this check only ever adds a refusal) and says it did not look:
 * `verified: false`. Nothing reads that for a mutating call; the browser shim's frame check treats it as "no
 * frame", because a picture of a page is not a call that can be allowed in the dark. An `unattended` caller is also answered
 * about passwords, from `secretHolds` (the secret store's open holds): `passwordChecked: true` says they were looked at, and
 * the read mode reads nothing without it. */
export async function browserControl({ payload, profiles, now = Date.now(), text = escalationText("en"), secretHolds = null }) {
  const cdpPort = Number(payload?.cdpPort);
  if (!Number.isInteger(cdpPort)) return { allowed: true, verified: false };
  const last = Number(payload?.lastSnapshotAt);
  const profile = await profileForCdpPort(profiles, cdpPort, now);
  if (!profile) return { allowed: true, verified: false };
  const { record, readable } = readHandoffRecord(profile);
  // A record that exists and cannot be read may be an open handoff: the call is not objected to (this check only adds refusals), but the answer says it did not look.
  if (!readable) return { allowed: true, verified: false };
  const verdict = controlVerdict({ record, lastSnapshotAt: Number.isFinite(last) ? last : null, mutating: payload?.mutating !== false, text });
  if (payload?.unattended !== true || !verdict.allowed || !secretHolds) return verdict;
  if (secretHolds().some((hold) => hold.profile === profile)) {
    return { allowed: false, code: "PASSWORD_ASKED", reason: "the person is being asked for a password on this profile" };
  }
  return { ...verdict, passwordChecked: true };
}
