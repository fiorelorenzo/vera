// LOR-520: `assistant doctor` row for screen handoffs still holding the box's one slot. An open
// handoff is a live, exposed browser: one that outlives its deadline or its owner is a finding.
// Read from the escalation service's `/health` (`openHandoffs`), the same door
// `checkEscalationGates` uses, so the CLI imports nothing from `src/services/escalation`.
// `fetchFn` is injectable, same shape as `checkEscalationGates`.
export async function checkOpenHandoffs(tenant, fetchFn = fetch, port = Number(process.env.ESCALATION_PORT) || 8321, now = Date.now()) {
  const name = "open-handoffs";
  if (!tenant.features.escalation) return { name, status: "skipped", reason: "features.escalation is off" };
  let body;
  try {
    const res = await fetchFn(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) return { name, status: "fail", reason: `health answered ${res.status}` };
    body = await res.json();
  } catch (e) {
    return { name, status: "fail", reason: `escalation service unreachable: ${e.message}` };
  }
  // LOR-519: the control route allows a call through when its own check throws. That stays red
  // until a check has SUCCEEDED after the last failure: the absence of recent browser traffic
  // says nothing about whether a permanent fault (an unreadable registry) is still there.
  const f = body.browserControlFailures;
  if (f?.last?.at && !(f.lastOkAt && Date.parse(f.lastOkAt) >= Date.parse(f.last.at))) {
    return { name, status: "fail", reason: `the browser control check failed ${f.recent ?? f.count} time(s) in the last hour (${f.count} since start) and has not succeeded since ${f.last.at}: ${f.last.error}` };
  }
  const open = body.openHandoffs ?? [];
  if (open.length === 0) return { name, status: "pass" };
  const overdue = open.filter((h) => now > Date.parse(h.deadline));
  const listing = open.map((h) => `${h.profile} (${h.requestedBy}, since ${h.requestedAt}, deadline ${h.deadline})`).join("; ");
  if (overdue.length > 0) return { name, status: "fail", reason: `${overdue.length} handoff(s) past their deadline and still open: ${listing}` };
  return { name, status: "pass", reason: `${open.length} open: ${listing}` };
}
