/**
 * TENANT-ONLY: a second head for `own-agents.spec.ts`, on the first one's database. Its environment (`VERA_OWN_AGENTS` on,
 * its own port) is the config's; playwright starts it after the first head has written where the database is.
 */
const fs = require('fs');

const { MONGO_URI } = JSON.parse(fs.readFileSync(process.env.E2E_RUNTIME_ENV_PATH, 'utf8'));
process.env.MONGO_URI = MONGO_URI;
process.env.E2E_USE_MEMORY_MONGO = 'false';

require('./start-server').startServer();
