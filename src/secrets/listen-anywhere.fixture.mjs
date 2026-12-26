// Preloaded into a service a test starts: every TCP port it would listen on is one the kernel picks, so the test never meets what else runs on the
// machine, and the port taken is printed for it.
import { Server } from "node:net";

const listen = Server.prototype.listen;
Server.prototype.listen = function (...args) {
  if (typeof args[0] === "number") args[0] = 0;
  else if (typeof args[0]?.port === "number") args[0] = { ...args[0], port: 0 };
  else return listen.apply(this, args);
  this.once("listening", () => process.stderr.write(`@@port:${this.address().port}\n`));
  return listen.apply(this, args);
};
