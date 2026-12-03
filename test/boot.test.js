'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { setTimeout: delay } = require('node:timers/promises');

// #202: the real esbuild child must exit while the server stays up.
// Check both in one process snapshot; Node may not have received the server's exit event yet.
test('the boot build service exits while the board server is running', { timeout: 15_000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'board-boot-'));
  const server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, HOST: '127.0.0.1', PORT: '0', DATA_DIR: dir },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const closed = once(server, 'close');
  t.after(async () => {
    server.kill();
    await closed;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  let listening = false;
  for await (const line of createInterface({ input: server.stdout })) {
    if (line.includes('Canvas board running at ')) {
      listening = true;
      break;
    }
  }
  assert.ok(listening, 'the board server finished booting');

  const deadline = performance.now() + 2_000;
  let children;
  do {
    const processes = execFileSync('ps', ['-axo', 'pid=,ppid=,stat='], { encoding: 'utf8' });
    const rows = processes
      .trim()
      .split('\n')
      .map(line => line.trim().split(/\s+/));
    const board = rows.find(([pid]) => Number(pid) === server.pid);
    assert.ok(board && !board[2].startsWith('Z'), 'the board server stayed up');
    children = rows.filter(([, parent]) => Number(parent) === server.pid).map(([pid]) => pid);
    if (children.length === 0) break;
    await delay(25);
  } while (performance.now() < deadline);

  assert.deepEqual(children, [], 'the running board server still has child processes');
});
