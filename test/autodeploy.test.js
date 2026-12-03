// scripts/autodeploy.sh against a local fixture: a bare "origin" repo, a clean
// checkout on main holding the real autodeploy.sh and deploy.sh, and stubs for
// docker, curl and flock that log each call. git is the real one behind a
// logging wrapper.
//
// Intent: the owner asked for the timer script to be cheap enough to run every
// five minutes. A healthy, unchanged poll does one remote commit lookup and one
// local health probe and nothing else; a failed lookup exits nonzero and keeps
// the markers; an unhealthy app is redeployed; a commit that already failed is
// skipped quietly until a manual retry; a new commit deploys at once, including
// when main moves again between the lookup and the fetch.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const REAL_GIT = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
const NOTIFY_URL = 'http://notify.invalid/hook';
const LOOKUP = 'git ls-remote --exit-code origin refs/heads/main';
const PROBE = 'curl -fs -m 10 -o /dev/null http://127.0.0.1:8182/api/health';
const ID = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com'];

const STUBS = {
  git: `#!/bin/sh
echo "git $*" >>"$FIXTURE/calls"
"${REAL_GIT}" "$@"; s=$?
if [ "$1" = ls-remote ] && [ -f "$FIXTURE/advance-after-lookup" ]; then
  rm "$FIXTURE/advance-after-lookup"
  "${REAL_GIT}" -C "$FIXTURE/work" ${ID.join(' ')} commit -q --allow-empty -m raced
  "${REAL_GIT}" -C "$FIXTURE/work" push -q origin main
fi
exit $s
`,
  curl: `#!/bin/sh
echo "curl $*" >>"$FIXTURE/calls"
prev=; out=; url=
for a; do [ "$prev" = -o ] && out=$a; prev=$a; url=$a; done
case "$url" in
  "$AUTODEPLOY_NOTIFY_URL") exit 0 ;;
  */api/backup) printf 'SQLite format 3\\000fixture' >"$out"; exit 0 ;;
esac
[ -f "$FIXTURE/app-up" ] || exit 7
`,
  docker: `#!/bin/sh
echo "docker $*" >>"$FIXTURE/calls"
case "$*" in
  "compose up"*) [ -f "$FIXTURE/build-fails" ] && exit 1; touch "$FIXTURE/app-up" ;;
esac
exit 0
`,
  flock: '#!/bin/sh\nexit 0\n',
};

function git(cwd, ...args) {
  return execFileSync(REAL_GIT, ['-C', cwd, ...ID, ...args], { encoding: 'utf8' }).trim();
}

// A pushed main with one commit, a live checkout of it, and the stubs.
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autodeploy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fx = { dir, origin: path.join(dir, 'origin.git'), work: path.join(dir, 'work') };
  fx.live = path.join(dir, 'live');
  fx.bin = path.join(dir, 'bin');
  execFileSync(REAL_GIT, ['init', '-q', '--bare', '-b', 'main', fx.origin]);
  execFileSync(REAL_GIT, ['clone', '-q', fx.origin, fx.work], { stdio: 'ignore' });
  git(fx.work, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  fs.mkdirSync(path.join(fx.work, 'scripts'));
  for (const f of ['autodeploy.sh', 'deploy.sh']) {
    fs.copyFileSync(path.join(ROOT, 'scripts', f), path.join(fx.work, 'scripts', f));
  }
  git(fx.work, 'add', '.');
  git(fx.work, 'commit', '-q', '-m', 'first');
  git(fx.work, 'push', '-q', 'origin', 'main');
  execFileSync(REAL_GIT, ['clone', '-q', fx.origin, fx.live]);
  fs.mkdirSync(fx.bin);
  for (const [name, body] of Object.entries(STUBS)) {
    fs.writeFileSync(path.join(fx.bin, name), body, { mode: 0o755 });
  }
  return fx;
}

const file = (fx, name) => path.join(fx.live, name);
const read = (fx, name) => (fs.existsSync(file(fx, name)) ? fs.readFileSync(file(fx, name), 'utf8').trim() : null);
const head = fx => git(fx.live, 'rev-parse', 'HEAD');
const backups = fx => (fs.existsSync(file(fx, 'backups')) ? fs.readdirSync(file(fx, 'backups')) : []);

// The live checkout's current commit is deployed and the app is answering.
function deployedAndUp(fx) {
  fs.writeFileSync(file(fx, '.deployed'), `${head(fx)}\n`);
  fs.writeFileSync(path.join(fx.dir, 'app-up'), '');
}

function push(fx, message) {
  git(fx.work, 'commit', '-q', '--allow-empty', '-m', message);
  git(fx.work, 'push', '-q', 'origin', 'main');
  return git(fx.work, 'rev-parse', 'HEAD');
}

function run(fx, script = 'scripts/autodeploy.sh') {
  fs.rmSync(path.join(fx.dir, 'calls'), { force: true });
  const r = spawnSync(path.join(fx.live, script), [], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${fx.bin}:${process.env.PATH}`, FIXTURE: fx.dir, AUTODEPLOY_NOTIFY_URL: NOTIFY_URL },
  });
  const log = path.join(fx.dir, 'calls');
  const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [];
  return { ...r, calls };
}

const notified = calls => calls.filter(c => c.endsWith(NOTIFY_URL)).map(c => JSON.parse(c.match(/-d (\{.*\}) /)[1]));

test('healthy, unchanged main: one lookup, one probe, no output, nothing else', t => {
  const fx = fixture(t);
  deployedAndUp(fx);
  // A failure marker left behind after a manual deploy of this commit.
  fs.writeFileSync(file(fx, '.autodeploy-failed'), `${head(fx)}\n`);
  const deployed = read(fx, '.deployed');

  const r = run(fx);

  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  assert.equal(r.stderr, '');
  assert.deepEqual(r.calls, [LOOKUP, PROBE]);
  assert.equal(read(fx, '.deployed'), deployed);
  assert.equal(read(fx, '.autodeploy-failed'), null);
  assert.deepEqual(backups(fx), []);
});

test('unhealthy, unchanged main: redeploys the same commit so the app recovers', t => {
  const fx = fixture(t);
  deployedAndUp(fx);
  fs.rmSync(path.join(fx.dir, 'app-up'));
  const deployed = read(fx, '.deployed');

  const r = run(fx);

  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /is deployed but the app is not answering/);
  assert.deepEqual(r.calls.slice(0, 2), [LOOKUP, PROBE]);
  assert.ok(r.calls.includes('docker compose up -d --build --remove-orphans'));
  assert.ok(fs.existsSync(path.join(fx.dir, 'app-up')));
  assert.equal(read(fx, '.deployed'), deployed);
  assert.equal(read(fx, '.autodeploy-failed'), null);
});

test('new commit on main: deploys it on this poll with a backup and a notification', t => {
  const fx = fixture(t);
  deployedAndUp(fx);
  const next = push(fx, 'second');

  const r = run(fx);

  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.calls[0], LOOKUP);
  assert.ok(r.calls.includes('git fetch --quiet origin main'));
  assert.ok(r.calls.includes('docker compose up -d --build --remove-orphans'));
  assert.equal(head(fx), next);
  assert.equal(read(fx, '.deployed'), next);
  assert.equal(backups(fx).length, 1);
  assert.deepEqual(
    notified(r.calls).map(n => [n.status, n.commit]),
    [['deployed', next]]
  );

  // The next poll finds it deployed and healthy and stays quiet.
  const again = run(fx);
  assert.equal(again.stdout + again.stderr, '');
  assert.deepEqual(again.calls, [LOOKUP, PROBE]);
});

test('main moves between the lookup and the fetch: deploys and records the newer commit', t => {
  const fx = fixture(t);
  deployedAndUp(fx);
  const looked = push(fx, 'second');
  fs.writeFileSync(path.join(fx.dir, 'advance-after-lookup'), '');

  const r = run(fx);

  const raced = git(fx.work, 'rev-parse', 'HEAD');
  assert.notEqual(raced, looked);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(read(fx, '.deployed'), raced);
  assert.deepEqual(
    notified(r.calls).map(n => [n.status, n.commit]),
    [['deployed', raced]]
  );
});

test('previously failed commit: skipped quietly until a manual deploy retries it', t => {
  const fx = fixture(t);
  deployedAndUp(fx);
  const before = read(fx, '.deployed');
  const broken = push(fx, 'broken build');
  fs.writeFileSync(path.join(fx.dir, 'build-fails'), '');

  const failed = run(fx);
  assert.notEqual(failed.status, 0);
  assert.equal(read(fx, '.autodeploy-failed'), broken);
  assert.equal(read(fx, '.deployed'), before);
  assert.deepEqual(
    notified(failed.calls).map(n => [n.status, n.commit]),
    [['failed', broken]]
  );

  const skipped = run(fx);
  assert.equal(skipped.status, 0);
  assert.equal(skipped.stdout + skipped.stderr, '');
  assert.deepEqual(skipped.calls, [LOOKUP]);
  assert.equal(read(fx, '.autodeploy-failed'), broken);

  // Manual retry once the cause is fixed, then the poll is quiet again.
  fs.rmSync(path.join(fx.dir, 'build-fails'));
  assert.equal(run(fx, 'scripts/deploy.sh').status, 0);
  assert.equal(read(fx, '.deployed'), broken);
  const after = run(fx);
  assert.equal(after.stdout + after.stderr, '');
  assert.deepEqual(after.calls, [LOOKUP, PROBE]);
  assert.equal(read(fx, '.autodeploy-failed'), null);
});

test('remote lookup fails: logs it, exits nonzero, leaves the markers alone', t => {
  const fx = fixture(t);
  deployedAndUp(fx);
  push(fx, 'second');
  fs.writeFileSync(file(fx, '.autodeploy-failed'), 'f'.repeat(40) + '\n');
  git(fx.live, 'remote', 'set-url', 'origin', path.join(fx.dir, 'missing.git'));
  const markers = [read(fx, '.deployed'), read(fx, '.autodeploy-failed')];

  const r = run(fx);

  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /could not read main from origin/);
  assert.deepEqual(r.calls, [LOOKUP]);
  assert.deepEqual([read(fx, '.deployed'), read(fx, '.autodeploy-failed')], markers);
});
