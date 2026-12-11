// How long a run took, in the one form every surface writes it: `35 s`, `4 min`, `1 h 12 min`. The units read the same in English and
// Italian, so there is no locale. The head's tasks panel formats the same way (`taskModel.ts`'s `formatElapsed`, same cases in both
// specs): the panel and the chat note of a finished run must never disagree about a run's length.

/** @param {number} ms never negative: a clock a little ahead of the other reads as zero. */
export function formatElapsed(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  if (total < 60) return `${total} s`;
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}
