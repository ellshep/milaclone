'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const Database = require('better-sqlite3');

const read = (db, id) => db.prepare('SELECT data, trashedBy FROM items WHERE id = ?').get(id);

// #124: on boot, fold the four old keys in both live and trashed lists.
// Leave tasks without those keys alone and back up only on a boot that rewrites rows.
test('#124 boot keeps the latest move in live and trashed lists, with a pre-move snapshot', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'milaclone-moves-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'board.db');
  const boot = () =>
    execFileSync(process.execPath, ['-e', "require('./db').db.close()"], {
      cwd: path.join(__dirname, '..'),
      env: { ...process.env, DATA_DIR: dir },
    });
  const snapshots = () => fs.readdirSync(dir).filter(name => name.startsWith('board.pre-moves-'));
  const at = Date.parse('2026-11-20T09:30:00Z');
  const untouched = { id: 't_pickup', text: 'Pick up the repaired jacket', status: 'open' };
  const existing = { id: 't_renew', text: 'Renew library card', status: 'open', moved: null };
  const old = {
    id: 't_parcel',
    text: 'Post the parcel',
    status: 'open',
    starred: true,
    movedFrom: 'i_inbox',
    movedAt: at,
    movedBy: 'ranker',
    moveReason: 'Needs a trip to the post office',
  };
  const legacyNulls = {
    id: 't_milk',
    text: 'Buy milk',
    status: 'open',
    movedFrom: null,
    movedAt: null,
    movedBy: null,
    moveReason: null,
  };
  const trashed = {
    id: 't_shears',
    text: 'Sharpen the shears',
    status: 'done',
    movedFrom: 'i_inbox',
    movedAt: at,
    movedBy: 'api',
    moveReason: null,
  };
  const groupedMove = { from: 'i_library', at, by: 'api', reason: 'Pick up with the other parcels' };
  const mixed = [
    {
      id: 't_newer',
      text: 'Return library books',
      moved: groupedMove,
      movedFrom: 'i_errands',
      movedAt: at + 1,
      movedBy: 'api',
    },
    {
      id: 't_older',
      text: 'Mail signed forms',
      moved: groupedMove,
      movedFrom: 'i_errands',
      movedAt: at - 1,
      movedBy: 'api',
    },
    {
      id: 't_tied',
      text: 'Collect passport photos',
      moved: groupedMove,
      movedFrom: 'i_errands',
      movedAt: at,
      movedBy: 'api',
    },
    { id: 't_partial', text: 'Buy stamps', moved: null, movedFrom: 'i_errands', movedBy: 'api' },
    // A rollback to the old writer and a clock correction can both happen
    // before the owner sends a filed task back to Inbox.
    {
      id: 't_returned',
      text: 'Post the signed contract',
      moved: { from: 'i_inbox', at, by: 'ranker', reason: 'Post office' },
      movedFrom: 'i_errands',
      movedAt: at - 1000,
      movedBy: 'api',
      moveReason: 'Wait for signature',
    },
  ];

  boot();
  assert.deepEqual(snapshots(), [], 'a fresh database needs no snapshot');
  const seed = new Database(dbPath);
  const insert = seed.prepare(`INSERT INTO items (id, canvasId, type, x, y, w, z, data, createdAt, trashedBy)
    VALUES (?, (SELECT value FROM meta WHERE key = 'rootCanvasId'), 'todo', 0, 0, 240, 0, ?, ?, ?)`);
  insert.run('i_errands', JSON.stringify({ title: 'Errands', tasks: [old, untouched, legacyNulls] }), at, null);
  insert.run('i_garden', JSON.stringify({ title: 'Garden', tasks: [trashed] }), at, 'i_garden');
  insert.run('i_library', JSON.stringify({ title: 'Library', tasks: [existing] }, null, 2), at, null);
  insert.run('i_inbox', JSON.stringify({ title: 'Inbox', tasks: mixed }), at, null);
  const library = read(seed, 'i_library');
  seed.close();

  boot();
  const [snapshot, ...extra] = snapshots();
  assert.ok(snapshot, 'a boot that migrates rows takes a snapshot');
  assert.deepEqual(extra, []);
  const backup = new Database(path.join(dir, snapshot), { readonly: true });
  try {
    assert.deepEqual(JSON.parse(read(backup, 'i_errands').data).tasks, [old, untouched, legacyNulls]);
    assert.deepEqual(JSON.parse(read(backup, 'i_garden').data).tasks, [trashed]);
    assert.deepEqual(JSON.parse(read(backup, 'i_inbox').data).tasks, mixed);
  } finally {
    backup.close();
  }

  const db = new Database(dbPath, { readonly: true });
  try {
    assert.deepEqual(JSON.parse(read(db, 'i_errands').data), {
      title: 'Errands',
      tasks: [
        {
          id: 't_parcel',
          text: 'Post the parcel',
          status: 'open',
          starred: true,
          moved: { from: 'i_inbox', at, by: 'ranker', reason: 'Needs a trip to the post office' },
        },
        untouched,
        { id: 't_milk', text: 'Buy milk', status: 'open', moved: null },
      ],
    });
    const garden = read(db, 'i_garden');
    assert.equal(garden.trashedBy, 'i_garden');
    assert.deepEqual(JSON.parse(garden.data).tasks, [
      {
        id: 't_shears',
        text: 'Sharpen the shears',
        status: 'done',
        moved: { from: 'i_inbox', at, by: 'api', reason: null },
      },
    ]);
    assert.deepEqual(read(db, 'i_library'), library, 'a list without old keys is not rewritten');
    assert.deepEqual(JSON.parse(read(db, 'i_inbox').data).tasks, [
      {
        id: 't_newer',
        text: 'Return library books',
        moved: { from: 'i_errands', at: at + 1, by: 'api', reason: null },
      },
      { id: 't_older', text: 'Mail signed forms', moved: groupedMove },
      { id: 't_tied', text: 'Collect passport photos', moved: groupedMove },
      { id: 't_partial', text: 'Buy stamps', moved: { from: 'i_errands', at: null, by: 'api', reason: null } },
      {
        id: 't_returned',
        text: 'Post the signed contract',
        moved: { from: 'i_errands', at: at - 1000, by: 'api', reason: 'Wait for signature' },
      },
    ]);
  } finally {
    db.close();
  }

  boot();
  assert.deepEqual(snapshots(), [snapshot], 'no snapshot once the old keys are gone');
});
