// The record of a project is the head's own chat project (`chatprojects`): its name, what it is for, its instructions, the voice it is
// bound to and the project it sits under. Only a person changes it, through the head. The service reads it, never writes it, so there
// is one copy of who owns what and nothing to keep in step (docs/develop/decisions.md, "The record is the head's chat project"). Who else
// reads it is the head's too: the ACL entries of a shared project (`methods/chatProjectSharing.ts`), read on every call, so a grant
// taken away stops at the next one.
import { ObjectId } from "mongodb";

const FIELDS = { name: 1, description: 1, instructions: 1, parentProjectId: 1, voice: 1, user: 1, memoryTags: 1, trackerLinks: 1, repositories: 1, firstBriefUntil: 1, teamId: 1 };
const MAX_PROJECTS = 1000;
const OBJECT_ID = /^[0-9a-f]{24}$/;
/** The head's `PermissionBits`. */
const VIEW = 1;
const EDIT = 2;

const toRecord = (doc) => ({
  id: String(doc._id),
  name: doc.name ?? "",
  description: doc.description ?? "",
  instructions: doc.instructions ?? "",
  // A team's project sits in nobody's tree: the parent it had is the private one of whoever it came from.
  parentId: !doc.teamId && typeof doc.parentProjectId === "string" && OBJECT_ID.test(doc.parentProjectId) ? doc.parentProjectId : null,
  voice: typeof doc.voice === "string" && doc.voice !== "" ? doc.voice : null,
  // Set by the head where the person made it (`schema/chatProject.ts`): until then its first brief may be written unasked.
  firstBriefUntil: doc.firstBriefUntil instanceof Date ? doc.firstBriefUntil.getTime() : 0,
  userId: String(doc.user),
  // The team that owns it, where one does: `userId` is then whom it came from, and owns nothing by it.
  ...(doc.teamId ? { teamId: String(doc.teamId) } : {}),
  memoryTags: Array.isArray(doc.memoryTags) ? doc.memoryTags.filter((tag) => typeof tag === "string") : [],
  trackerLinks: Array.isArray(doc.trackerLinks) ? doc.trackerLinks.map(({ server, kind, name }) => ({ server: String(server), kind: String(kind), name: String(name) })) : [],
  // As the Settings service writes them (`../settings/repositories.mjs`). Every member reads them: linking opens the code to the project.
  repositories: Array.isArray(doc.repositories) ? doc.repositories : [],
});

/**
 * The teams that account is in now, by the head's own rule (`tenant/teamsHeld.ts`): its live memberships of open teams, and the installation's own
 * team unless it is a guest's or a person account. An account whose access ended is in none.
 */
async function teamsOf(db, id, account) {
  if (!account || account.accessEndedAt != null || (account.guestExpiresAt != null && account.guestExpiresAt.getTime() <= Date.now())) return [];
  const memberships = await db.collection("veramemberships").find({ userId: id }, { projection: { teamId: 1 } }).toArray();
  const outsider = account.role === "GUEST" || account.role === "PERSON";
  if (outsider && memberships.length === 0) return [];
  const made = { _id: { $in: memberships.map((each) => each.teamId) }, closedAt: null };
  const teams = await db.collection("verateams").find(outsider ? made : { $or: [made, { kind: "home" }] }, { projection: { _id: 1 } }).toArray();
  return teams.map((team) => team._id);
}

/**
 * The head's `projectRoleOf` (`tenant/projectRole.ts`), kept in step by the matrix both are held to. A project is its `userId`'s until a team
 * owns it; then the team's managers do what an owner does, and everybody else has what the grants give them.
 */
export function projectRoleOf(userId, record, { grant = null, manages = false, teamsOn = true } = {}) {
  if (!record.teamId || !teamsOn) return record.userId === userId ? "owner" : grant;
  return manages ? "manager" : grant;
}

/** The teams among `teams` where a role of theirs has `settings` (`tenant/teamRules.ts`): the owner's always, the administrator's unless the team changed it. */
async function managedOf(db, userId, teams) {
  if (teams.length === 0) return new Set();
  const memberships = await db.collection("veramemberships").find({ userId: new ObjectId(userId) }, { projection: { teamId: 1, roles: 1 } }).toArray();
  const open = new Map((await db.collection("verateams").find({ _id: { $in: teams } }, { projection: { roles: 1 } }).toArray()).map((team) => [String(team._id), team.roles ?? []]));
  const settings = (stored, key) => {
    if (key === "owner") return true;
    const changed = stored.find((role) => role.key === key);
    return changed ? changed.can.includes("settings") : key === "administrator";
  };
  return new Set(memberships.filter((each) => open.has(String(each.teamId)) && each.roles.some((key) => settings(open.get(String(each.teamId)), key))).map((each) => String(each.teamId)));
}

/** The projects shared with that person, named to them, to their role or to a team they are in: id to whether they may edit. */
async function sharedWith(db, userId, withTeams) {
  const shared = new Map();
  if (!OBJECT_ID.test(userId)) return { shared, teams: [] };
  const id = new ObjectId(userId);
  // Its head role and, for a person in several of the tenant's roles, the rest, by the head's own rule (`tenant/rolesHeld.ts`): the others count only
  // beside the role they were written for, and a guest has none.
  const account = await db.collection("users").findOne({ _id: id }, { projection: { role: 1, extraRoles: 1, extraRolesFor: 1, accessEndedAt: 1, guestExpiresAt: 1 } });
  const beside = account?.role !== "GUEST" && account?.role !== "PERSON" && account?.extraRolesFor === account?.role ? (account?.extraRoles ?? []) : [];
  const roles = account?.role ? [account.role, ...beside] : [];
  const teams = withTeams ? await teamsOf(db, id, account) : [];
  const principals = [{ principalType: "user", principalId: id }, ...roles.map((role) => ({ principalType: "role", principalId: role })), ...teams.map((team) => ({ principalType: "team", principalId: team }))];
  const entries = await db.collection("aclentries").find({ resourceType: "project", $or: principals }, { projection: { resourceId: 1, permBits: 1 } }).toArray();
  for (const { resourceId, permBits = 0 } of entries) {
    if (permBits & VIEW) shared.set(String(resourceId), shared.get(String(resourceId)) || (permBits & EDIT) !== 0);
  }
  // A grant of someone whose access ended opens nothing: the grant stays, so the record can say what was shared.
  if (shared.size > 0) {
    const owned = await db.collection("chatprojects").find({ _id: { $in: [...shared.keys()].map((key) => new ObjectId(key)) } }, { projection: { user: 1, teamId: 1 } }).toArray();
    const owners = owned.map((project) => String(project.user)).filter((owner) => OBJECT_ID.test(owner));
    const ended = new Set((await db.collection("users").find({ _id: { $in: owners.map((owner) => new ObjectId(owner)) }, accessEndedAt: { $ne: null } }, { projection: { _id: 1 } }).toArray()).map((user) => String(user._id)));
    // What a team owns keeps opening whoever it came from.
    for (const project of owned) if (!project.teamId && ended.has(String(project.user))) shared.delete(String(project._id));
  }
  return { shared, teams };
}

/**
 * `teamsOn()` says whether the tenant file has `features.teams`: without it no membership is read and no grant to a team counts.
 *
 * `list(userId)`: the projects that person can read, by name, each saying with `access` what they may do: `owner`, `manager`,
 * `editor` or `viewer`. Every rule of the service follows from this one list.
 */
export function createRecords({ mongo, teamsOn = () => false }) {
  return {
    async list(userId) {
      const db = await mongo.db();
      const on = await teamsOn();
      const { shared, teams } = await sharedWith(db, userId, on);
      // With teams off what a team owns is its maker's again, as before they gave it.
      const own = on ? { user: userId, teamId: null } : { user: userId };
      const theirs = shared.size ? { $or: [own, { _id: { $in: [...shared.keys()].map((id) => new ObjectId(id)) } }] } : own;
      const docs = await db.collection("chatprojects").find(theirs, { projection: FIELDS }).sort({ name: 1 }).limit(MAX_PROJECTS).toArray();
      /** Which of them anyone besides the owner reads. */
      const granted = new Set((await db.collection("aclentries").find({ resourceType: "project", resourceId: { $in: docs.map((doc) => doc._id) } }, { projection: { resourceId: 1 } }).toArray()).map((entry) => String(entry.resourceId)));
      // Shared once, even if not now: colleagues may have written in it (the head keeps the list, `tenantSharedProjects.js`).
      const once = new Set((await db.collection("tenantsharedprojects").find({ _id: { $in: docs.map((doc) => String(doc._id)) } }, { projection: { _id: 1 } }).toArray()).map((entry) => String(entry._id)));
      const managed = docs.some((doc) => doc.teamId) ? await managedOf(db, userId, teams) : new Set();
      return docs.map((doc) => {
        const record = { ...toRecord(doc), shared: granted.has(String(doc._id)), everShared: granted.has(String(doc._id)) || once.has(String(doc._id)) };
        const grant = shared.has(record.id) ? (shared.get(record.id) ? "editor" : "viewer") : null;
        const access = projectRoleOf(userId, record, { grant, manages: managed.has(record.teamId), teamsOn: on });
        // The names of the owner's tracker projects are not for a member's chats: they read the open work with their own connectors.
        return { ...record, ...(access === "owner" || access === "manager" ? {} : { trackerLinks: [] }), access };
      });
    },
    /**
     * The projects a team owns that the head removes with `userId`: where no other person of the team stays, theirs, and every
     * one of a team they own, which closes with them. Their pages go too. Read with teams off as with them on.
     */
    async diesWith(userId) {
      if (!OBJECT_ID.test(userId)) return [];
      const db = await mongo.db();
      const memberships = db.collection("veramemberships");
      const [theirs, held] = await Promise.all([
        db.collection("chatprojects").find({ user: userId, teamId: { $ne: null } }, { projection: { teamId: 1 } }).toArray(),
        memberships.find({ userId: new ObjectId(userId) }, { projection: { teamId: 1, roles: 1 } }).toArray(),
      ]);
      const owned = new Map(held.filter((each) => each.roles?.includes("owner")).map((each) => [String(each.teamId), each.teamId]));
      const teams = new Map([...owned, ...theirs.map((each) => [String(each.teamId), each.teamId])]);
      const gone = [];
      for (const [key, teamId] of teams) {
        const others = (await memberships.find({ teamId }, { projection: { userId: 1 } }).toArray()).map((each) => each.userId).filter((each) => String(each) !== userId);
        const accounts = others.length ? await db.collection("users").find({ _id: { $in: others } }, { projection: { _id: 1 } }).toArray() : [];
        const erasing = accounts.length ? await db.collection("tenanterasures").find({ userId: { $in: accounts.map((each) => String(each._id)) }, state: { $in: ["running", "waiting"] }, released: { $ne: true } }, { projection: { userId: 1 } }).toArray() : [];
        const going = new Set(erasing.map((each) => String(each.userId)));
        if (!accounts.every((each) => going.has(String(each._id)))) continue;
        const dying = owned.has(key) ? await db.collection("chatprojects").find({ teamId }, { projection: { _id: 1 } }).toArray() : theirs.filter((each) => String(each.teamId) === key);
        gone.push(...dying.map((each) => String(each._id)));
      }
      return gone;
    },
    /** The projects a team owns that came from `userId`: the team's in an export, and no part of theirs. */
    async teamsOwnedFrom(userId) {
      if (!OBJECT_ID.test(userId)) return [];
      const db = await mongo.db();
      return (await db.collection("chatprojects").find({ user: userId, teamId: { $ne: null } }, { projection: { _id: 1 } }).toArray()).map((doc) => String(doc._id));
    },
    /** Which of these ids are projects a team owns, or that are shared with everybody: with anyone signed in, or with the installation's own team. */
    async forEveryone(ids) {
      const asked = ids.filter((id) => OBJECT_ID.test(id)).map((id) => new ObjectId(id));
      const db = await mongo.db();
      const home = (await db.collection("verateams").find({ kind: "home" }, { projection: { _id: 1 } }).toArray()).map((team) => team._id);
      const grants = await db.collection("aclentries").find({ resourceType: "project", resourceId: { $in: asked }, $or: [{ principalType: "public" }, { principalType: "team", principalId: { $in: home } }] }, { projection: { resourceId: 1, permBits: 1 } }).toArray();
      const everybodys = new Set(grants.filter((grant) => grant.permBits & VIEW).map((grant) => String(grant.resourceId)));
      const docs = await db.collection("chatprojects").find({ _id: { $in: asked } }, { projection: { teamId: 1 } }).toArray();
      return docs.filter((doc) => doc.teamId || everybodys.has(String(doc._id))).map((doc) => String(doc._id));
    },
    /** The first thing that person said in their chat, when the chat began and where it is filed; null where there is none. */
    async opening(userId, conversationId) {
      const db = await mongo.db();
      const chat = await db.collection("conversations").findOne({ conversationId, user: userId }, { projection: { chatProjectId: 1, createdAt: 1 } });
      if (!chat) return null;
      const [said] = await db.collection("messages").find({ conversationId, user: userId, isCreatedByUser: true }, { projection: { text: 1 } }).sort({ createdAt: 1 }).limit(1).toArray();
      return said ? { projectId: String(chat.chatProjectId ?? ""), at: Number(chat.createdAt), text: String(said.text ?? "") } : null;
    },
    /** Keeps these projects, by id, among those that were shared (`tenantErasureRecords.js`): their owner's erasure passes them on. */
    async rememberShared(ids) {
      const db = await mongo.db();
      for (const id of ids) await db.collection("tenantsharedprojects").updateOne({ _id: String(id) }, { $setOnInsert: { _id: String(id) } }, { upsert: true });
    },
    /**
     * Which of these ids are projects the head no longer has, or null where nothing can be said: a database with no account in it is not the
     * head's, or not filled yet. A database that does not answer throws. Asked as the system, of every tenant: pages go on this answer, so a
     * record another tenant's, or not stamped with its tenant yet, must not read as deleted.
     */
    async gone(ids) {
      const asked = ids.filter((id) => OBJECT_ID.test(id));
      if (asked.length === 0) return [];
      const db = await mongo.everyTenant("whether a project exists at all, before its pages are set aside or removed");
      if (!(await db.collection("users").findOne({}, { projection: { _id: 1 } }))) return null;
      const there = new Set((await db.collection("chatprojects").find({ _id: { $in: asked.map((id) => new ObjectId(id)) } }, { projection: { _id: 1 } }).toArray()).map((doc) => String(doc._id)));
      return asked.filter((id) => !there.has(id));
    },
    close: () => mongo.close(),
  };
}
