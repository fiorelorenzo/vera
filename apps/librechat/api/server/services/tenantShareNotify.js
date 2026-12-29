const mongoose = require('mongoose');
const { logger, installationWork } = require('@librechat/data-schemas');
const { PrincipalType, ResourceType, SystemRoles } = require('librechat-data-provider');
const { shareNotify } = require('~/server/services/TenantEscalationClient');
const { tenantActive } = require('~/server/services/tenantAccess');
const db = require('~/models');

/**
 * TENANT-ONLY: a person added by name to a project or a shared chat is told once, with who added them and the thing's name
 * (docs/administer/multi-user.md, "Shared projects"). A change of level is no new name, a team and a role name nobody, and whoever
 * did it is not told. Best effort: nothing here fails or delays the share.
 */

/** The longest word the escalation service takes; a chat may be named far longer. */
const clip = (text) => String(text ?? '').slice(0, 200);

/** What a person is told of, and where a tap opens it; null for what the asker does not own. */
const THINGS = {
  [ResourceType.PROJECT]: async (by, resourceId) => {
    const project = await db.getChatProject(by, resourceId);
    return project == null ? null : { name: project.name, path: `/projects/${resourceId}` };
  },
  [ResourceType.SHARED_LINK]: async (by, resourceId) => {
    const link = await mongoose.models.SharedLink.findOne({ _id: resourceId, user: by })
      .select('title shareId')
      .lean();
    return link?.title ? { name: link.title, path: `/share/${link.shareId}` } : null;
  },
};

/** The people the thing names before the write; null where nobody could be told, so nothing is read. */
async function namedBefore(resourceType, resourceId, updated) {
  if (
    !tenantActive() ||
    THINGS[resourceType] == null ||
    !updated.some((principal) => principal.type === PrincipalType.USER)
  ) {
    return null;
  }
  try {
    const entries = await db.findEntriesByResource(resourceType, resourceId);
    return new Set(
      entries
        .filter((entry) => entry.principalType === PrincipalType.USER)
        .map((entry) => String(entry.principalId).toLowerCase()),
    );
  } catch (error) {
    logger.warn(`[share-notify] the names of ${resourceId} not read: ${error.message}`);
    return null;
  }
}

async function tell({ by, resourceType, resourceId, ids }) {
  const thing = await THINGS[resourceType](String(by.id), String(resourceId));
  if (thing == null) {
    return;
  }
  /* The accounts of other people than the one asking: read as the directory of the installation. */
  const accounts = await installationWork('directory', () =>
    db.findUsers({ _id: { $in: ids } }, 'email role tenantId'),
  );
  await Promise.all(
    accounts
      /* A person account has no page that opens it yet. */
      .filter((account) => account.role !== SystemRoles.PERSON)
      .map((account) =>
        shareNotify(
          { ...account, id: String(account._id) },
          {
            from: String(by.id),
            by: clip(by.name || by.username || by.email),
            name: clip(thing.name),
            path: thing.path,
          },
        ),
      ),
  );
}

/** Tells whoever `granted` names that `named` did not, without the answer waiting for it. */
function tellNewlyNamed({ by, resourceType, resourceId, named, granted }) {
  if (named == null) {
    return;
  }
  const ids = granted
    .filter((principal) => principal.type === PrincipalType.USER && principal.id)
    .map((principal) => String(principal.id).toLowerCase())
    .filter((id) => id !== String(by.id).toLowerCase() && !named.has(id));
  if (ids.length === 0) {
    return;
  }
  tell({ by, resourceType, resourceId, ids }).catch((error) =>
    logger.warn(`[share-notify] nobody told of ${resourceId}: ${error.message}`),
  );
}

module.exports = { namedBefore, tellNewlyNamed };
