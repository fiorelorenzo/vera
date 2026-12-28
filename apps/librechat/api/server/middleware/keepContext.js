const { AsyncResource } = require('node:async_hooks');

/**
 * TENANT-ONLY. A multipart parser calls on from its stream's own context, which has lost what the request was given before it,
 * the records a grant check opened among them. This hands it on to what follows the parser.
 */
const keepContext = (parser) => (req, res, next) => parser(req, res, AsyncResource.bind(next));

module.exports = keepContext;
