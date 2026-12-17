import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { BACKUP_LABEL, PROJECT_LABEL, VOLUME_LABEL, backupVolume, composeVolumes, compareVolumesArgs, dropBackups, finishInterrupted, labelVolumes } from "./volume-labels.mjs";

const IMAGE = "r/vera-services@sha256:" + "b".repeat(64);
const PROJECT_LABELS = (key) => ({ [PROJECT_LABEL]: "vera", [VOLUME_LABEL]: key });
const VOLUMES = [{ key: "openwa-data", name: "vera_openwa-data" }, { key: "telegram-data", name: "vera_telegram-data" }];

/**
 * An engine in memory: volumes with their labels and what they hold (a string), containers with what they mount, and every call in order. `fail(args)` returns a stderr to refuse a call with,
 * `corrupt(args)` says a copy lands wrong. A volume in use by any container, stopped or not, cannot be removed, as the engine says.
 */
function engine({ fail = () => null, corrupt = () => false, space = { usedKb: 1000, availKb: 10_000_000 } } = {}) {
  const volumes = new Map();
  const containers = new Map();
  const calls = [];
  const journal = { volumes: {} };
  const out = (stdout = "") => ({ code: 0, stdout, stderr: "" });
  const err = (stderr, code = 1) => ({ code, stdout: "", stderr });
  const docker = async (args) => {
    const line = args.join(" ");
    calls.push(line);
    const refused = fail(args, line);
    if (refused) return err(refused);
    if (args[0] === "volume" && args[1] === "inspect") {
      const v = volumes.get(args.at(-1));
      return v ? out(JSON.stringify(v.labels)) : err(`Error response from daemon: get ${args.at(-1)}: no such volume`);
    }
    if (args[0] === "ps") {
      const name = args[args.indexOf("--filter") + 1].replace("volume=", "");
      return out([...containers.values()].filter((c) => c.mounts.includes(name)).map((c) => `${c.name}\t${c.state}\t${c.project}\t${c.service}`).join("\n"));
    }
    if (args[0] === "stop") {
      for (const n of args.slice(3)) containers.get(n).state = "exited";
      return out();
    }
    if (args[0] === "rm") {
      const names = args.filter((a) => a !== "rm" && a !== "-f");
      for (const n of names) containers.delete(n);
      return out();
    }
    if (args[0] === "volume" && args[1] === "create") {
      const labels = {};
      for (let i = 2; i < args.length; i++) if (args[i] === "--label") { const [k, ...v] = args[i + 1].split("="); labels[k] = v.join("="); }
      const name = args.at(-1);
      if (!volumes.has(name)) volumes.set(name, { labels, data: "" });
      return out(name);
    }
    if (args[0] === "volume" && args[1] === "rm") {
      const name = args.at(-1);
      if ([...containers.values()].some((c) => c.mounts.includes(name))) return err(`Error response from daemon: remove ${name}: volume is in use`);
      volumes.delete(name);
      return out();
    }
    if (args[0] === "run" && line.endsWith("cp -a /from/. /to/")) {
      const from = /-v ([^ ]+):\/from:ro/.exec(line)[1];
      const to = /-v ([^ ]+):\/to /.exec(line)[1];
      volumes.get(to).data = corrupt(args) ? `${volumes.get(from).data} (torn)` : volumes.get(from).data;
      return out();
    }
    if (args[0] === "run" && line.includes("cmp /tmp/a /tmp/b")) {
      const [a, b] = [...line.matchAll(/-v ([^ ]+):\/[ab]:ro/g)].map((m) => volumes.get(m[1]).data);
      return a === b ? out() : err("/tmp/a /tmp/b differ: char 3, line 1", 3);
    }
    if (args[0] === "run" && line.includes("du -sk /v")) return out(`${space.usedKb}\t/v\nFilesystem 1024-blocks Used Available Capacity Mounted on\n/dev/vda4 1 1 ${space.availKb} 1% /v`);
    throw new Error(`the engine was not asked for this: ${line}`);
  };
  return {
    volumes, containers, calls, docker,
    journal: { read: () => structuredClone(journal), write: (v) => { journal.volumes = structuredClone(v.volumes); } },
    journalNow: () => journal.volumes,
    volume: (name, data, labels = null) => volumes.set(name, { labels: labels ?? {}, data }),
    container: (name, service, mounts, { running = true, state = running ? "running" : "exited", project = "vera" } = {}) => containers.set(name, { name, service, mounts, state, project }),
  };
}

/** The live installation as the card describes it: both login volumes made by hand (no labels), the three containers that mount them, one labelled volume beside them. */
function live(options) {
  const e = engine(options);
  e.volume("vera_openwa-data", "whatsapp session");
  e.volume("vera_telegram-data", "telegram sessions");
  e.volume("vera_hindsight-data", "memory", PROJECT_LABELS("hindsight-data"));
  e.container("vera-openwa", "openwa", ["vera_openwa-data"]);
  e.container("vera-telegram-mcp", "telegram-mcp", ["vera_telegram-data"]);
  e.container("vera-telegram-login", "telegram-login", ["vera_telegram-data"]);
  return e;
}
const args = (e, extra = {}) => ({ docker: e.docker, project: "vera", volumes: VOLUMES, image: IMAGE, restartable: ["openwa", "telegram-mcp", "telegram-login"], journal: e.journal, ...extra });
const at = (calls, re, from = 0) => calls.findIndex((c, i) => i >= from && re.test(c));

test("the volumes made by hand are made again with the labels compose gives, holding what they held, and the containers that mounted them are the only thing removed", async () => {
  const e = live();
  const done = await labelVolumes(args(e, { volumes: [...VOLUMES, { key: "hindsight-data", name: "vera_hindsight-data" }] }));
  assert.deepEqual(done.repaired, ["vera_openwa-data", "vera_telegram-data"]);
  assert.deepEqual(done.removed.sort(), ["vera-openwa", "vera-telegram-login", "vera-telegram-mcp"]);
  for (const [name, data, key] of [["vera_openwa-data", "whatsapp session", "openwa-data"], ["vera_telegram-data", "telegram sessions", "telegram-data"]]) {
    assert.deepEqual(e.volumes.get(name), { labels: PROJECT_LABELS(key), data }, `${name} carries exactly the labels of a volume compose made, and its data`);
    assert.equal(e.volumes.get(backupVolume(name)).data, data, "the copy is kept");
    assert.equal(e.volumes.get(backupVolume(name)).labels[BACKUP_LABEL], name);
  }
  assert.deepEqual(e.volumes.get("vera_hindsight-data"), { labels: PROJECT_LABELS("hindsight-data"), data: "memory" }, "a volume that has the labels is not touched");
  assert.deepEqual(e.calls.filter((c) => /hindsight/.test(c)), ["volume inspect --format {{json .Labels}} vera_hindsight-data"], "it is only read");
});

test("the volume is removed only after its copy was made and compared with it, and nothing is stopped for a volume that needs nothing", async () => {
  const e = live();
  await labelVolumes(args(e));
  const c = e.calls;
  const stop = at(c, /^stop -t 120 vera-openwa$/);
  const created = at(c, /^volume create --label com\.vera\.volume-backup=vera_openwa-data -- vera_openwa-data\.unlabelled$/);
  const copy = at(c, /^run .*-v vera_openwa-data:\/from:ro -v vera_openwa-data\.unlabelled:\/to /);
  const compared = at(c, /^run .*-v vera_openwa-data:\/a:ro -v vera_openwa-data\.unlabelled:\/b:ro /);
  const removeContainer = at(c, /^rm -f vera-openwa$/);
  const removeVolume = at(c, /^volume rm vera_openwa-data$/);
  const made = at(c, /^volume create --label com\.docker\.compose\.project=vera --label com\.docker\.compose\.volume=openwa-data -- vera_openwa-data$/);
  const back = at(c, /^run .*-v vera_openwa-data\.unlabelled:\/from:ro -v vera_openwa-data:\/to /);
  const checked = at(c, /^run .*-v vera_openwa-data\.unlabelled:\/a:ro -v vera_openwa-data:\/b:ro /);
  assert.ok([stop, created, copy, compared, removeContainer, removeVolume, made, back, checked].every((i) => i >= 0), JSON.stringify(c));
  assert.ok(stop < created && created < copy && copy < compared && compared < removeContainer && removeContainer < removeVolume && removeVolume < made && made < back && back < checked);
  assert.match(c[copy], /--network none .*--user 0 .*--entrypoint sh r\/vera-services@sha256:b{64} /, "by the release's services image, as root with no network");
  assert.ok(c[compared].includes(":/a:ro") && c[compared].includes(":/b:ro"), "the comparison mounts both read-only");
  assert.equal(c.filter((l) => /^stop /.test(l)).length, 2, "one stop for OpenWA, one for both Telegram containers");
  assert.ok(at(c, /^stop -t 120 vera-telegram-mcp vera-telegram-login$/) > 0);
});

test("a volume already made again, or one that does not exist yet, is left alone, so the update can be run again", async () => {
  const e = live();
  await labelVolumes(args(e));
  const before = e.calls.length;
  const again = await labelVolumes(args(e));
  assert.deepEqual(again, { repaired: [], removed: [] });
  assert.ok(e.calls.slice(before).every((c) => /^volume inspect /.test(c)), "the second run only reads");
  await dropBackups({ docker: e.docker, journal: e.journal });
  assert.deepEqual(e.journalNow(), {});
  assert.equal(e.volumes.has("vera_openwa-data.unlabelled"), false, "the copies go once the update stayed");
  assert.equal(e.volumes.get("vera_openwa-data").data, "whatsapp session");
  const fresh = engine();
  assert.deepEqual(await labelVolumes(args(fresh)), { repaired: [], removed: [] }, "compose makes a volume that is not there with its labels");
  assert.equal(fresh.calls.filter((c) => !/^volume inspect/.test(c)).length, 0);
});

test("a copy that cannot be made leaves the volume and its containers as they were, removes the half copy and says why", async () => {
  const e = live({ fail: (a, line) => (/cp -a/.test(line) && /vera_openwa-data:\/from/.test(line) ? "cp: no space left on device" : null) });
  await assert.rejects(() => labelVolumes(args(e)), /copying vera_openwa-data to vera_openwa-data\.unlabelled failed \(exit 1\): cp: no space left on device/);
  assert.deepEqual(e.volumes.get("vera_openwa-data"), { labels: {}, data: "whatsapp session" });
  assert.equal(e.volumes.has("vera_openwa-data.unlabelled"), false, "the half copy is removed");
  assert.deepEqual(e.journalNow(), {}, "nothing is left to finish");
  assert.equal(e.containers.size, 3, "no container was removed");
  assert.equal(e.calls.filter((c) => /^volume rm vera_openwa-data$/.test(c)).length, 0);
});

test("a copy that does not match the volume stops the update before the volume is removed", async () => {
  const e = live({ corrupt: (a) => a.includes("vera_telegram-data.unlabelled:/to") });
  await assert.rejects(() => labelVolumes(args(e)), /the copy vera_telegram-data\.unlabelled does not match what it was copied from/);
  assert.equal(e.volumes.get("vera_telegram-data").data, "telegram sessions");
  assert.equal(e.calls.some((c) => /^volume rm vera_telegram-data$/.test(c)), false);
  assert.equal(e.containers.has("vera-telegram-mcp"), true);
  assert.equal(e.volumes.has("vera_telegram-data.unlabelled"), false);
});

test("an update that dies while the data is put back finishes it from the copy, before any service starts on the volume", async () => {
  let refuse = true;
  const e = live({ corrupt: (a) => refuse && a.includes("vera_openwa-data:/to") });
  await assert.rejects(() => labelVolumes(args(e)), /vera_openwa-data does not match what it was copied from/);
  assert.equal(e.journalNow()["vera_openwa-data"].phase, "restoring");
  assert.deepEqual(e.volumes.get("vera_openwa-data").labels, PROJECT_LABELS("openwa-data"));
  assert.notEqual(e.volumes.get("vera_openwa-data").data, "whatsapp session", "the volume is half put back");
  assert.equal(e.volumes.get("vera_openwa-data.unlabelled").data, "whatsapp session", "the copy is whole");
  refuse = false;
  await finishInterrupted({ docker: e.docker, image: IMAGE, journal: e.journal });
  assert.equal(e.volumes.get("vera_openwa-data").data, "whatsapp session");
  assert.equal(e.journalNow()["vera_openwa-data"].phase, "restored");
  // The update, run again, does not start from the beginning.
  const again = await labelVolumes(args(e));
  assert.deepEqual(again.repaired, ["vera_telegram-data"] , "the volume that was not reached is made again, this one is done");
  assert.equal(e.volumes.get("vera_telegram-data").data, "telegram sessions");
});

test("an updater that died after the volume was removed, before it was made again, makes it from the copy when it is run again", async () => {
  let dead = true;
  const e = live({ fail: (a) => (dead && a[0] === "volume" && a[1] === "create" && a.includes("vera_openwa-data") && a.includes(`${PROJECT_LABEL}=vera`) ? "the daemon went away" : null) });
  await assert.rejects(() => labelVolumes(args(e)), /creating the volume vera_openwa-data with its labels failed/);
  assert.equal(e.volumes.has("vera_openwa-data"), false, "the volume is gone");
  assert.equal(e.volumes.get("vera_openwa-data.unlabelled").data, "whatsapp session", "its data is in the copy");
  dead = false;
  const done = await labelVolumes(args(e));
  assert.deepEqual(done.repaired.sort(), ["vera_openwa-data", "vera_telegram-data"]);
  assert.deepEqual(e.volumes.get("vera_openwa-data"), { labels: PROJECT_LABELS("openwa-data"), data: "whatsapp session" });
});

test("a container of another project, a running one the update does not start again, or a leftover copy refuses the whole step before anything is stopped", async () => {
  const foreign = live();
  foreign.container("other-app", "app", ["vera_telegram-data"], { project: "other" });
  await assert.rejects(() => labelVolumes(args(foreign)), /vera_telegram-data is mounted by other-app, which is not a container of the project vera/);
  assert.equal(foreign.calls.some((c) => /^(stop|rm|volume create|volume rm|run) /.test(c)), false, "refused before it changed anything");

  const stuck = live();
  await assert.rejects(() => labelVolumes(args(stuck, { restartable: ["telegram-mcp", "telegram-login"] })), /vera-openwa, a running container of openwa, which this update does not start again/);
  assert.equal(stuck.calls.some((c) => /^(stop|rm|volume create|volume rm|run) /.test(c)), false);

  const stale = live();
  stale.volume("vera_telegram-data.unlabelled", "something else");
  await assert.rejects(() => labelVolumes(args(stale)), /the volume vera_telegram-data\.unlabelled exists and this update did not make it/);
  assert.equal(stale.calls.some((c) => /^(stop|rm|volume create|volume rm|run) /.test(c)), false, "OpenWA, which came first, was not touched either");
  assert.equal(stale.volumes.get("vera_telegram-data.unlabelled").data, "something else");
});

test("a stopped container of a service the update does not start is removed with the rest, since nothing runs on it", async () => {
  const e = live();
  e.container("vera-old-login", "retired", ["vera_telegram-data"], { running: false });
  const done = await labelVolumes(args(e));
  assert.ok(done.removed.includes("vera-old-login"));
  assert.equal(e.volumes.get("vera_telegram-data").data, "telegram sessions");
});

test("a volume labelled for another project is refused, never made again", async () => {
  const e = engine();
  e.volume("vera_openwa-data", "x", { [PROJECT_LABEL]: "other" });
  await assert.rejects(() => labelVolumes(args(e, { volumes: [VOLUMES[0]] })), /labelled for the project other, not vera/);
});

test("the compose file's volumes are named as the engine names them, and an external one is not the project's", () => {
  const file = readFileSync(new URL("../../../deploy/compose/compose.yml", import.meta.url), "utf8");
  const { project, volumes } = composeVolumes(file);
  assert.equal(project, "vera");
  assert.ok(volumes.some((v) => v.key === "openwa-data" && v.name === "vera_openwa-data"));
  assert.ok(volumes.some((v) => v.key === "telegram-data" && v.name === "vera_telegram-data"));
  assert.deepEqual(composeVolumes("name: p\nvolumes:\n  a:\n  b:\n    external: true\n  c:\n    name: shared_c\n").volumes, [{ key: "a", name: "p_a" }, { key: "c", name: "shared_c" }]);
  assert.deepEqual(composeVolumes("volumes:\n  a:\n"), { project: null, volumes: [] }, "no project name, no way to say what is labelled");
  assert.deepEqual(composeVolumes("services: [not a map"), { project: null, volumes: [] });
});

test("the comparison reads both volumes read-only, as root with only the capability that reads every file, and fails on a difference", () => {
  const a = compareVolumesArgs("x", "y", "img");
  assert.ok(a.includes("x:/a:ro") && a.includes("y:/b:ro"));
  assert.deepEqual(a.slice(a.indexOf("--cap-drop"), a.indexOf("--cap-drop") + 4), ["--cap-drop", "ALL", "--cap-add", "DAC_READ_SEARCH"]);
  assert.match(a.at(-1), /sha256sum/);
  assert.match(a.at(-1), /cmp \/tmp\/a \/tmp\/b \|\| exit 3$/);
});

// ---- resuming a journal entry ---------------------------------------------------------------------------------
const mutating = (c) => /^(stop|rm|volume create|volume rm) /.test(c) || (/^run /.test(c) && /cp -a/.test(c));

test("an update that died after its copy was made, and whose services then ran on the original, makes the copy again from the original before anything is removed", async () => {
  let dead = true;
  const e = live({ fail: (a) => (dead && a[0] === "rm" && a.includes("vera-openwa") ? "the daemon went away" : null) });
  await assert.rejects(() => labelVolumes(args(e, { volumes: [VOLUMES[0]] })), /removing vera-openwa failed/);
  assert.equal(e.journalNow()["vera_openwa-data"].phase, "restoring");
  assert.deepEqual(e.volumes.get("vera_openwa-data").labels, {}, "the original is as it was");
  // The owner puts the services back and they write to the original.
  dead = false;
  e.volumes.get("vera_openwa-data").data = "whatsapp session with newer keys";
  e.container("vera-openwa", "openwa", ["vera_openwa-data"]);
  const before = e.calls.length;
  await labelVolumes(args(e, { volumes: [VOLUMES[0]] }));
  assert.deepEqual(e.volumes.get("vera_openwa-data"), { labels: PROJECT_LABELS("openwa-data"), data: "whatsapp session with newer keys" }, "what the services wrote is what the new volume holds");
  const c = e.calls.slice(before);
  const stopped = at(c, /^stop -t 120 vera-openwa$/);
  const differs = at(c, /^run .*-v vera_openwa-data:\/a:ro -v vera_openwa-data\.unlabelled:\/b:ro /);
  const copyAgain = at(c, /^run .*-v vera_openwa-data:\/from:ro -v vera_openwa-data\.unlabelled:\/to /);
  const removeVolume = at(c, /^volume rm vera_openwa-data$/);
  assert.ok(stopped >= 0 && stopped < differs && differs < copyAgain && copyAgain < removeVolume, "stopped, found different, copied again, and only then removed");
});

test("a copy that is gone is never put back: the volume is left as it is, on the update and on the recovery", async () => {
  const e = live({ corrupt: (a) => a.includes("vera_openwa-data:/to") });
  await assert.rejects(() => labelVolumes(args(e, { volumes: [VOLUMES[0]] })), /does not match/);
  assert.equal(e.journalNow()["vera_openwa-data"].phase, "restoring");
  e.volumes.delete("vera_openwa-data.unlabelled"); // pruned
  const before = e.calls.length;
  await assert.rejects(() => labelVolumes(args(e, { volumes: [VOLUMES[0]] })), /its copy vera_openwa-data\.unlabelled is gone/);
  await assert.rejects(() => finishInterrupted({ docker: e.docker, image: IMAGE, journal: e.journal }), /the copy vera_openwa-data\.unlabelled of vera_openwa-data is gone/);
  assert.equal(e.calls.slice(before).filter(mutating).length, 0, "no copy, no removal, no stop");
});

test("a volume put back over while services run on it stops them first, and a copy half put back is finished only with nothing mounted running", async () => {
  let torn = true;
  const e = live({ corrupt: (a) => torn && a.includes("vera_openwa-data:/to") });
  await assert.rejects(() => labelVolumes(args(e, { volumes: [VOLUMES[0]] })), /does not match/);
  // The services were made again by hand on the half volume.
  torn = false;
  e.container("vera-openwa", "openwa", ["vera_openwa-data"]);
  const before = e.calls.length;
  await finishInterrupted({ docker: e.docker, image: IMAGE, journal: e.journal });
  const c = e.calls.slice(before);
  const stopped = at(c, /^stop -t 120 vera-openwa$/);
  const back = at(c, /^run .*-v vera_openwa-data\.unlabelled:\/from:ro -v vera_openwa-data:\/to /);
  assert.ok(stopped >= 0 && stopped < back, "the container is stopped before the copy replaces what is in the volume");
  assert.equal(e.volumes.get("vera_openwa-data").data, "whatsapp session");
});

test("a recovery leaves a volume that is still the original alone, since the release put back starts on it", async () => {
  const e = live({ fail: (a) => (a[0] === "rm" && a.includes("vera-openwa") ? "the daemon went away" : null) });
  await assert.rejects(() => labelVolumes(args(e, { volumes: [VOLUMES[0]] })), /removing vera-openwa failed/);
  const before = e.calls.length;
  await finishInterrupted({ docker: e.docker, image: IMAGE, journal: e.journal });
  assert.equal(e.calls.slice(before).filter(mutating).length, 0);
  assert.equal(e.volumes.get("vera_openwa-data").data, "whatsapp session");
});

test("a comparison that cannot be made is an error and not a difference: the volume is not removed", async () => {
  const e = live({ fail: (a, line) => null });
  const docker = e.docker;
  e.docker = async (a) => (a[0] === "run" && a.join(" ").includes("cmp /tmp/a /tmp/b") ? { code: 2, stdout: "", stderr: "find: ./x: Permission denied" } : docker(a));
  await assert.rejects(() => labelVolumes(args(e, { volumes: [VOLUMES[0]] })), /comparing vera_openwa-data with vera_openwa-data\.unlabelled failed \(exit 2\)/);
  assert.equal(e.volumes.get("vera_openwa-data").data, "whatsapp session");
  assert.equal(e.calls.some((c) => /^volume rm vera_openwa-data$/.test(c)), false);
});

test("a paused or restarting container counts as running and is stopped for the copy", async () => {
  const e = live();
  e.container("vera-openwa", "openwa", ["vera_openwa-data"], { state: "paused" });
  await labelVolumes(args(e, { volumes: [VOLUMES[0]] }));
  assert.ok(at(e.calls, /^stop -t 120 vera-openwa$/) >= 0);
});

test("a volume that does not fit twice on the disk is refused before anything is stopped", async () => {
  const e = live({ space: { usedKb: 2_476_000, availKb: 2_000_000 } });
  await assert.rejects(() => labelVolumes(args(e)), /not enough room to copy vera_openwa-data and vera_telegram-data \(4836 MB to hold again, 1953 MB free/);
  assert.equal(e.calls.filter(mutating).length, 0);
  const roomy = live({ space: { usedKb: 2_476_000, availKb: 76_000_000 } });
  await labelVolumes(args(roomy));
});

test("what is compared is type, mode, owner, size, links and symlink targets, and a failing listing fails the comparison", () => {
  const script = compareVolumesArgs("x", "y", "img").at(-1);
  assert.match(script, /%F\|%a\|%u:%g\|%s\|%h\|%N/);
  assert.equal(/ \| LC_ALL=C sort/.test(script) || /\{\} \+ \| /.test(script), false, "no pipe after a find: its status would be the sort's");
  assert.match(script, /list \/a a \|\| exit 2; list \/b b \|\| exit 2; cmp \/tmp\/a \/tmp\/b \|\| exit 3$/);
});
