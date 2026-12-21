const mongoose = require('mongoose');
const { createSharedLinkAccessMiddleware } = require('@librechat/api');
const { isOwnerServing } = require('~/server/services/tenantChatShare');

const canAccessSharedLink = createSharedLinkAccessMiddleware({
  mongoose,
  /* TENANT-ONLY: a link is served only while its owner's access stands and their role holds `sharing` (`tenantChatShare.js`). */
  isOwnerServing: (ownerId) =>
    isOwnerServing(ownerId, {
      findOwner: (id) =>
        mongoose.models.User.findById(id).select('email role accessEndedAt guestExpiresAt').lean(),
    }),
});

module.exports = canAccessSharedLink;
