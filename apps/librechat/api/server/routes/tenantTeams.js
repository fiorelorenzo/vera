/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * `/api/tenant/teams`: teams, their roles and who is in them (packages/api `tenant/teams.ts`), where the tenant file has
 * `features.teams`. Who may make a team or invite is `services/tenantTeamPermissions.js`.
 */
const express = require('express');
const mongoose = require('mongoose');
const {
  createShareContentPreflight,
  reportLocatorTraversalFailure,
  createTeamsHandlers,
  createTeamThings,
  createInviteLimit,
  createTeamGives,
  personLanguage,
} = require('@librechat/api');
const { isOwnerServing } = require('~/server/services/tenantChatShare');
const { defaultTeamInvites } = require('~/server/services/tenantTeamInvites');
const { mailOn } = require('~/server/services/tenantMail');
const { teamsOn, mayMakeTeam, inviteReach } = require('~/server/services/tenantTeamPermissions');
const { homeTeamName, accessOf, tenantAccess } = require('~/server/services/tenantAccess');
const { requireJwtAuth } = require('~/server/middleware');
const configMiddleware = require('~/server/middleware/config/app');
const { getAppConfig } = require('~/server/services/Config');
const db = require('~/models');

const { handOnProjects, holdings } = require('~/server/services/tenantTeamSuccession');
const { returnsTo } = require('~/server/services/tenantTeamShares');

const router = express.Router();

router.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  return next();
});

router.use(requireJwtAuth, (req, res, next) =>
  teamsOn(req.user) ? next() : res.status(404).json({ code: 'not_found', message: 'not_found' }),
);
router.use(express.json({ limit: '8kb' }));

const handlers = createTeamsHandlers({
  findHomeTeam: db.findHomeTeam,
  findTeam: db.findTeam,
  findClosedTeam: db.findClosedTeam,
  createTeam: db.createTeam,
  renameTeam: db.renameTeam,
  setTeamRoles: db.setTeamRoles,
  closeTeam: db.closeTeam,
  listTeamMembers: db.listTeamMembers,
  findMembershipsOfUser: db.findMembershipsOfUser,
  findMembership: db.findMembership,
  setMembershipRoles: db.setMembershipRoles,
  removeMembership: db.removeMembership,
  restoreMembership: db.restoreMembership,
  findUsers: db.findUsers,
  countUsers: db.countUsers,
  mayMake: mayMakeTeam,
  inviteReach,
  homeName: (user) => homeTeamName(user.tenantId),
  holdings: holdings(),
  handOnTeamThings: (teamId, userId) => handOnProjects(teamId, userId),
  /* As the list of chats shared with a person judges a title. */
  titlePreflight: (req) =>
    createShareContentPreflight(req.config?.filters, {
      onTraversalFailure: reportLocatorTraversalFailure,
      sharedFileMetadata: true,
      legacyPii: req.config?.messageFilter?.pii,
    }),
  things: createTeamThings({
    mongoose,
    isOwnerServing: (ownerId, owner) => isOwnerServing(ownerId, { findOwner: async () => owner }),
    returnsTo,
  }),
  invites: defaultTeamInvites(),
  inviteLimit: createInviteLimit(),
  mailOn,
  recordAuditEntry: db.recordAuditEntry,
  auditFailClosed: process.env.AUDIT_LOG_FAIL_CLOSED === 'true',
});

/* What an administrator gives a team beyond its members' roles (`tenant/teamGives.ts`). */
const gives = createTeamGives({
  findTeam: db.findTeam,
  listTeamGives: db.listTeamGives,
  listGivesOfKind: db.listGivesOfKind,
  giveToTeam: db.giveToTeam,
  takeFromTeam: db.takeFromTeam,
  isAdministrator: (user) => accessOf(user).kind === 'admin',
  /* The connectors of the configuration itself, which is what a load judges what was given by (`dropStaleTeamConnectors`). */
  hasConnector: async (name) =>
    Object.hasOwn((await getAppConfig({ baseOnly: true })).mcpConfig ?? {}, name),
  notGivable: (user, name) => tenantAccess(user.tenantId)?.teams?.notGivable?.[name],
  language: (req) => personLanguage(req.headers),
  recordAuditEntry: db.recordAuditEntry,
  auditFailClosed: process.env.AUDIT_LOG_FAIL_CLOSED === 'true',
});
router.get('/:teamId/connectors', gives.list);
router.put('/:teamId/connectors/:name', gives.give);
router.delete('/:teamId/connectors/:name', gives.take);

router.get('/', handlers.list);
router.post('/', handlers.create);
/* Ahead of `/:teamId`: a team's id is never that word. */
router.get('/invitations', handlers.myInvites);
router.post('/invitations/:invitationId/accept', handlers.accept);
router.post('/invitations/:invitationId/decline', handlers.decline);
router.post('/:teamId/invitations', handlers.invite);
router.delete('/:teamId/invitations/:invitationId', handlers.cancelInvite);
router.get('/:teamId', handlers.read);
router.get('/:teamId/things', configMiddleware, handlers.things);
router.patch('/:teamId', handlers.rename);
router.post('/:teamId/close', handlers.close);
router.post('/:teamId/roles', handlers.addRole);
router.patch('/:teamId/roles/:key', handlers.changeRole);
router.delete('/:teamId/roles/:key', handlers.dropRole);
router.put('/:teamId/members/:userId', handlers.setMember);
router.delete('/:teamId/members/:userId', handlers.removeMember);

module.exports = router;
