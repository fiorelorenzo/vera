/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * Every address a person account (role `PERSON`) reaches, the one table the gate (`guestSession.js`), the walk of the booted head
 * and the client's specs read. `:name` is one segment of a path. A method is `GET` (which lets `HEAD` through), another verb, or `*`
 * for all. It requires nothing, so a spec of the client can load it too.
 */

/** What a guest's list holds too: the configuration and the account's own password, passkey, record and terms. */
const OWN_ACCOUNT = [
  ['GET', '/api/config'],
  /* sign-in, sign-out, the password reset and an optional passkey; never register, the cloud and OBO token routes */
  ['POST', '/api/auth/login'],
  ['POST', '/api/auth/logout'],
  ['POST', '/api/auth/refresh'],
  ['POST', '/api/auth/requestPasswordReset'],
  ['POST', '/api/auth/resetPassword'],
  ['POST', '/api/auth/passkey/login/options'],
  ['POST', '/api/auth/passkey/login/verify'],
  ['POST', '/api/auth/passkey/register/options'],
  ['POST', '/api/auth/passkey/register/verify'],
  ['GET', '/api/auth/passkey'],
  ['PATCH', '/api/auth/passkey/:passkeyId'],
  ['DELETE', '/api/auth/passkey/:passkeyId'],
  ['GET', '/api/user'],
  ['GET', '/api/user/terms'],
  ['POST', '/api/user/terms/accept'],
  ['DELETE', '/api/user/delete'],
  /* the page behind a link mailed to them, which needs no session and is opened with one too */
  ['POST', '/api/tenant/invites/inspect'],
  ['POST', '/api/tenant/invites/redeem'],
];

const PERSON_ROUTES = [
  ...OWN_ACCOUNT,
  /* a second factor, which the installation may require of every password account */
  ['POST', '/api/auth/2fa/enable'],
  ['POST', '/api/auth/2fa/verify'],
  ['POST', '/api/auth/2fa/confirm'],
  ['POST', '/api/auth/2fa/disable'],
  ['POST', '/api/auth/2fa/verify-temp'],
  ['POST', '/api/auth/2fa/backup/regenerate'],
  ['POST', '/api/auth/2fa/setup'],
  ['POST', '/api/auth/2fa/setup/confirm'],
  ['POST', '/api/auth/2fa/setup/acknowledge'],
  ['POST', '/api/auth/2fa/setup/finalize'],
  ['POST', '/api/auth/2fa/setup/cancel'],
  /* their address: asked, confirmed by the link mailed to it, and verified */
  ['POST', '/api/user/email/change'],
  ['POST', '/api/user/email/verify'],
  ['POST', '/api/user/verify'],
  ['POST', '/api/user/verify/resend'],
  /* what is theirs to take away and to erase */
  ['GET', '/api/user/delete'],
  ['GET', '/api/user/export'],
  ['POST', '/api/user/export'],
  ['POST', '/api/user/export/ticket'],
  ['GET', '/api/user/export/file'],
  ['GET', '/api/roles/PERSON'],
  /* the one endpoint the app draws their chat on (`controllers/EndpointController.js`) */
  ['GET', '/api/endpoints'],
  /* their own keys of the product's vendors: listed, added and removed (`routes/tenantAccounts.js` forwards nothing else for them) */
  ['GET', '/api/tenant/accounts'],
  ['POST', '/api/tenant/accounts/keys'],
  ['DELETE', '/api/tenant/accounts/keys/:a'],
  /* their profile and rules: the three files of their own library (`routes/tenantLibrary.js`) */
  ['GET', '/api/tenant/library/rules'],
  ['PUT', '/api/tenant/library/rules/:a'],
  /* their one folder of files (`routes/workspaceFiles.js`): listed, read, added to and deleted from */
  ['GET', '/api/workspace/list'],
  ['GET', '/api/workspace/file'],
  ['POST', '/api/workspace/upload'],
  ['POST', '/api/workspace/delete'],
  /* what their memory holds: listed, and a memory removed or put back; never the team archive (`routes/memoryBrowser.js`) */
  ['GET', '/api/memory-browser/items'],
  ['GET', '/api/memory-browser/tags'],
  ['POST', '/api/memory-browser/items/:a/remove'],
  ['POST', '/api/memory-browser/items/:a/restore'],
  /*
   * their chat: the body is rebuilt for them (`services/outsiderTurn.js`), and every id is read as theirs or not at all. Each address is
   * named, since `/chat/:endpoint` would open steering and queued turns too, which stay closed.
   */
  ['POST', '/api/agents/chat'],
  ['POST', '/api/agents/chat/agents'],
  ['POST', '/api/agents/chat/resume'],
  ['POST', '/api/agents/chat/abort'],
  ['GET', '/api/agents/chat/active'],
  ['GET', '/api/agents/chat/status/:a'],
  ['GET', '/api/agents/chat/stream/:a'],
  ['GET', '/api/convos'],
  ['GET', '/api/convos/:a'],
  ['GET', '/api/convos/gen_title/:a'],
  ['POST', '/api/convos/update'],
  /* the model their picker keeps with a chat, checked against their own keys */
  ['PUT', '/api/convos/:a/model-override'],
  ['DELETE', '/api/convos'],
  ['GET', '/api/messages/:a'],
  ['PUT', '/api/messages/:a/:b'],
  ['GET', '/api/files'],
  ['GET', '/api/files/config'],
  ['POST', '/api/files'],
  ['POST', '/api/files/images'],
  ['DELETE', '/api/files'],
  ['GET', '/api/files/:a/preview'],
  ['GET', '/api/files/download/:a/:b'],
  ['*', '/api/tenant/first-minutes'],
  /* how their Vera looks and answers (`routes/tenantVera.js`): no service of the installation is listed or switched */
  ['GET', '/api/tenant/vera'],
  ['PUT', '/api/tenant/vera/look'],
  ['PUT', '/api/tenant/vera/answer'],
  ['DELETE', '/api/tenant/vera/look'],
  ['DELETE', '/api/tenant/vera/answer'],
  /* the teams they are in: each call is judged by their place in the team (`routes/tenantTeams.js`) */
  ['*', '/api/tenant/teams'],
  ['*', '/api/tenant/teams/:a'],
  ['*', '/api/tenant/teams/:a/:b'],
  ['*', '/api/tenant/teams/:a/:b/:c'],
];

module.exports = { OWN_ACCOUNT, PERSON_ROUTES };
