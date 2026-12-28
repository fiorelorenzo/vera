// The releases the update proof publishes when the first one is a published release: numbered after it, and high enough that every migration of this source runs.
import { MIGRATIONS } from "../../../src/install/update/migrations.mjs";
import { compareVersions } from "../../../src/install/update/release.mjs";

/** The release after `version`: its last number one higher (`1.0.0-rc.9` gives `1.0.0-rc.10`, `1.2.3` gives `1.2.4`). */
export const next = (version) => version.replace(/\d+$/, (last) => String(Number(last) + 1));

export function releasesAfter(version, migrations = MIGRATIONS) {
  const second = migrations.reduce((high, { since }) => (compareVersions(since, high) > 0 ? since : high), next(version));
  return { first: version, second, broken: next(second) };
}
