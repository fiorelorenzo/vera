const mongoose = require('mongoose');
const { createSharedLinkAccessMiddleware, createSharedWithMeLister } = require('@librechat/api');
const { isOwnerServing, honoursPublicGrant } = require('~/server/services/tenantChatShare');

/** What the owner is judged by, at a view and in a reader's list alike. */
const OWNER_FIELDS = 'email role accessEndedAt guestExpiresAt';

const findOwner = (id) => mongoose.models.User.findById(id).select(OWNER_FIELDS).lean();

const canAccessSharedLink = createSharedLinkAccessMiddleware({
  mongoose,
  /* TENANT-ONLY: a public grant counts only while the installation and the owner's role still allow one. */
  honoursPublicGrant: (ownerId) => honoursPublicGrant(ownerId, { findOwner }),
  /* TENANT-ONLY: a link is served only while its owner's access stands and their role holds `sharing` (`tenantChatShare.js`). */
  isOwnerServing: (ownerId) => isOwnerServing(ownerId, { findOwner }),
});

/** The chats shared with a person, by the same rule: what a view would open to them by a grant of their own. */
const listSharedWithMe = createSharedWithMeLister({
  mongoose,
  findOwners: (ids) =>
    mongoose.models.User.find({ _id: { $in: ids } })
      .select(`${OWNER_FIELDS} name username avatar`)
      .lean(),
  isOwnerServing: (ownerId, owner) => isOwnerServing(ownerId, { findOwner: async () => owner }),
});

module.exports = canAccessSharedLink;
module.exports.listSharedWithMe = listSharedWithMe;
