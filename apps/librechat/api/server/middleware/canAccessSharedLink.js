const mongoose = require('mongoose');
const { createSharedLinkAccessMiddleware } = require('@librechat/api');
const { isOwnerServing, honoursPublicGrant } = require('~/server/services/tenantChatShare');

const findOwner = (id) =>
  mongoose.models.User.findById(id).select('email role accessEndedAt guestExpiresAt').lean();

const canAccessSharedLink = createSharedLinkAccessMiddleware({
  mongoose,
  /* TENANT-ONLY: a public grant counts only while the installation and the owner's role still allow one. */
  honoursPublicGrant: (ownerId) => honoursPublicGrant(ownerId, { findOwner }),
  /* TENANT-ONLY: a link is served only while its owner's access stands and their role holds `sharing` (`tenantChatShare.js`). */
  isOwnerServing: (ownerId) => isOwnerServing(ownerId, { findOwner }),
});

module.exports = canAccessSharedLink;
