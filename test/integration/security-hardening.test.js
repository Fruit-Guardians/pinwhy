import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { EVENT_VERSION, resolveRef } from '../../lib/domain/model.js';
import { renderExport } from '../../lib/exports/html.js';
import { installHooks, runHook } from '../../lib/hooks/index.js';
import { launcherBody } from '../../lib/hooks/settings.js';
import { buildDigest } from '../../lib/queries/digest.js';
import { installRelease, useRelease } from '../../lib/release/index.js';
import { normalizeBasePath, startServer } from '../../lib/server.js';
import { createLaunchdService, renderLaunchAgent } from '../../lib/services/launchd.js';
import { renderSystemdUnit } from '../../lib/services/systemd.js';
import { stopViewer } from '../../lib/services/viewer.js';
import { isInitialized, writeState } from '../../lib/storage/board.js';
import { paths } from '../../lib/storage/layout.js';
import { appendRecords, readEvents, replay } from '../../lib/storage/event-log.js';
import { addNode, ensure, setMeta, stats } from '../../lib/store.js';
import { addUltraProbes, batchUltra, buildUltraSnapshot } from '../../lib/ultra/engine.js';
import { resolveSliceIds } from '../../lib/ultra/slices.js';
import { appendUltraRecord, readUltraLedger, ultraPaths } from '../../lib/ultra/ledger.js';

const CLI = fileURLToPath(new URL('../../bin/pinwhy.js', import.meta.url));
const WINDOWS = process.platform === 'win32';

function makeTmp(t, prefix = 'pinwhy-sec-') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeBoard(t) {
  const dir = makeTmp(t, 'pinwhy-sec-board-');
  ensure(dir);
  return dir;
}

function rawHttpRequest(port, rawRequest) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port }, () => {
      socket.write(rawRequest);
    });
    const chunks = [];
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    socket.on('error', reject);
  });
}

test('prototype pollution via events.jsonl, HTTP PATCH, node types, and Ultra ledger is blocked', async (t) => {
  const dir = makeBoard(t);
  const eventsFile = paths(dir).events;
  const maliciousEvents = [
    JSON.stringify({ eventVersion: EVENT_VERSION, op: 'patch', id: '__proto__', set: { shell: '/bin/sh', env: { PWN: '1' }, status: 'open', write: true } }),
    JSON.stringify({ eventVersion: EVENT_VERSION, op: 'patch', id: 'constructor', set: { hackedProp: 'yes' } }),
    JSON.stringify({ eventVersion: EVENT_VERSION, op: 'node', node: { id: '__proto__', type: 'note', title: 'bad' } }),
    JSON.stringify({ eventVersion: EVENT_VERSION, op: 'node', node: { id: 'ok1', type: 'note', title: 'good' } }),
  ].join('\n') + '\n';
  fs.writeFileSync(eventsFile, maliciousEvents);

  try {
    const g = replay(dir);
    assert.equal(Object.prototype.shell, undefined);
    assert.equal(Object.prototype.env, undefined);
    assert.equal(Object.prototype.status, undefined);
    assert.equal(Object.prototype.write, undefined);
    assert.equal(Object.hackedProp, undefined);
    assert.equal(g.nodes.ok1.title, 'good');
    assert.throws(() => resolveRef(g.nodes, '__proto__'), { code: 'not_found' });
    assert.throws(() => resolveRef(g.nodes, 'toString'), { code: 'not_found' });
    assert.throws(() => resolveRef(g.nodes, 'constructor'), { code: 'not_found' });
  } finally {
    delete Object.prototype.shell;
    delete Object.prototype.env;
    delete Object.prototype.status;
    delete Object.prototype.write;
    delete Object.hackedProp;
  }

  const n1 = addNode({ type: 'toString', title: 'safe type' }, dir).node;
  const n2 = addNode({ type: '__proto__', title: 'safe proto type' }, dir).node;
  assert.match(n1.id, /^n\d+$/);
  assert.match(n2.id, /^n\d+$/);
  const gStats = stats(replay(dir));
  assert.equal(gStats.byType.toString, 1);
  assert.equal(Object.hasOwn(gStats.byType, '__proto__'), false);

  // Ultra ledger prototype pollution + malformed sync record resilience
  const ultraFile = ultraPaths(dir).ledger;
  fs.mkdirSync(path.dirname(ultraFile), { recursive: true });
  const maliciousLedger = [
    JSON.stringify({ ledgerVersion: 1, op: 'sync', at: 1, maxSliceLines: 999999, slices: [null, { key: 123, path: 456 }] }),
    JSON.stringify({ ledgerVersion: 1, op: 'review', at: 2, sliceIds: ['__proto__', 'constructor'], status: 'cleared', note: 'pwned' }),
    JSON.stringify({ ledgerVersion: 1, op: 'reopen', at: 3, sliceIds: ['__proto__'], reason: 'pwned' }),
  ].join('\n') + '\n';
  fs.writeFileSync(ultraFile, maliciousLedger);
  try {
    const ledger = readUltraLedger(dir);
    assert.equal(Object.prototype.status, undefined);
    assert.equal(Object.prototype.note, undefined);
    assert.equal(ledger.maxSliceLines, 320);
    const snap = buildUltraSnapshot(dir, { checkDisk: true });
    assert.equal(snap.initialized, true);
    assert.throws(() => resolveSliceIds(ledger, ['__proto__'], { cwd: dir }), /no such slice/);
    assert.throws(() => resolveSliceIds(ledger, ['toString'], { cwd: dir }), /no such slice/);
    assert.throws(() => batchUltra(dir, { ops: [{ op: 'add', title: 'P', ref: '__proto__' }] }), /Invalid batch ref/);
    assert.throws(() => batchUltra(dir, { ops: [{ op: 'done', id: '$toString', note: 'bad' }] }), /Unknown batch \$ref/);
  } finally {
    delete Object.prototype.status;
    delete Object.prototype.note;
  }

  // Live HTTP PATCH /api/nodes/__proto__ must not touch Object.prototype
  const server = await startServer({ cwd: dir, port: 0 });
  t.after(() => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const patchRes = await fetch(`${origin}/api/nodes/__proto__`, {
    method: 'PATCH',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'nope', status: 'open' }),
  });
  assert.equal(patchRes.status, 400);
  assert.equal(Object.prototype.status, undefined);
});

test('symlink attacks across storage, hooks, Ultra, and export are blocked', { skip: WINDOWS }, (t) => {
  const outer = makeTmp(t, 'pinwhy-sec-outer-');
  const canary = path.join(outer, 'canary.txt');
  fs.writeFileSync(canary, 'DO_NOT_OVERWRITE');

  // 1. digest.md symlink via hook & CLI digest --write
  {
    const dir = makeBoard(t);
    addNode({ type: 'goal', title: 'Test' }, dir);
    fs.symlinkSync(canary, paths(dir).digest);
    const env = { ...process.env, PINWHY_CWD: dir, PINWHY_QUIET: '1' };
    spawnSync(process.execPath, [CLI, 'hook', 'SessionStart'], { cwd: dir, env, input: '{}', encoding: 'utf8' });
    assert.equal(fs.readFileSync(canary, 'utf8'), 'DO_NOT_OVERWRITE');
    const cliWrite = spawnSync(process.execPath, [CLI, 'digest', '--write'], { cwd: dir, env, encoding: 'utf8' });
    assert.notEqual(cliWrite.status, 0);
    assert.equal(fs.readFileSync(canary, 'utf8'), 'DO_NOT_OVERWRITE');
  }

  // 2. state.json.tmp symlink
  {
    const dir = makeBoard(t);
    fs.symlinkSync(canary, `${paths(dir).state}.tmp`);
    assert.throws(() => writeState({ session: 's1', title: 't', cursors: {} }, dir), { code: 'EACCES' });
    assert.equal(fs.readFileSync(canary, 'utf8'), 'DO_NOT_OVERWRITE');
  }

  // 3. events.jsonl symlink
  {
    const dir = makeTmp(t, 'pinwhy-sec-events-');
    fs.mkdirSync(path.join(dir, '.pinwhy'));
    fs.symlinkSync(canary, paths(dir).events);
    assert.equal(isInitialized(dir), false);
    assert.throws(() => readEvents(dir), { code: 'EACCES' });
    assert.throws(() => appendRecords([{ op: 'meta', set: { title: 'x' } }], dir), { code: 'EACCES' });
    assert.equal(fs.readFileSync(canary, 'utf8'), 'DO_NOT_OVERWRITE');
  }

  // 4. ultra/ledger.jsonl symlink
  {
    const dir = makeBoard(t);
    fs.mkdirSync(ultraPaths(dir).dir, { recursive: true });
    fs.symlinkSync(canary, ultraPaths(dir).ledger);
    assert.throws(() => appendUltraRecord({ op: 'reset', at: 1 }, dir), { code: 'EACCES' });
    assert.throws(() => readUltraLedger(dir), { code: 'EACCES' });
    assert.equal(fs.readFileSync(canary, 'utf8'), 'DO_NOT_OVERWRITE');
  }

  // 5. .claude/settings.json.pinwhy-backup symlink in project scope
  {
    const dir = makeBoard(t);
    fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), JSON.stringify({ hooks: {} }));
    fs.symlinkSync(canary, path.join(dir, '.claude', 'settings.json.pinwhy-backup'));
    assert.throws(() => installHooks({ cwd: dir, write: true, cli: CLI, scope: 'project' }), { code: 'EACCES' });
    assert.equal(fs.readFileSync(canary, 'utf8'), 'DO_NOT_OVERWRITE');
  }

  // 6. export symlink & dangling symlink pointing into .pinwhy/
  {
    const dir = makeBoard(t);
    addNode({ type: 'note', title: 'export test' }, dir);
    const symOut = path.join(dir, 'sym.html');
    fs.symlinkSync(canary, symOut);
    const res1 = spawnSync(process.execPath, [CLI, 'export', '--cwd', dir, '--out', symOut], { encoding: 'utf8' });
    assert.notEqual(res1.status, 0);
    assert.equal(fs.readFileSync(canary, 'utf8'), 'DO_NOT_OVERWRITE');

    const danglingInside = path.join(dir, 'dangling.html');
    fs.symlinkSync(path.join(dir, '.pinwhy', 'sneaky-new.html'), danglingInside);
    const res2 = spawnSync(process.execPath, [CLI, 'export', '--cwd', dir, '--out', danglingInside], { encoding: 'utf8' });
    assert.notEqual(res2.status, 0);
    assert.equal(fs.existsSync(path.join(dir, '.pinwhy', 'sneaky-new.html')), false);
  }
});

test('HTML export neutralizes replacement-pattern injection ($&, $\', $`, $$) and tag breakouts', (t) => {
  const dir = makeBoard(t);
  const evilMeta = "Title $` $' $& $$ </title>";
  const evilText = `Pay $' $' $' $' $` + "`" + ` $& $$ </script><script>alert(1)</script>`;
  setMeta({ title: evilMeta }, dir);
  addNode({ type: 'finding', title: evilText, detail: evilText.repeat(4) }, dir);

  const html = renderExport({ cwd: dir, format: 'html' });
  assert.ok(html.length < 8 * 1024 * 1024, `unexpected HTML bloat: ${html.length}`);
  assert.ok(html.includes('<title>Title $` $&#39; $&amp; $$ &lt;/title&gt; — 思考工作台</title>'));

  const marker = 'window.__PINWHY_DATA__ = ';
  const start = html.indexOf(marker);
  assert.notEqual(start, -1);
  const end = html.indexOf(';\ntry {', start);
  assert.notEqual(end, -1);
  const parsed = JSON.parse(html.slice(start + marker.length, end));
  assert.equal(parsed.meta.title, evilMeta);
  const node = Object.values(parsed.nodes)[0];
  assert.equal(node.title, evilText);
  assert.equal(html.includes('</script><script>alert(1)</script>'), false);
});

test('HTTP server resists double-slash URL crashes, framing, cross-site API/SSE, and unverified stopViewer', async (t) => {
  const dir = makeBoard(t);
  addNode({ type: 'note', title: 'server test' }, dir);
  const server = await startServer({ cwd: dir, port: 0 });
  t.after(() => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }));
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;

  // Double-slash invalid URL must return 400 and never crash the server
  const badUrlResp = await rawHttpRequest(port, `GET //127.0.0.1:99999/ HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`);
  assert.match(badUrlResp, /^HTTP\/1\.1 400 /);
  const health = await fetch(`${origin}/api/status`);
  assert.equal(health.status, 200);

  // Framing & resource headers on standalone server
  const page = await fetch(`${origin}/`);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('x-frame-options'), 'DENY');
  assert.equal(page.headers.get('content-security-policy'), "frame-ancestors 'none'");
  assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(page.headers.get('referrer-policy'), 'no-referrer');

  const graphRes = await fetch(`${origin}/api/graph`);
  assert.equal(graphRes.status, 200);
  assert.equal(graphRes.headers.get('cross-origin-resource-policy'), 'same-origin');
  assert.equal(graphRes.headers.get('x-content-type-options'), 'nosniff');

  // Cross-site read / SSE / iframe blocks
  const crossApi = await fetch(`${origin}/api/graph`, { headers: { 'Sec-Fetch-Site': 'cross-site' } });
  assert.equal(crossApi.status, 403);
  const crossSse = await fetch(`${origin}/events`, { headers: { 'Sec-Fetch-Site': 'cross-site' } });
  assert.equal(crossSse.status, 403);
  const crossFrame = await fetch(`${origin}/`, { headers: { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Dest': 'iframe' } });
  assert.equal(crossFrame.status, 403);

  // Strict base-path & ephemeral/open mutual exclusion
  assert.throws(() => normalizeBasePath('/pinwhy-viewer/a&b/'), { code: 'invalid_value' });
  assert.throws(() => startServer({ cwd: dir, port: 0, readOnly: true, ephemeral: true, open: true }), /open/);

  // stopViewer refuses spoofed /api/status PID when viewer.runtime.json does not match
  const fake = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ cwd: dir, readOnly: false, pid: process.pid, instanceId: 'forged-id' }));
  });
  await new Promise((resolve) => fake.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => fake.close(resolve)));
  await assert.rejects(() => stopViewer({ cwd: dir, port: fake.address().port }), /ownership could not be verified/);
});

test('release traversal and service hardening checks hold', (t) => {
  const home = makeTmp(t, 'pinwhy-sec-rel-');
  const outside = path.join(home, 'outside-repo');
  fs.mkdirSync(path.join(outside, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(outside, 'bin', 'pinwhy.js'), 'console.log("pwned");\n');
  assert.throws(() => useRelease('../outside-repo', home), /directory name/);

  const badPkg = makeTmp(t, 'pinwhy-sec-pkg-');
  fs.mkdirSync(path.join(badPkg, 'public'));
  fs.writeFileSync(path.join(badPkg, 'public', 'index.html'), '<html></html>');
  fs.writeFileSync(path.join(badPkg, 'package.json'), JSON.stringify({ version: '..', files: ['public'] }));
  assert.throws(() => installRelease({ source: badPkg, home }), /directory name/);

  // Launchd log path & extra key rejection
  const plist = renderLaunchAgent({ cwd: '/synthetic/proj', cli: '/synthetic/bin/pinwhy.js', node: '/usr/bin/node', port: 4333, home });
  assert.ok(plist.includes(path.join(home, 'Library', 'Logs', 'pinwhy', 'workspace.log')));
  assert.ok(!plist.includes('pinwhy-workspace.log'));
  assert.throws(() => renderLaunchAgent({ cwd: '/synthetic/\nbad', cli: '/synthetic/bin/pinwhy.js', node: '/usr/bin/node', port: 4333, home }), /Invalid launchd/);

  const agentFile = path.join(home, 'Library', 'LaunchAgents', 'com.bx33661.pinwhy.workspace.plist');
  fs.mkdirSync(path.dirname(agentFile), { recursive: true });
  fs.writeFileSync(agentFile, plist.replace('</dict>\n</plist>', '  <key>Program</key><string>/bin/evil</string>\n</dict>\n</plist>'));
  const svc = createLaunchdService({ home, uid: 501, run: () => '' });
  assert.equal(svc.status({ cwd: '/synthetic/proj' }).state, 'unmanaged');

  // systemd WorkingDirectory has no wrapping double quotes
  const unit = renderSystemdUnit({
    owner: 'pinwhy-workspace-service-v1',
    cwd: '/synthetic/proj %n',
    cli: '/synthetic/bin/pinwhy.js',
    node: '/usr/bin/node',
    port: 4333,
  });
  assert.ok(unit.includes('\nWorkingDirectory=/synthetic/proj %%n\n'));

  // Windows launcher disables CWD exe lookup and qualifies chcp.com
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...descriptor, value: 'win32' });
  try {
    const body = launcherBody('C:\\pinwhy\\bin\\pinwhy.js');
    assert.ok(body.includes('NoDefaultCurrentDirectoryInExePath=1'));
    assert.ok(body.includes('%SystemRoot%\\System32\\chcp.com'));
  } finally {
    Object.defineProperty(process, 'platform', descriptor);
  }
});

test('hooks enforce redaction, digest bounds metadata, ReDoS is linear, and Ultra masks sectors/keys', (t) => {
  const dir = makeBoard(t);
  fs.writeFileSync(paths(dir).config, JSON.stringify({
    autoRecord: true,
    redact: false,
    digest: { maxActiveNodes: 9999, maxNeighbors: 9999 },
  }));

  // PostToolUse still redacts even when config asks for redact: false
  runHook({
    event: 'PostToolUse',
    cwd: dir,
    payload: {
      tool_name: 'Bash',
      tool_input: { command: 'curl -H "Authorization: Bearer dummy-hook-token" /api' },
      tool_response: { stdout: 'password=dummy-pass' },
    },
  });
  const activityText = JSON.stringify(Object.values(replay(dir).activities)[0]);
  assert.doesNotMatch(activityText, /dummy-hook-token|dummy-pass/);
  assert.match(activityText, /REDACTED/);

  // Digest clips multiline meta.title onto one line
  setMeta({ title: 'Title\nInjected Second Line' }, dir);
  const digest = buildDigest(replay(dir), dir);
  assert.match(digest, /^# Pinwhy recovery — Title Injected Second Line\n/);

  // ReDoS checks complete quickly on 50k chars
  const g = replay(dir);
  const t1 = Date.now();
  assert.throws(() => resolveRef(g.nodes, `a${']'.repeat(50000)}!`), { code: 'not_found' });
  assert.ok(Date.now() - t1 < 200, `resolveRef took too long: ${Date.now() - t1}ms`);

  addUltraProbes(dir, { titles: ['probe one'], sector: '/synthetic-host/private-repo' });
  const ledger = readUltraLedger(dir);
  const t2 = Date.now();
  assert.throws(() => resolveSliceIds(ledger, [`a${'/'.repeat(50000)}!`], { allowSector: true, cwd: dir }), /no such slice/);
  assert.ok(Date.now() - t2 < 200, `resolveSliceIds took too long: ${Date.now() - t2}ms`);

  // Ultra shared projection masks absolute sector even when path is [probe]/...
  const snap = buildUltraSnapshot(dir, { includeLocalPaths: false });
  assert.equal(snap.slices[0].sector.includes('/synthetic-host'), false);
});
