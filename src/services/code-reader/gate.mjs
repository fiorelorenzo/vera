// How much runs at once, so that one caller in a loop cannot take the service from everybody: at most `running` at a time, `perKey` of them
// for one key, and a bounded queue behind them, past which a request is refused at once.
import { CodeReaderError } from "./errors.mjs";

export function createGate({ running, perKey = running, waiting, waitingPerKey = waiting }) {
  const active = new Map();
  const queue = [];
  let total = 0;
  const fits = (key) => total < running && (active.get(key) ?? 0) < perKey;
  const start = (key) => {
    total += 1;
    active.set(key, (active.get(key) ?? 0) + 1);
  };
  function end(key) {
    total -= 1;
    const left = active.get(key) - 1;
    if (left) active.set(key, left);
    else active.delete(key);
    const next = queue.findIndex((each) => fits(each.key));
    if (next === -1) return;
    const [each] = queue.splice(next, 1);
    start(each.key);
    each.go();
  }

  return async function run(key, fn) {
    if (fits(key)) start(key);
    else {
      if (queue.length >= waiting || queue.filter((each) => each.key === key).length >= waitingPerKey) throw new CodeReaderError("busy", "too much is being read at once: try again shortly");
      await new Promise((go) => queue.push({ key, go }));
    }
    try {
      return await fn();
    } finally {
      end(key);
    }
  };
}
