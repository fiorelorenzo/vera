// The services whose image migrates the data it keeps when it starts, and what an update does about it. Pure: no Docker, no files.
//
// OpenWA migrates `main.sqlite` at boot and refuses a file a newer release migrated; Hindsight migrates its Postgres schema when it starts. Putting the previous image back
// does not undo either, so an update that replaces one of these images copies the service's volume aside before the new image first starts (`data` step) and puts it back when
// the update is undone. A rollback later on has no such copy (what the service kept since then would be lost with it), so it refuses before it touches anything.
import { parse as parseYaml } from "yaml";

/**
 * `container` and `mount` are what `compose.yml` says for the service (a test reads the file and checks them, so a change there cannot leave this stale).
 * @type {readonly { service: string, container: string, mount: string, what: string }[]}
 */
export const DATA_COMPONENTS = Object.freeze([
  { service: "openwa", container: "vera-openwa", mount: "/app/data", what: "OpenWA's data (its main.sqlite and the WhatsApp logins)" },
  { service: "hindsight", container: "vera-hindsight", mount: "/home/hindsight/.pg0", what: "Hindsight's database (the memory)" },
]);

/** The image each service of a compose file names, by service. A file that does not parse names none. @param {string | null} text */
export function composeImages(text) {
  let services;
  try {
    services = text ? parseYaml(text)?.services : null;
  } catch {
    return {};
  }
  const out = {};
  for (const [name, def] of Object.entries(services ?? {})) if (typeof def?.image === "string") out[name] = def.image;
  return out;
}

/**
 * The components both compose files run, on a different image each: the ones whose data the move from `fromText` to `toText` may migrate. A service only one of them has is not
 * one: its volume stays as it is and nothing starts on it.
 * @param {string | null} fromText @param {string | null} toText
 * @returns {{ service: string, container: string, mount: string, what: string, from: string, to: string }[]}
 */
export function changedComponents(fromText, toText) {
  const from = composeImages(fromText);
  const to = composeImages(toText);
  return DATA_COMPONENTS.filter((c) => from[c.service] && to[c.service] && from[c.service] !== to[c.service]).map((c) => ({ ...c, from: from[c.service], to: to[c.service] }));
}

/** What a person is told about an image: the tag without the registry and digest (`openwa:0.34.0`). */
export const imageLabel = (ref) => String(ref).replace(/@sha256:[0-9a-f]+$/, "").replace(/^.*\//, "");

/**
 * Why a rollback to the release whose compose file is `toText` is refused, or null: the release it leaves moved a component's image, and the data moved with it, or it moved Hindsight's
 * embedding model (`reembedded`, from its record) and the vectors in the database are the new model's, which the release it goes back to would query with the old one.
 */
export function rollbackRefusal(fromText, toText, { leaving, reembedded = false }) {
  const changed = changedComponents(toText, fromText);
  const release = leaving ? `release ${leaving}` : "the release that runs now";
  if (reembedded && !changed.length) {
    return (
      `this cannot go back past ${release}: it moved Hindsight's embedding model and re-embedded every memory with it, and the earlier release asks the database with the old one, which would answer every recall with the wrong memories. ` +
      "A rollback keeps the data as it is and does not restore it; restore a backup taken before that update (docs/operate/running.md, \"Backup and restore\") to go back, or update to a newer release. Nothing was changed"
    );
  }
  if (!changed.length) return null;
  const moved = changed.map((c) => `${c.service} ${imageLabel(c.from)} to ${imageLabel(c.to)}`).join(", ");
  return (
    `this cannot go back past ${release}: it moved ${moved}, and the data ${changed.length > 1 ? "they keep was" : "it keeps was"} migrated by the newer image, which the earlier one does not read. ` +
    "A rollback keeps the data as it is and does not restore it; restore a backup taken before that update (docs/operate/running.md, \"Backup and restore\") to go back, or update to a newer release. Nothing was changed"
  );
}

/** The name of the copy an update makes of a volume. A volume name may hold letters, digits, `_`, `.` and `-`. */
export const snapshotVolume = (volume) => `${volume}.pre-update`;

export const COPY_LABEL = "com.vera.update-copy";

/**
 * `docker run` arguments that copy one volume's files into another, owners and modes as they were: root in a container with no network and only the capabilities `cp -a` needs, the
 * destination emptied first. Both are mounted by name, so it works wherever the engine keeps its volumes.
 */
export const copyVolumeArgs = (from, to, image) => [
  "run", "--rm", "--network", "none", "--user", "0", "--cap-drop", "ALL", "--cap-add", "CHOWN", "--cap-add", "DAC_OVERRIDE", "--cap-add", "DAC_READ_SEARCH", "--cap-add", "FOWNER",
  "--security-opt", "no-new-privileges:true", "-v", `${from}:/from:ro`, "-v", `${to}:/to`, "--entrypoint", "sh", image, "-c", "find /to -mindepth 1 -delete && cp -a /from/. /to/",
];
