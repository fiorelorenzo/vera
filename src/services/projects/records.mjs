// The record of a project is the head's own chat project (`chatprojects`): its name, what it is for, its instructions, the voice it is
// bound to and the project it sits under. Only a person changes it, through the head. The service reads it, never writes it, so there
// is one copy of who owns what and nothing to keep in step (docs/decisions.md, "The record is the head's chat project").
import { createMongo } from "../skills/mongo.mjs";

const FIELDS = { name: 1, description: 1, instructions: 1, parentProjectId: 1, voice: 1, user: 1, memoryTags: 1, trackerLinks: 1 };
const MAX_PROJECTS = 1000;
const OBJECT_ID = /^[0-9a-f]{24}$/;

const toRecord = (doc) => ({
  id: String(doc._id),
  name: doc.name ?? "",
  description: doc.description ?? "",
  instructions: doc.instructions ?? "",
  parentId: typeof doc.parentProjectId === "string" && OBJECT_ID.test(doc.parentProjectId) ? doc.parentProjectId : null,
  voice: typeof doc.voice === "string" && doc.voice !== "" ? doc.voice : null,
  userId: String(doc.user),
  memoryTags: Array.isArray(doc.memoryTags) ? doc.memoryTags.filter((tag) => typeof tag === "string") : [],
  trackerLinks: Array.isArray(doc.trackerLinks) ? doc.trackerLinks.map(({ server, kind, name }) => ({ server: String(server), kind: String(kind), name: String(name) })) : [],
});

/**
 * `list(userId)`: the projects that person can read, by name. Theirs for now; a shared project will add the ones shared with them
 * here, so every rule of the service follows from this one list.
 */
export function createRecords({ mongo = createMongo() } = {}) {
  return {
    async list(userId) {
      const db = await mongo.db();
      const docs = await db.collection("chatprojects").find({ user: userId }, { projection: FIELDS }).sort({ name: 1 }).limit(MAX_PROJECTS).toArray();
      return docs.map(toRecord);
    },
    close: () => mongo.close(),
  };
}
