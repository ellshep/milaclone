'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const Database = require('better-sqlite3');

const read = (db, id) => db.prepare('SELECT data, trashedBy FROM items WHERE id = ?').get(id);
const boot = (dir, script = '') =>
  execFileSync(process.execPath, ['-e', `const store = require('./db'); ${script}\nstore.db.close()`], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, DATA_DIR: dir },
  });
const snapshots = dir => fs.readdirSync(dir).filter(name => name.startsWith('board.pre-moves-'));

// #124: on boot, fold the four old keys in both live and trashed lists.
// Use only moves the old app recorded, so imported fields do not change filing eligibility.
// Snapshot the old data and preserve new moves across later boots.
test('#124 first upgrade preserves recorded moves and backs up imported move fields', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'milaclone-moves-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'board.db');
  const at = Date.parse('2026-11-20T09:30:00Z');
  const untouched = { id: 't_pickup', text: 'Pick up the repaired jacket', status: 'open' };
  const imported = { id: 't_renew', text: 'Renew library card', status: 'open' };
  const oldImport = { ...imported, moved: { from: 'i_library', at, by: 'api', reason: 'Before the trip' } };
  // Older list imports could carry a numeric actor ID or a boolean flag.
  const legacyMovers = [
    {
      id: 't_invoice',
      text: 'Pay the electrician',
      movedFrom: 15,
      movedAt: '1795248000000',
      movedBy: 42,
      moveReason: ['Repairs', 'Awaiting receipt'],
    },
    { id: 't_detergent', text: 'Buy detergent', movedFrom: 'i_errands', movedAt: at, movedBy: false },
  ];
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
  const returns = [
    { id: 't_partial', text: 'Buy stamps', movedFrom: 'i_errands', movedBy: 'api' },
    // An older import could carry an extra `moved` field. The pre-upgrade
    // server wrote only the flat fields when the owner returned this task.
    {
      id: 't_returned',
      text: 'Post the signed contract',
      moved: { from: 'i_library', at: at + 1000, by: 'ranker', reason: 'Post office' },
      movedFrom: 'i_errands',
      movedAt: at,
      movedBy: 'api',
      moveReason: 'Wait for signature',
    },
  ];

  boot(dir);
  const seed = new Database(dbPath);
  // Keep the schema created at boot but start the fixture without any migration markers.
  seed.prepare("DELETE FROM meta WHERE key <> 'rootCanvasId'").run();
  const insert = seed.prepare(`INSERT INTO items (id, canvasId, type, x, y, w, z, data, createdAt, trashedBy)
    VALUES (?, (SELECT value FROM meta WHERE key = 'rootCanvasId'), 'todo', 0, 0, 240, 0, ?, ?, ?)`);
  insert.run('i_errands', JSON.stringify({ title: 'Errands', tasks: [old, untouched, legacyNulls] }), at, null);
  insert.run('i_garden', JSON.stringify({ title: 'Garden', tasks: [trashed] }), at, 'i_garden');
  insert.run('i_library', JSON.stringify({ title: 'Library', tasks: [] }, null, 2), at, null);
  insert.run('i_inbox', JSON.stringify({ title: 'Inbox', tasks: [oldImport] }), at, null);
  insert.run('i_movers', JSON.stringify({ title: 'Previous errands', tasks: legacyMovers }), at, null);
  insert.run('i_returns', JSON.stringify({ title: 'Returns', tasks: returns }), at, null);
  const library = read(seed, 'i_library');
  seed.close();

  boot(dir);
  const [snapshot, ...extra] = snapshots(dir);
  assert.ok(snapshot, 'a boot that migrates rows takes a snapshot');
  assert.deepEqual(extra, []);
  const backup = new Database(path.join(dir, snapshot), { readonly: true });
  try {
    assert.deepEqual(JSON.parse(read(backup, 'i_errands').data).tasks, [old, untouched, legacyNulls]);
    assert.deepEqual(JSON.parse(read(backup, 'i_garden').data).tasks, [trashed]);
    assert.deepEqual(JSON.parse(read(backup, 'i_inbox').data).tasks, [oldImport]);
    assert.deepEqual(JSON.parse(read(backup, 'i_movers').data).tasks, legacyMovers);
    assert.deepEqual(JSON.parse(read(backup, 'i_returns').data).tasks, returns);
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
    assert.deepEqual(read(db, 'i_library'), library, 'a list without move fields is not rewritten');
    assert.deepEqual(
      JSON.parse(read(db, 'i_inbox').data).tasks,
      [imported],
      'the grouped import did not record a move'
    );
    assert.deepEqual(JSON.parse(read(db, 'i_movers').data).tasks, [
      {
        id: 't_invoice',
        text: 'Pay the electrician',
        moved: { from: 15, at: '1795248000000', by: 42, reason: ['Repairs', 'Awaiting receipt'] },
      },
      { id: 't_detergent', text: 'Buy detergent', moved: { from: 'i_errands', at, by: false, reason: null } },
    ]);
    assert.deepEqual(JSON.parse(read(db, 'i_returns').data).tasks, [
      { id: 't_partial', text: 'Buy stamps', moved: { from: 'i_errands', at: null, by: 'api', reason: null } },
      {
        id: 't_returned',
        text: 'Post the signed contract',
        moved: { from: 'i_errands', at, by: 'api', reason: 'Wait for signature' },
      },
    ]);
  } finally {
    db.close();
  }

  boot(
    dir,
    `
    const { moveTask } = require('./tasklist');
    const inbox = store.rowToItem(store.stmt.getItem.get('i_inbox'));
    const library = store.rowToItem(store.stmt.getItem.get('i_library'));
    moveTask(inbox, library, inbox.data.tasks[0], 'ranker', 'Library errand', ${at + 2000});
    store.saveItem(inbox);
    store.saveItem(library);
  `
  );
  boot(dir);
  const restarted = new Database(dbPath, { readonly: true });
  try {
    assert.deepEqual(JSON.parse(read(restarted, 'i_library').data).tasks, [
      { ...imported, moved: { from: 'i_inbox', at: at + 2000, by: 'ranker', reason: 'Library errand' } },
    ]);
  } finally {
    restarted.close();
  }
  assert.deepEqual(snapshots(dir), [snapshot], 'a later restart does not re-migrate a new move');
});

test('#124 a fresh install keeps its first move after restart without taking a snapshot', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'milaclone-new-moves-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const at = Date.parse('2026-11-20T09:30:00Z');
  boot(
    dir,
    `
    const { moveTask } = require('./tasklist');
    const inbox = store.inboxCard();
    const errands = { ...inbox, id: 'i_errands', data: { title: 'Errands', tasks: [] } };
    store.stmt.insertItem.run({ ...errands, data: JSON.stringify(errands.data) });
    const task = { id: 't_glasses', text: 'Collect repaired glasses', status: 'open' };
    inbox.data.tasks.push(task);
    moveTask(inbox, errands, task, 'api', null, ${at});
    store.saveItem(errands);
  `
  );
  boot(dir);
  const db = new Database(path.join(dir, 'board.db'), { readonly: true });
  try {
    const inboxId = db.prepare("SELECT value FROM meta WHERE key = 'inboxItemId'").get().value;
    assert.deepEqual(JSON.parse(read(db, 'i_errands').data).tasks[0].moved, {
      from: inboxId,
      at,
      by: 'api',
      reason: null,
    });
  } finally {
    db.close();
  }
  assert.deepEqual(snapshots(dir), []);
});
