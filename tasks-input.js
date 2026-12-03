'use strict';

// Request-body validation for the task API (tasks-api.js): each clean* function
// checks one field of a request and returns its stored form, or throws a
// BadRequest that the API's `handle` turns into a 400. Reads and writes no rows.

const { LIMIT_MAX } = require('./focus');

const TITLE_MAX = 500;
const NOTE_MAX = 20000;
const SOURCE_MAX = 40;
const TAG_MAX = 60;
const TAGS_MAX = 30;
const IMPORT_ID_MAX = 200;
const RANK_REASON_MAX = 300;
const MOVE_REASON_MAX = 500;

class BadRequest extends Error {}
const bad = msg => {
  throw new BadRequest(msg);
};

const tz = () => process.env.TASK_TZ || 'UTC';

function cleanTitle(v) {
  if (typeof v !== 'string' || !v.trim()) bad('title is required');
  const t = v.trim().replace(/\s+/g, ' ');
  if (t.length > TITLE_MAX) bad(`title is longer than ${TITLE_MAX} characters`);
  return t;
}

function cleanNotes(v) {
  if (v == null) return '';
  if (typeof v !== 'string') bad('notes must be a string');
  if (v.length > NOTE_MAX) bad(`notes are longer than ${NOTE_MAX} characters`);
  return v.trim();
}

function cleanTags(v) {
  if (v == null) return [];
  if (!Array.isArray(v) || v.some(t => typeof t !== 'string')) bad('tags must be an array of strings');
  const out = [];
  for (const raw of v) {
    const t = raw.trim().replace(/^#+/, '').trim();
    if (!t) continue;
    if (t.length > TAG_MAX) bad(`tag "${t.slice(0, 20)}…" is longer than ${TAG_MAX} characters`);
    if (!out.includes(t)) out.push(t);
  }
  if (out.length > TAGS_MAX) bad(`at most ${TAGS_MAX} tags`);
  return out;
}

// Tasks store a calendar date (YYYY-MM-DD), which is what both screens read. A
// full ISO datetime is converted to its local date in TASK_TZ.
function cleanDue(v) {
  if (v == null || v === '') return null;
  if (typeof v !== 'string') bad('dueDate must be an ISO 8601 date or null');
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (m) {
    const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
    if (d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3]) bad('dueDate is not a real date');
    return v;
  }
  if (!/^\d{4}-\d{2}-\d{2}T/.test(v)) bad('dueDate must be an ISO 8601 date or null');
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) bad('dueDate must be an ISO 8601 date or null');
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz(), year: 'numeric', month: '2-digit', day: '2-digit' }).format(
    d
  );
}

function cleanBool(v, name) {
  if (typeof v !== 'boolean') bad(`${name} must be true or false`);
  return v;
}

// Priority is the task's star: `priority: "high"` stars it, any other known
// value leaves it unstarred. An explicit `starred` wins.
function starFrom(b) {
  if (b.starred !== undefined) return cleanBool(b.starred, 'starred');
  if (b.priority === undefined || b.priority === null) return undefined;
  if (typeof b.priority !== 'string' || !['low', 'normal', 'high'].includes(b.priority.toLowerCase())) {
    bad('priority must be "low", "normal" or "high"');
  }
  return b.priority.toLowerCase() === 'high';
}

function cleanSource(v, name = 'source') {
  if (v == null || v === '') return 'api';
  if (typeof v !== 'string') bad(`${name} must be a string`);
  const s = v.trim();
  if (!s || s.length > SOURCE_MAX) bad(`${name} must be 1 to ${SOURCE_MAX} characters`);
  return s;
}

function cleanImportId(v) {
  if (v == null || v === '') return null;
  if (typeof v !== 'string' || v.length > IMPORT_ID_MAX) bad(`importId must be a string up to ${IMPORT_ID_MAX} chars`);
  return v;
}

// The nightly ranking's batch: [{ id, rankScore, rankReason, rankNudge }] →
// Map id → fields. Score a finite number or null, reason a short string or
// null, nudge -1, 0 or 1 (null counts as 0).
function cleanRanks(v) {
  if (!Array.isArray(v) || v.length > LIMIT_MAX) bad(`ranks must be an array of at most ${LIMIT_MAX}`);
  const out = new Map();
  for (const r of v) {
    if (!r || typeof r !== 'object' || typeof r.id !== 'string' || !r.id) bad('each rank needs an id');
    if (out.has(r.id)) bad(`task ${r.id} is ranked twice`);
    const rankScore = r.rankScore ?? null;
    if (rankScore !== null && !Number.isFinite(rankScore)) bad('rankScore must be a number or null');
    const rankReason = r.rankReason ?? null;
    if (rankReason !== null && (typeof rankReason !== 'string' || rankReason.length > RANK_REASON_MAX)) {
      bad(`rankReason must be a string up to ${RANK_REASON_MAX} characters or null`);
    }
    const rankNudge = r.rankNudge ?? 0;
    if (![-1, 0, 1].includes(rankNudge)) bad('rankNudge must be -1, 0, 1 or null');
    out.set(r.id, { rankScore, rankReason, rankNudge });
  }
  return out;
}

// The ranking's moves (M3.3): `[{ id, listId, reason }]`, filed with movedBy "ranker".
function cleanMoves(v) {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > LIMIT_MAX) bad(`moves must be an array of at most ${LIMIT_MAX}`);
  return v.map(m => {
    if (!m || typeof m.id !== 'string' || !m.id || typeof m.listId !== 'string')
      bad('each move needs an id and a listId');
    if (m.reason != null && (typeof m.reason !== 'string' || m.reason.length > MOVE_REASON_MAX)) {
      bad(`a move's reason must be a string up to ${MOVE_REASON_MAX} characters`);
    }
    return { id: m.id, listId: m.listId, reason: m.reason?.trim() || null };
  });
}

module.exports = {
  BadRequest,
  bad,
  MOVE_REASON_MAX,
  cleanTitle,
  cleanNotes,
  cleanTags,
  cleanDue,
  cleanBool,
  starFrom,
  cleanSource,
  cleanImportId,
  cleanRanks,
  cleanMoves,
};
