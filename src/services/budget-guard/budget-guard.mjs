#!/usr/bin/env node
// Measures every provider's limit windows on a timer, logs the verdict and tells the administrators once per window when one gets
// close. Never touches `vera-librechat` (or any other container): it used to pause/resume it when the shared
// window got close to the wall, but the owner's call on 2026-09-22 is that the
// Vera must never go offline for real users as a side effect of coding-agent usage on the
// same subscription. If you are reading this because Vera "should" pause again: it is
// a deliberate removal, not an oversight, ask before wiring it back. An alert is a notification, never a limit.
//
// This file is the policy over what the readers return (compare against a ceiling, log), plus writing this box's own log of every run. A reading that
// could not happen at all is logged `unmeasured` with the reason and skipped.
//
// The run reads (`../../providers/usage-windows.mjs` has the shapes and the once-per-window rule) every account
// of the subscription proxy (each person's own Claude and ChatGPT plans, asked of the provider by the proxy, one reading per account),
// and `spend.perUser` as used / allowance over its interval from the ledger. An alert about an account goes to the account's owner;
// the allowance goes to the administrators. The readings are kept for the head (`usage-windows.json` in the push
// directory the head mounts, `GET /api/tenant/usage/windows`) and the alerts already sent in `alerts.json` beside the log, so a
// second reading in the same window sends nothing. Thresholds are `spend.alerts` (80% and 95% by default).
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readAccounts, readSpend } from "../../providers/spend-ledger.mjs";
import { notificationsIn } from "../notify/notifications.mjs";
import { defaultStateDir } from "../../secrets/browser-gate-key.mjs";
import { clientsDir, subscriptionProxyPort } from "../../tenant/install.mjs";
import { usagePath } from "../../shared/push-path.mjs";
import { usageTag } from "../../shared/push-tags.mjs";
import { credentialRootFor } from "../../render/render-env.mjs";
import { createProxyClient, createRenewalCheck, ownerOfNote, poolOfNote, readManagementKey } from "../../providers/subscription-proxy.mjs";
import { grantApplies } from "../../providers/model-access.mjs";
import { loadTenant } from "../../tenant/tenant.mjs";
import { tenantDir, tenantId as servedTenantId } from "../../tenant/tenant-dir.mjs";
import { adminRecipients, alertsOf, budgetReadings, budgetWindow, peopleOf, planAlerts, recipientsOf, subscriptionProviderId, subscriptionReading } from "../../providers/usage-windows.mjs";

// The state dir is read fresh on every call, not cached at import, so a test can
// override it (`XDG_STATE_HOME`) without having to reimport this module.
function stateDir() {
  return process.env.XDG_STATE_HOME ? join(process.env.XDG_STATE_HOME, "vera-budget") : join(homedir(), ".local", "state", "vera-budget");
}

function log(line) {
  const dir = stateDir();
  mkdirSync(dir, { recursive: true });
  appendFileSync(join(dir, "log"), `${line}\n`);
  console.log(line);
}

function writeJson(file, value) {
  mkdirSync(resolve(file, ".."), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(value));
  renameSync(temp, file);
}

function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

/** The served tenant, or null when none is configured or it cannot be read: the guard then measures nothing. */
function loadServedTenant() {
  try {
    return loadTenant(tenantDir());
  } catch {
    return null;
  }
}

/** The directory the head mounts to read what the host leaves it (`VERA_PUSH_STATE`, as the push sender resolves it). */
const headDir = (tenant) => process.env.VERA_PUSH_STATE ?? join(defaultStateDir(tenant.id ?? servedTenantId()), "push");

/**
 * Every account of the subscription proxy (the people's own Claude and ChatGPT plans) as one reading each, owner and all. The proxy asks the
 * provider with the account's own token, so none is read or logged here. An account that cannot be measured is logged `unmeasured` and
 * skipped; an account nobody owns is not measured at all (no turn spends it and nobody could be told).
 */
async function readSubscriptions(tenant, deps, stamp) {
  const none = { readings: [], client: null, accounts: [] };
  if (!tenant.features?.subscriptionProxy) return none;
  const managementKey = readManagementKey(credentialRootFor(tenant, clientsDir()));
  if (!managementKey) {
    log(`${stamp} unmeasured subscription: the proxy's management key is not set up on this box`);
    return none;
  }
  const client = createProxyClient({ port: subscriptionProxyPort(), managementKey, fetch: deps.fetch });
  let accounts;
  try {
    accounts = await client.accounts();
  } catch (err) {
    log(`${stamp} unmeasured subscription ${err.message}`);
    return none;
  }
  const readings = [];
  for (const account of accounts) {
    const owner = ownerOfNote(account.note);
    if (owner === null) continue;
    const who = owner.email ?? owner.id;
    try {
      const windows = await client.windows(account);
      readings.push(subscriptionReading({ providerId: subscriptionProviderId(tenant, account.service), service: account.service, owner, accountId: account.name, accountLabel: account.label ?? account.email ?? account.name, windows }));
      log(`${stamp} subscription ${account.service} who=${who} account=${account.label ?? account.email ?? account.name} ${windows.map((w) => `${w.id}=${w.utilization.toFixed(3)}`).join(" ") || "no limit reported"}`);
    } catch (err) {
      log(`${stamp} unmeasured subscription ${account.service} who=${who} account=${account.label ?? account.email ?? account.name} ${err.message}`);
    }
  }
  return { readings, client, accounts, listed: true };
}

/**
 * Forgets what was kept about accounts the proxy no longer holds (one a person removed, or an erased person's): the alerts already sent for them
 * and the sign-ins already told. Only after the proxy listed its accounts.
 */
function forgetGoneAccounts({ accounts }) {
  const held = new Set(accounts.map((account) => account.name));
  for (const [name, gone] of [["sign-ins.json", (key) => !held.has(key)], ["alerts.json", (key) => key.split("|").length === 4 && !held.has(key.split("|")[2])]]) {
    const file = join(stateDir(), name);
    const kept = readJson(file, {});
    const dropped = Object.keys(kept).filter(gone);
    if (dropped.length === 0) continue;
    for (const key of dropped) delete kept[key];
    writeJson(file, kept);
  }
}

// Not from `erasure/route.mjs`, which reads the identity key: this guard is not given it.
const ACCOUNT_ID = /^[0-9a-f]{24}$/;

/** The account an alert's key is about (`planAlerts`). */
const accountOfKey = (key) => key.split("|")[1];

/**
 * Which of these accounts the head no longer has (a person erased, `../../erasure`): their readings are dropped, a plan's whose note still names
 * them included, and so are the alerts sent about them. None while the head's accounts cannot be read.
 */
async function goneAccounts(ids, deps, stamp) {
  const asked = [...new Set(ids.filter((id) => ACCOUNT_ID.test(id)))];
  if (asked.length === 0) return new Set();
  try {
    const there = new Set(await deps.accounts(asked));
    return new Set(asked.filter((id) => !there.has(id)));
  } catch (err) {
    log(`${stamp} what is kept of gone accounts stays for now: ${err.message}`);
    return new Set();
  }
}

/** Who is told an account needs a new sign-in: whoever signed it in, everyone it is given to, and the administrators. */
function signInRecipients(tenant, account, devices) {
  const pool = poolOfNote(account.note);
  const given = pool ? peopleOf(tenant, devices).filter((p) => p.email && pool.grants.some((grant) => grantApplies(tenant, p.email, grant.who))) : [];
  return [...new Set([ownerOfNote(account.note)?.id, ...given.map((p) => p.userId), ...adminRecipients(tenant, devices)].filter(Boolean))];
}

/** One notification for each account whose renewal is refused for good, once per sign-in: its last renewal names the sign-in, so a new one is told of again. */
async function warnRefused(tenant, { client, accounts }, deps, stamp) {
  const file = join(stateDir(), "sign-ins.json");
  const told = readJson(file, {});
  for (const account of accounts) {
    const signIn = account.lastRefresh ?? "unknown";
    if (told[account.name] === signIn || !(await deps.renewalRefused(client, account))) continue;
    const label = account.label ?? account.email ?? account.name;
    const payload = {
      ...notificationsIn(tenant.locale?.default).signIn({ service: serviceName(tenant, account.service, subscriptionProviderId(tenant, account.service)) }),
      path: usagePath(),
      tag: usageTag(`signin-${account.name.replace(/[^A-Za-z0-9_.:-]/g, "_")}`.slice(0, 60), "renewal", 0),
    };
    try {
      const recipients = signInRecipients(tenant, account, await deps.devices());
      if (recipients.length === 0) throw new Error("nobody with a known user id to tell");
      for (const userId of recipients) await deps.push(payload, { userId, tenant });
      told[account.name] = signIn;
      writeJson(file, told);
      log(`${stamp} sign-in needed ${account.service} account=${label}`);
    } catch (err) {
      log(`${stamp} sign-in needed ${account.service} account=${label} not sent: ${err.message}`);
    }
  }
}

/** `spend.perUser` as used / allowance over the current interval, per person who spent. */
async function readBudget(tenant, deps, stamp, now) {
  if (!tenant.spend?.perUser) return [];
  const { start, end } = budgetWindow(tenant.spend.perUser.interval, now);
  try {
    const spentByUser = await deps.spend({ from: start, to: end });
    const readings = budgetReadings({ spend: tenant.spend, spentByUser, people: peopleOf(tenant, await deps.devices()), now });
    for (const r of readings) log(`${stamp} budget who=${r.who ?? r.userId} used=${r.limits[0].usedFraction.toFixed(3)} resets=${r.limits[0].resetsAt}`);
    return readings;
  } catch (err) {
    log(`${stamp} unmeasured budget ${err.message}`);
    return [];
  }
}

/** The name a person knows an account's service by. */
const serviceName = (tenant, service, providerId) => ({ claude: "Claude", codex: "ChatGPT" })[service] ?? tenant.models.providers.find((p) => p.id === providerId)?.label ?? providerId;

/** The words of one alert, in the tenant's language. */
function alertMessage(tenant, { reading, limit, threshold }, now) {
  const spend = reading.providerId === "spend";
  const words = notificationsIn(tenant.locale?.default).usage({
    name: spend ? null : serviceName(tenant, reading.service, reading.providerId),
    percent: Math.round(threshold * 100),
    window: limit.id,
    resetsAt: limit.resetsAt,
    // Spend is told to the administrators, so it says whose; an account's window goes to the person it belongs to.
    who: spend ? reading.who?.split("@")[0] : null,
    now,
    timeZone: tenant.locale?.timezone,
  });
  return { ...words, path: usagePath(), tag: usageTag(reading.accountId ? `${reading.providerId}-${reading.accountId.replace(/[^A-Za-z0-9_.:-]/g, "_").slice(0, 60)}` : reading.providerId, limit.id, Math.round(threshold * 100)) };
}

/** The people with a device here: how an alert finds somebody `inbox.senders` does not name. */
async function defaultDevices() {
  const { devicePeople } = await import("../notify/librechat-say.mjs");
  return devicePeople();
}

async function defaultPush(payload, opts) {
  const { pushToEveryDevice } = await import("../notify/librechat-say.mjs");
  return pushToEveryDevice(payload, opts);
}

/**
 * One measurement. `deps` are the test seams: `tenant` (the served tenant, or null for none), `fetch` (the subscription proxy's), `spend`
 * (the ledger), `accounts` (which of some account ids the head still has), `push` (`pushToEveryDevice`), `devices` (`devicePeople`), `now`, `renewalRefused`.
 */
export async function run(deps = {}) {
  /* The head's database is read as the served tenant's. */
  const spend = (period) => readSpend(period, { tenantId: d.tenant?.id });
  const accounts = (ids) => readAccounts(ids, { tenantId: d.tenant?.id });
  const d = { tenant: undefined, fetch, spend, accounts, push: defaultPush, devices: defaultDevices, now: () => Date.now(), ...deps };
  d.renewalRefused ??= createRenewalCheck({ now: d.now });
  const now = d.now();
  const stamp = new Date(now).toISOString();
  const tenant = d.tenant === undefined ? loadServedTenant() : d.tenant;
  d.tenant = tenant;

  if (!tenant) return;
  const plans = await readSubscriptions(tenant, d, stamp);
  if (plans.listed) forgetGoneAccounts(plans);
  await warnRefused(tenant, plans, d, stamp);
  const measured = [...plans.readings, ...(await readBudget(tenant, d, stamp, now))];
  const stateFile = join(stateDir(), "alerts.json");
  const sent = readJson(stateFile, {});
  const gone = await goneAccounts([...measured.map((reading) => reading.userId), ...Object.keys(sent).map(accountOfKey)], d, stamp);
  const readings = measured.filter((reading) => !gone.has(reading.userId));

  const kept = { at: stamp, alerts: alertsOf(tenant), readings };
  writeJson(join(stateDir(), "windows.json"), kept);
  try {
    writeJson(join(headDir(tenant), "usage-windows.json"), kept);
  } catch (err) {
    log(`${stamp} the head's directory could not be written: ${err.message}`);
  }

  const priorState = Object.fromEntries(Object.entries(sent).filter(([key]) => !gone.has(accountOfKey(key))));
  const { alerts, state } = planAlerts({ readings, state: priorState, thresholds: alertsOf(tenant) });
  const delivered = { ...state };
  // Only the last threshold is told (95% unless the installation says otherwise): an earlier one stops nothing. All are recorded above.
  const told = Math.max(...alertsOf(tenant));
  for (const alert of alerts.filter((each) => each.threshold >= told)) {
    const payload = alertMessage(tenant, alert, now);
    try {
      const recipients = recipientsOf(tenant, alert.reading, await d.devices());
      if (recipients.length === 0) throw new Error(alert.reading.kind === "subscription" ? "the account has no owner to tell" : "no administrator with a known user id to tell");
      for (const userId of recipients) await d.push(payload, userId ? { userId, tenant } : { tenant });
      log(`${stamp} alert ${alert.key} threshold=${alert.threshold} used=${alert.limit.usedFraction.toFixed(3)}`);
    } catch (err) {
      // Not remembered: the next run tries again. A window is never marked told when nobody could be.
      log(`${stamp} alert ${alert.key} not sent: ${err.message}`);
      const before = priorState[alert.key];
      if (before) delivered[alert.key] = before;
      else delete delivered[alert.key];
    }
  }
  writeJson(stateFile, delivered);
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  run().catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}
