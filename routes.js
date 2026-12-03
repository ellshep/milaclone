'use strict';

// The board's HTTP routes, one module per area, behind one JSON body parser.

const express = require('express');
const { router: fileRoutes, setUploadHeaders } = require('./file-routes');

const router = express.Router();
// No client sends compressed bodies, so refuse them (415) rather than inflate:
// the gzip path is where body-parser < 1.20.9 can be stalled (GHSA-27r3-jxmh-p828).
router.use(express.json({ limit: '5mb', inflate: false }));

router.use(fileRoutes);
router.use(require('./canvas-routes'));
router.use(require('./trash-routes'));
router.use(require('./todo-routes'));
// Bearer-token task API for machine clients (voice pipeline, Alexa).
router.use(require('./tasks-api'));

router.get('/api/health', (req, res) => res.json({ ok: true }));

module.exports = router;
module.exports.setUploadHeaders = setUploadHeaders;
