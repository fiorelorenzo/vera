/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/identity.md ("Whose a record is").
 *
 * Every collection of `tenant-stamp.js` (`SCOPED` and `OUTSIDE`), each in one kind by who owns its records. Nothing filters by
 * it yet.
 *
 *   PERSON        one person's: `field` names them, `holds` says how.
 *   SHARED        one person's, read by others through what `grant` says.
 *   TEAM          what a group of the installation's people owns. A team's records name it by `field` (and `member` the person a
 *                 row is about, who may ask for their own); a group or a role, which has no owner field, says why instead.
 *   INSTALLATION  the installation's own, nobody's.
 *
 * `holds`: `objectId` or `string` (the account id, stored that way), `email`, `ownerHash` (a hash of the account id and the
 * tenant, `checkpointOwnerNamespacePrefix`) or `encrypted` (inside a value only the head's key opens). `author`, `createdBy` and
 * `user` are not always an account: see each `why`.
 */

const PERSON = {
  users: {
    field: '_id',
    holds: 'objectId',
    why: 'the account itself; people pickers and member lists read names and addresses with no grant',
  },
  sessions: { field: 'user', holds: 'objectId', why: 'a sign-in of theirs' },
  passkeys: { field: 'user', holds: 'objectId', why: 'a credential of theirs' },
  tokens: {
    field: 'userId',
    holds: 'objectId',
    why: 'links and provider tokens; an invitation holds a made-up id that no account has, and its owner is `email`',
  },
  keys: { field: 'userId', holds: 'objectId', why: 'their own provider keys' },
  pluginauths: {
    field: 'userId',
    holds: 'string',
    why: 'their credentials for a tool or a server',
  },
  agentapikeys: { field: 'userId', holds: 'objectId', why: 'the keys their programs sign in with' },
  refreshtokenbridges: {
    field: 'userId',
    holds: 'string',
    why: 'seconds of their sign-in refresh',
  },
  verasessions: {
    field: 'data',
    holds: 'encrypted',
    why: 'a company sign-in session; no field names the account, which is inside the encrypted data',
  },
  balances: { field: 'user', holds: 'objectId', why: 'their credits' },
  transactions: {
    field: 'user',
    holds: 'objectId',
    why: 'what they spent; the schema does not require the field',
  },
  conversations: {
    field: 'user',
    holds: 'string',
    why: 'their chat, in a shared project too; others read it only on the share routes, through a `sharedlinks` record; not required by the schema',
  },
  messages: {
    field: 'user',
    holds: 'string',
    why: 'their chat, read by others as `conversations` is; the schema defaults it to null',
  },
  conversationtags: {
    field: 'user',
    holds: 'string',
    why: 'their bookmarks; the schema does not require the field',
  },
  toolcalls: { field: 'user', holds: 'objectId', why: 'tool results of their chats' },
  subagentcontents: {
    field: 'user',
    holds: 'string',
    why: 'what their chat shows of its sub-agents',
  },
  storedresponses: { field: 'userId', holds: 'string', why: 'answers their program asked for' },
  approvaldecisions: { field: 'user', holds: 'objectId', why: 'what they answered to a card' },
  toolapprovalgrants: { field: 'user', holds: 'string', why: 'standing approvals they gave' },
  presets: {
    field: 'user',
    holds: 'string',
    why: 'queried by owner; the schema defaults it to null',
  },
  toolfavorites: { field: 'user', holds: 'objectId', why: 'their favorites' },
  memoryentries: {
    field: 'userId',
    holds: 'objectId',
    why: 'their memory; `agentId` only partitions it',
  },
  matters: { field: 'user', holds: 'string', why: 'what Vera noted for them' },
  initiativechecks: {
    field: 'user',
    holds: 'string',
    why: 'the state of the check for something new',
  },
  personagents: { field: 'user', holds: 'objectId', why: 'the agents they made for themselves' },
  quickprompts: { field: 'user', holds: 'string', why: 'one document of suggestions per person' },
  hooksettings: { field: 'user', holds: 'string', why: 'one row per person' },
  machines: { field: 'user', holds: 'string', why: 'a machine they paired, with its key' },
  machinepairings: { field: 'user', holds: 'string', why: 'their pairing ticket' },
  machinecalls: { field: 'user', holds: 'string', why: 'calls relayed for their machine' },
  schedules: { field: 'user', holds: 'objectId', why: 'what they scheduled' },
  scheduleruns: { field: 'user', holds: 'objectId', why: 'runs of their schedules' },
  agentqueuedturns: { field: 'user', holds: 'objectId', why: 'messages they queued' },
  agentqueuedturnsequences: { field: 'user', holds: 'objectId', why: 'the order of that queue' },
  agenttriggerdeliveries: { field: 'user', holds: 'objectId', why: 'events that run for them' },
  agenttriggerlanesequences: { field: 'user', holds: 'objectId', why: 'the order of those events' },
  agenttriggeruserpurges: {
    field: '_id',
    holds: 'objectId',
    why: 'a deletion fence whose id is the account',
  },
  agent_checkpoints: {
    field: 'lc_owner',
    holds: 'ownerHash',
    why: 'the saved state of their run; rows of before have no `lc_owner`',
  },
  agent_checkpoint_writes: {
    field: 'lc_owner',
    holds: 'ownerHash',
    why: 'its pending writes, the same',
  },
  agent_checkpoint_stores: {
    field: 'owner',
    holds: 'ownerHash',
    why: 'where their runs are saved',
  },
  agent_checkpoint_deletions: {
    field: 'userId',
    holds: 'string',
    why: 'which of their saved runs are being deleted',
  },
  agent_paused_jobs: { field: 'userId', holds: 'string', why: 'a run waiting for their answer' },
  mcp_last_tool_lists: { field: 'userId', holds: 'string', why: 'one row per person and server' },
  mcp_authorization_fence_retries: {
    field: 'userId',
    holds: 'string',
    why: 'retries of their sign-out',
  },
  channelidentities: {
    field: 'userId',
    holds: 'string',
    why: 'their linked channel account; absent until the link is accepted, when only `identity.externalUserId` names anybody',
  },
  channelruns: {
    field: 'principal.userId',
    holds: 'string',
    why: 'the account the run acts as; `admission` also names the sender by their id in the channel',
  },
  channellanes: {
    field: 'userId',
    holds: 'string',
    why: 'the order of their channel conversation',
  },
  channelreplies: { field: 'principalId', holds: 'string', why: 'what was sent for their run' },
  channelfeedbacks: {
    field: 'mapping.principalId',
    holds: 'string',
    why: 'feedback on their reply; `externalUserId` is who reacted, by their id in the channel',
  },
  channelfeedbackevents: {
    field: 'mapping.principalId',
    holds: 'string',
    why: 'one reaction of it, with `event.externalUserId` as who reacted',
  },
  slackinstalls: {
    field: 'userId',
    holds: 'string',
    why: 'the minutes of an install they started; the installation it makes is `slackworkspaces`',
  },
  slackthreadroutes: {
    field: 'userId',
    holds: 'string',
    why: 'their thread; `externalUserId` is them in Slack',
  },
  skilldeletions: {
    field: 'author',
    holds: 'objectId',
    why: "the journal of a skill's deletion; a synced skill's author is no account",
  },
  skilluploadintents: {
    field: 'author',
    holds: 'objectId',
    why: "an upload into a skill; a synced skill's author is no account",
  },
  tenantguests: {
    field: 'userId',
    holds: 'string',
    why: "the guest's own row; `inviterId` also names a person, the one who answers for them",
  },
  tenantinviteds: {
    field: 'email',
    holds: 'email',
    why: 'the invited address, which may have no account; `invitedBy` is the inviter',
  },
  tenantaccessendeds: {
    field: 'email',
    holds: 'email',
    why: 'the address whose access ended; `endedBy` is who ended it',
  },
  tenantaddresschanges: {
    field: 'userId',
    holds: 'string',
    why: 'their rename, not finished; `from`, `to` and `by` also name people',
  },
  tenantaddresses: {
    field: 'userId',
    holds: 'string',
    why: 'an address the account has had, in `email`',
  },
  tenanterasures: {
    field: 'userId',
    holds: 'string',
    why: 'their erasure; `userId` and `email` are removed when it ends, `requestedBy` stays',
  },
  tenantexports: {
    field: 'userId',
    holds: 'string',
    why: 'their export: when it was asked, its state and its file',
  },
  tenantmailsends: {
    field: 'to',
    holds: 'email',
    why: "the recipient; a guest's mail also has `by`, the account that caused it",
  },
  tenantsignindevices: { field: 'userId', holds: 'string', why: 'a browser they signed in with' },
  tenantoutsideaccesses: { field: 'userId', holds: 'string', why: 'an app they let in' },
  tenantoutsideasks: { field: 'userId', holds: 'string', why: 'what an app asked in their chat' },
  tenantoutsidecalls: { field: 'userId', holds: 'string', why: 'calls an app made as them' },
  tenantoutsidechoices: { field: 'userId', holds: 'string', why: 'what they open to apps' },
  tenantoutsidestates: {
    field: 'accountId',
    holds: 'string',
    why: "the sign-in records of apps; null on those that are nobody's yet, as an app's registration",
  },
  tenantprogramkeys: { field: 'userId', holds: 'string', why: 'a key of theirs' },
  tenantprogramruns: { field: 'userId', holds: 'string', why: 'a run one of their keys started' },
  veragithubaccounts: { field: '_id', holds: 'string', why: 'their GitHub sign-in' },
  veragithubflows: { field: 'userId', holds: 'string', why: 'a sign-in to GitHub they started' },
};

const SHARED = {
  assistants: {
    field: 'user',
    holds: 'objectId',
    grant:
      'the endpoint configuration (`privateAssistants`, `supportedIds`, `excludedIds`), not an ACL',
    why: 'who made it; the documents list reads every row and narrows it afterwards',
  },
  aclentries: {
    field: 'grantedBy',
    holds: 'objectId',
    grant:
      'the resource it opens (`resourceType`, `resourceId`): it is read with that, or by who it opens to',
    why: 'who gave the grant, which a row may lack; `principalId` is who it opens to, an account, a group or a role name, and a public row has none',
  },
  agents: {
    field: 'author',
    holds: 'objectId',
    grant: 'ACL `agent` and `remoteAgent`',
    why: "the agents are the installation's, with the sync account as author",
  },
  actions: {
    field: 'user',
    holds: 'objectId',
    grant: 'the ACL of the agent in `agent_id` (an assistant action has `assistant_id`)',
    why: 'loaded by agent, so whoever runs the agent uses it',
  },
  agentchannels: {
    field: 'createdBy',
    holds: 'string',
    grant: 'the ACL of the agent in `agentId`',
    why: 'listed by agent, changed by `createdBy` alone',
  },
  prompts: {
    field: 'author',
    holds: 'objectId',
    grant: 'ACL `promptGroup` of its `groupId`',
    why: "`author` wrote this version, who may not own the group; a Langfuse prompt's is no account",
  },
  promptgroups: {
    field: 'author',
    holds: 'objectId',
    grant: 'ACL `promptGroup`',
    why: 'a group synced from Langfuse has an author that is no account',
  },
  skills: {
    field: 'author',
    holds: 'objectId',
    grant: 'ACL `skill`',
    why: 'a skill synced from GitHub or Notion has an author that is no account',
  },
  skillfiles: {
    field: 'author',
    holds: 'objectId',
    grant: 'ACL `skill` of its `skillId`',
    why: "`author` uploaded the file; a synced skill's is no account",
  },
  mcpservers: {
    field: 'author',
    holds: 'objectId',
    grant: 'ACL `mcpServer`',
    why: 'a server somebody added',
  },
  codeenvironments: {
    field: 'createdBy',
    holds: 'objectId',
    grant: 'ACL `codeEnvironment`',
    why: 'an environment somebody set up',
  },
  chatprojects: {
    field: 'user',
    holds: 'string',
    grant: 'ACL `project`',
    why: 'queried by owner or by grant',
  },
  veraprojectversions: {
    field: 'user',
    holds: 'string',
    grant: 'ACL `project`, to change it',
    why: "an earlier text of the instructions of the owner's project; `by` names who replaced it, blanked when they are erased",
  },
  veraplans: {
    field: 'by',
    holds: 'string',
    grant: 'the ACL of its project (`project`)',
    why: 'whoever reads the project reads the plan, `by` alone changes it',
  },
  files: {
    field: 'user',
    holds: 'objectId',
    grant: 'the ACL of an agent it is attached to, or a shared link that snapshots it',
    why: "queried by owner, and by id for whoever reaches that agent or link; a chat project lends its members no one else's file",
  },
  sharedlinks: {
    field: 'user',
    holds: 'string',
    grant: 'ACL `sharedLink`, a public one included',
    why: 'a link of before may have no `user`; `seenBy` names the readers who opened it and when, erased with them',
  },
};

const TEAM = {
  verateams: {
    field: '_id',
    holds: 'teamId',
    why: 'a team: its name and roles; `createdBy` names who made it, pseudonymised when they are erased',
  },
  verateamgives: {
    field: 'teamId',
    holds: 'teamId',
    why: 'a connector given to a team; `givenBy` names the administrator who gave it, pseudonymised when they are erased',
  },
  veramemberships: {
    field: 'teamId',
    member: 'userId',
    holds: 'teamId',
    why: 'who is in a team, read by the team; a person reads their own rows, and `invitedBy` names who asked them',
  },
  roles: "a role's permissions, for everyone who has it",
  groups: 'a set of people, local or from the directory',
  configs:
    "settings overrides of a role, a group or everyone; a `user` row is one person's, named by `principalId`, but an administrator writes it",
  systemgrants:
    "what a role or group may administer; a `user` row names one person in `principalId`, and the ADMIN role's rows are the platform's",
  verasettings:
    "the settings in force: connectors, agents, groups and the rest; unsure: they hold people's own connectors too, under their address",
  verasettingsrevisions: 'their history',
  verasettingsfiles: 'the files of those revisions, by content',
  slackworkspaces: "a Slack app installed for the installation, not its installer's",
  slackroutes: 'which agent answers in a Slack channel',
  slackinstallgenerations: "a Slack app's configuration and secrets",
};

const INSTALLATION = {
  accessroles: 'the seeded definitions of what a grant allows',
  agentcategories: 'the categories the head seeds',
  banners: "the installation's announcements",
  mcpnames: 'reserved server names, which outlive the server and its author',
  tenantsharedprojects: 'ids of projects ever shared, naming nobody',
  auditlogs: 'the hash chain; `actor` and `target` name people, and an erasure redacts them',
  channelscopes: 'deletion fences with no content',
  openidrefreshflights:
    "unsure: seconds of a sign-in refresh, holding one person's tokens encrypted, but no field names them",
  resourcelocks: 'seconds-long leases',
  responsescopes: 'admission anchors with no content, keyed by a hash of the owner',
  skillsynccredentials: "the head's GitHub credentials for skill sync",
  skillsyncstatuses: "the sync of each source; its `owner` is a repository's, not a person",
  tenanterasedaccounts: 'opaque ids of erased accounts',
  tenantexportlocks: 'the one export lease',
  tenanterasurelocks: 'the one erasure lease',
  tenantoutsidekeys: "the installation's signing keys",
  logs: 'unsure: the Mongo cache store: bans and violation counts, keyed by account id or address, which an erasure removes, and other expiring entries',
  keyv: 'the default collection of the cache store, which writes to `logs`; nothing in the head writes here',
  librechatCredentialMetadata: 'the check of the encryption key',
  __transaction_test__: 'a probe for transactions',
  projects: "upstream's records from before access lists, read by its migrations",
};

module.exports = { PERSON, SHARED, TEAM, INSTALLATION };
