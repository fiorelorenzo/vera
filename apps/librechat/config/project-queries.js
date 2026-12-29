/**
 * TENANT-ONLY. Every query of chat projects, by `file#function` (the nearest one opened above the call), with what it does with a
 * record a team owns (`tenant/projectRole.ts`) and how many calls stand there. A project is its `user`'s only until `teamId` is
 * set, so a new query by `user` that does not say so would hand the record back to the person it came from, or take it with
 * them. `projectOwnership.spec.js` fails on a new or moved query until it is judged here.
 *
 *   role      the rule decides who may (`projectRoleOf`, `getManagedChatProject`, or a filter made from their answer)
 *   spares    finds or changes records by their `user`, and leaves out the ones a team owns (`teamId: null`)
 *   record    names records by id, or writes a new one; what may be done was decided by whoever called
 *   activity  the counters of the person's own chats, kept on the record whoever owns it
 *   marks     the person's own marks, links or deleted files, which go wherever they are
 *   mover     gives a team a record, takes it back or passes it on, by what it says now; who may was decided by the caller, and
 *             its spec stops it at each write and runs it again
 *   blocks    counts a team's record too, on purpose: an erasure may not say done while one still names the person
 */
const DS = 'packages/data-schemas/src/methods';
const METHODS = `${DS}/chatProject.ts`;
const MOVERS = `${DS}/teamProjects.ts`;
const RECORDS = 'src/services/projects/records.mjs';
const LINKS = 'src/services/settings/repositories.mjs';

module.exports = {
  'api/server/services/tenantErasureHead.js#forgetVersions': ['spares', 1],
  'api/server/services/tenantErasureHead.js#passOnProjects': ['spares', 3],
  'api/server/services/tenantErasureHead.js#made': ['blocks', 2],
  'api/server/services/tenantExportHead.js#shared-projects': ['spares', 2],
  /* The team's folder of an installation's export: what a team owns or everybody reads, by `teamId` or by the grants' ids. */
  'api/server/services/tenantExportHead.js#theirs': ['record', 1],
  'packages/api/src/tenant/teamThings.ts#installationWork': ['role', 1],
  [`${METHODS}#refreshChatProjectStatsForUser`]: ['activity', 2],
  [`${METHODS}#updateChatProjectLastConversationForUser`]: ['activity', 2],
  [`${METHODS}#createChatProject`]: ['record', 1],
  [`${METHODS}#owner`]: ['record', 1],
  [`${METHODS}#grant`]: ['record', 1],
  [`${METHODS}#editSharedInstructions`]: ['record', 2],
  [`${METHODS}#getOwnedChatProject`]: ['spares', 1],
  [`${METHODS}#markChatProjectSeen`]: ['record', 2],
  [`${METHODS}#mine`]: ['role', 1],
  [`${METHODS}#conflictOrNull`]: ['role', 2],
  [`${METHODS}#dropIfFileDeleted`]: ['role', 2],
  [`${METHODS}#removeChatProjectFile`]: ['role', 1],
  [`${METHODS}#unbindChatProjectsVoice`]: ['spares', 1],
  [`${METHODS}#deleteChatProject`]: ['role', 1],
  [`${METHODS}#moveUp`]: ['role', 2],
  [`${METHODS}#ids`]: ['spares', 3],
  [`${METHODS}#getChatProjectTrackerLinks`]: ['record', 1],
  [`${MOVERS}#followRecord`]: ['mover', 1],
  [`${MOVERS}#projectTeam`]: ['record', 1],
  [`${MOVERS}#givingDetaches`]: ['record', 2],
  [`${MOVERS}#makeOwn`]: ['mover', 1],
  [`${MOVERS}#remove`]: ['mover', 1],
  [`${MOVERS}#owned`]: ['mover', 1],
  [`${MOVERS}#giveProjectToTeam`]: ['mover', 3],
  [`${MOVERS}#takeProjectFromTeam`]: ['mover', 1],
  [`${MOVERS}#countTeamProjects`]: ['mover', 1],
  [`${MOVERS}#findTeamsOfProjectsFrom`]: ['mover', 1],
  [`${MOVERS}#handOnTeamProjects`]: ['mover', 1],
  [`${DS}/chatProjectParent.ts#assertChatProjectParent`]: ['spares', 1],
  [`${DS}/chatProjectSharing.ts#withoutEndedOwners`]: ['role', 1],
  [`${DS}/chatProjectSharing.ts#detachUnsharedChats`]: ['role', 1],
  [`${DS}/chatProjectSharing.ts#leaveUnreachableProjects`]: ['spares', 1],
  [`${DS}/conversation.ts#saveConvo`]: ['spares', 1],
  [`${DS}/conversation.ts#bulkSaveConvos`]: ['spares', 1],
  [`${DS}/file.ts#detachFilesFromProjects`]: ['marks', 1],
  [`${DS}/file.ts#detachFromTeamProjects`]: ['marks', 2],
  [`${DS}/file.ts#deleteFiles`]: ['record', 1],
  [`${DS}/file.ts#detachAllUserFilesFromProjects`]: ['spares', 1],
  [`${DS}/share.ts#forgetOpenings`]: ['marks', 1],
  [`${RECORDS}#sharedWith`]: ['role', 1],
  [`${RECORDS}#list`]: ['role', 1],
  [`${RECORDS}#diesWith`]: ['record', 2],
  [`${RECORDS}#gone`]: ['record', 1],
  [`${RECORDS}#teamsOwnedFrom`]: ['record', 1],
  [`${RECORDS}#forEveryone`]: ['record', 1],
  [`${LINKS}#check`]: ['record', 2],
  [`${LINKS}#forgetPerson`]: ['marks', 1],
  [`${LINKS}#countPerson`]: ['marks', 1],
  [`${LINKS}#exportPerson`]: ['marks', 1],
  [`${LINKS}#unlink`]: ['record', 1],
  [`${LINKS}#gone`]: ['record', 1],
};
