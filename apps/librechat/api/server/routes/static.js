const express = require('express');
const { isEnabled } = require('@librechat/api');
const staticCache = require('../utils/staticCache');
const paths = require('~/config/paths');
const { serveBlobImage } = require('~/server/services/Files/Azure/tenantPrivate');

const skipGzipScan = !isEnabled(process.env.ENABLE_IMAGE_OUTPUT_GZIP_SCAN);

const router = express.Router();
router.use(staticCache(paths.imageOutput, { skipGzipScan }));
/* TENANT-ONLY: a picture kept in a private Azure container is read through here. */
router.use(serveBlobImage);

module.exports = router;
