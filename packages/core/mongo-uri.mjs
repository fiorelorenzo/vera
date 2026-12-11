// LOR-641: the address of the head's database for a process that reads it directly (the skills loop, the routine notifier, the usage report). On a devbox
// Mongo listens unauthenticated on loopback (`--noauth`) and the address is a constant. On the compose install Mongo authenticates, and the password is a
// credential file a service is given a copy of (`MONGO_PASSWORD_FILE`); it is read when the address is built, never kept in an environment variable of
// its own, so it is not in `/proc/<pid>/environ` of a service for a model to read.
import { readFileSync } from "node:fs";

export const DEFAULT_MONGO_URI = "mongodb://127.0.0.1:27018/LibreChat";
export const MONGO_USER = "assistant";

/** @param {NodeJS.ProcessEnv} [env] @returns {string} */
export function mongoUri(env = process.env) {
  const explicit = env.SKILLS_MONGO_URI ?? env.ASSISTANT_MONGO_URI;
  if (explicit) return explicit;
  const file = env.MONGO_PASSWORD_FILE;
  if (!file) return DEFAULT_MONGO_URI;
  const password = readFileSync(file, "utf8").trim();
  if (!password) throw new Error(`mongo: the password file ${file} is empty`);
  return `mongodb://${MONGO_USER}:${encodeURIComponent(password)}@127.0.0.1:27018/LibreChat?authSource=admin`;
}
