'use strict';

// Files in and out of the board: uploads (and the headers they are served
// with), the Markdown export of a board and the database backup.

const express = require('express');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const os = require('os');

const { db, stmt, id } = require('./db');
const { exportMarkdown } = require('./export-md');

const UPLOAD_DIR = path.join(__dirname, 'public', 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const ALLOWED_UPLOAD = mime =>
  mime.startsWith('image/') ||
  mime.startsWith('text/') ||
  mime.startsWith('audio/') ||
  mime.startsWith('video/') ||
  mime === 'application/pdf' ||
  mime === 'application/msword' ||
  mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
  mime === 'application/vnd.ms-excel' ||
  mime === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' ||
  mime === 'application/vnd.ms-powerpoint' ||
  mime === 'application/vnd.openxmlformats-officedocument.presentationml.presentation' ||
  mime === 'application/zip' ||
  mime === 'application/json';

const router = express.Router();

// Uploads are served from the app's own origin, so anything a browser could run
// (HTML, SVG, XML, …) is forced to download instead of rendering. Only file types
// that are inert as documents are shown inline. <img> ignores Content-Disposition,
// so SVG images still display on the canvas.
// This keys off the file express.static actually resolved, not the request URL:
// an encoded or re-cased URL (/%75ploads/x.html, /Uploads/… on a case-insensitive
// disk) can miss the route mount yet still reach an upload through the generic
// public/ handler, so server.js passes this same function to that handler too.
// Whether a file is an upload is decided by directory identity (device + inode),
// not by comparing path strings, so case folding, Unicode or symlinks can't dodge it.
const INLINE_UPLOAD =
  /\.(png|jpe?g|gif|webp|avif|bmp|pdf|txt|csv|json|mp3|m4a|wav|ogg|oga|opus|flac|mp4|m4v|webm|mov)$/i;
function isUpload(filePath) {
  try {
    const up = fs.statSync(UPLOAD_DIR);
    for (let d = path.dirname(filePath), prev; d !== prev; prev = d, d = path.dirname(d)) {
      const s = fs.statSync(d);
      if (s.ino === up.ino && s.dev === up.dev) return true;
    }
    return false;
  } catch {
    return true;
  } // can't tell: treat as untrusted
}
function setUploadHeaders(res, filePath) {
  if (!isUpload(filePath)) return;
  res.set('X-Content-Type-Options', 'nosniff');
  if (!INLINE_UPLOAD.test(filePath)) res.set('Content-Disposition', 'attachment');
}
router.use('/uploads', express.static(UPLOAD_DIR, { setHeaders: setUploadHeaders }));

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  filename: (req, file, cb) => {
    const ext = (path.extname(file.originalname) || '').toLowerCase().replace(/[^.a-z0-9]/g, '');
    cb(null, id('img_') + ext);
  },
});
const upload = multer({
  storage,
  limits: { fileSize: 25 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (ALLOWED_UPLOAD(file.mimetype)) return cb(null, true);
    req.rejectedType = file.mimetype || 'unknown';
    cb(null, false);
  },
});

// ---- Export ----------------------------------------------------------------
// res.attachment encodes any Unicode; only path separators and control characters go.
const fileName = s =>
  String(s || '')
    // oxlint-disable-next-line no-control-regex -- stripping control characters is the point
    .replace(/[\\/\x00-\x1f\x7f]+/g, '')
    .trim() || 'board';

router.get('/api/canvas/:id/export.md', (req, res) => {
  // Upload links need an absolute URL. Behind Tailscale Serve the request looks
  // like plain http, so the page passes its own origin.
  const origin = /^https?:\/\/[^/?#\s]+$/.test(req.query.origin)
    ? req.query.origin
    : req.protocol + '://' + req.get('host');
  const md = exportMarkdown(req.params.id, origin);
  if (md == null) return res.status(404).json({ error: 'not found' });
  const title = stmt.getCanvas.get(req.params.id).title;
  res
    .attachment(fileName(title) + '.md')
    .type('text/markdown')
    .send(md);
});

// A consistent snapshot of the whole database (better-sqlite3's online backup).
router.get('/api/backup', async (req, res) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'milaclone-backup-')); // one per request
  const tmp = path.join(dir, 'board.db');
  try {
    await db.backup(tmp);
  } catch (e) {
    fs.rmSync(dir, { recursive: true, force: true });
    return res.status(500).json({ error: 'backup failed: ' + e.message });
  }
  const day = new Date().toISOString().slice(0, 10);
  res.download(tmp, `milaclone-${day}.db`, () => fs.rmSync(dir, { recursive: true, force: true }));
});

// ---- Upload ----------------------------------------------------------------
// Rejections carry a reason the client can show: 415 for a disallowed type,
// 413 over the size cap.
const uploadOne = (req, res, next) =>
  upload.single('file')(req, res, err => {
    if (!err) return next();
    if (err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'File is larger than 25 MB' });
    res.status(400).json({ error: err.message });
  });

router.post('/api/upload', uploadOne, (req, res) => {
  if (req.rejectedType) {
    return res.status(415).json({ error: `${req.rejectedType} files can't be uploaded` });
  }
  if (!req.file) return res.status(400).json({ error: 'no file' });
  res.json({
    src: '/uploads/' + req.file.filename,
    name: req.file.originalname,
    mime: req.file.mimetype,
  });
});

module.exports = { router, setUploadHeaders, UPLOAD_DIR };
