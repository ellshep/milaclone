'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { setTimeout: delay } = require('node:timers/promises');

// #202: the real esbuild child must exit while the server stays up.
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
  let child;
  // stop() requests worker termination; the OS may still show its child briefly.
  do {
    const probe = spawnSync('pgrep', ['-P', String(server.pid), '-f', '--', '--service=.* --ping'], {
      encoding: 'utf8',
    });
    if (probe.error) throw probe.error;
    if (probe.status === 1) {
      child = '';
      break;
    }
    assert.equal(probe.status, 0, probe.stderr);
    child = probe.stdout.trim();
    await delay(25);
  } while (performance.now() < deadline);

  assert.equal(child, '', 'esbuild is still a child of the running board server');
  assert.equal(server.exitCode ?? server.signalCode, null, 'the board server stayed up');
});
