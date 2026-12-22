/**
 * What `mongodb-memory-server` is inside a spec (`moduleNameMapper` of the jest configs): the package itself, with one difference in `start`.
 * It asks the kernel for a free port, closes it, and only then starts `mongod` on it, so another process of the run can take the port in
 * between and the whole spec fails with `Port "n" already in use`. Here a server that lost that race is started again, on another port.
 * A spec that names its own port gets the package's behaviour.
 */
const mongo = require('mongodb-memory-server-core');

const MAX_STARTS = 4;
const { MongoMemoryServer } = mongo;

if (!MongoMemoryServer.prototype.startsAgainOnTakenPort) {
  const { start } = MongoMemoryServer.prototype;
  MongoMemoryServer.prototype.startsAgainOnTakenPort = true;
  MongoMemoryServer.prototype.start = async function startOnFreePort(forceSamePort) {
    const ownPort = forceSamePort === true || typeof this.opts?.instance?.port === 'number';
    for (let attempt = 1; ; attempt++) {
      try {
        return await start.call(this, forceSamePort);
      } catch (error) {
        if (ownPort || attempt === MAX_STARTS || !/already in use/.test(String(error?.message))) {
          throw error;
        }
      }
    }
  };
}

module.exports = mongo;
