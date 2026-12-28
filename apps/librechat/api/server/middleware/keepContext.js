const { AsyncResource } = require('node:async_hooks');

/**
 * TENANT-ONLY. A multipart parser calls on from its stream's own context, which has lost what the request was given before it:
 * the records a grant check opened, and the watch for a refused query. This hands it on, for every parser an instance makes.
 */
const keepContext = (upload) => {
  for (const method of ['single', 'array', 'fields', 'any', 'none']) {
    const make = upload[method]?.bind(upload);
    if (make) {
      upload[method] = (...args) => {
        const parser = make(...args);
        return (req, res, next) => parser(req, res, AsyncResource.bind(next));
      };
    }
  }
  return upload;
};

module.exports = keepContext;
