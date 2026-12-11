// Release versions as the pins write them: dotted numbers (`19.4.1`, `158.0.8127.36`, `2026.11.2`). A candidate with a prerelease suffix (`0.39.0-rc1`) is never a release
// here, so it can never be proposed.

const RELEASE = /^\d+(?:\.\d+)*$/;

/** Negative, zero or positive as `a` is older than, the same as or newer than `b`; a missing part counts as 0. */
export function compareVersions(a, b) {
  const x = String(a).split(".").map(Number);
  const y = String(b).split(".").map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** Whether `version` is a release and, when the tool is held to a line, one of it (`pattern`, a regular expression source: `^9\.` keeps pnpm on 9). */
export function isCandidate(version, pattern) {
  return RELEASE.test(version) && (!pattern || new RegExp(pattern).test(version));
}

/** The newest candidate of `versions`, or null. */
export function newest(versions, pattern) {
  let best = null;
  for (const v of versions) if (isCandidate(v, pattern) && (best === null || compareVersions(v, best) > 0)) best = v;
  return best;
}
