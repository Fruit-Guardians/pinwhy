import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { normalizeConfig } from '../src/config.js';
import { selectScope } from '../src/scope.js';
import { temporary, board, execution } from './helpers.js';

test('default runtime uses current and no project is enabled implicitly', () => {
  const c = normalizeConfig({}, { XDG_DATA_HOME: '/fixture/data' });
  assert.equal(c.runtimeCli, '/fixture/data/pinwhy/current/bin/pinwhy.js');
  assert.deepEqual(c.projects, []);
  assert.equal(c.autoDiscover, false);
  assert.ok(Object.isFrozen(c.projects));
});

for (const input of [null, [], { autoInit: true }, { projects: {} }, { runtimeCli: 'relative' }, { timeoutMs: 0 }, { maxOutputBytes: Infinity }, { projects: [{ workspace: '/x', typo: true }] }, { projects: [{ workspace: '/x' }, { workspace: '/x' }] }]) {
  test(`reject invalid configuration ${JSON.stringify(input)}`, () => assert.throws(() => normalizeConfig(input)));
}

test('Session is mandatory; there is no process cwd fallback', async () => {
  await assert.rejects(selectScope(normalizeConfig(), { signal: new AbortController().signal }), { code: 'SESSION_REQUIRED' });
});

test('empty configuration and uninitialized boards have no filesystem side effects', async (t) => {
  const root = await temporary(t);
  const project = path.join(root, 'empty');
  await fs.mkdir(project);
  await assert.rejects(selectScope(normalizeConfig(), execution(project)), { code: 'NOT_ENABLED' });
  await assert.rejects(selectScope(normalizeConfig({ projects: [{ workspace: project }] }), execution(project)), { code: 'BOARD_NOT_INITIALIZED' });
  assert.deepEqual(await fs.readdir(project), []);
});

test('original workspace anchors the board and each Session has its own identity', async (t) => {
  const root = await temporary(t), a = await board(root, 'a'), b = await board(root, 'b');
  const config = normalizeConfig({ projects: [{ workspace: a }, { workspace: b }] });
  const exec = execution(a);
  exec.agent.session.currentDirectory = b;
  assert.deepEqual(await selectScope(config, exec), { boardRoot: a, workspace: a, agentId: 'dsh:session-a' });
  assert.equal((await selectScope(config, execution(b, 'child'))).agentId, 'dsh:child');
});

test('nested project takes precedence; sibling prefix is not containment', async (t) => {
  const root = await temporary(t), parent = await board(root, 'repo'), nested = await board(parent, 'child'), sibling = await board(root, 'repo-extra');
  const config = normalizeConfig({ projects: [{ workspace: parent }, { workspace: nested }] });
  assert.equal((await selectScope(config, execution(nested))).boardRoot, nested);
  await assert.rejects(selectScope(config, execution(sibling)), { code: 'NOT_ENABLED' });
});

test('subdirectory Session finds only its explicit configured board, not a new child board', async (t) => {
  const root = await temporary(t), parent = await board(root), child = await board(parent, 'child');
  assert.equal((await selectScope(normalizeConfig({ projects: [{ workspace: parent }] }), execution(child))).boardRoot, parent);
});

test('symlink aliases cannot silently choose different boards', async (t) => {
  const root = await temporary(t), a = await board(root), alias = path.join(root, 'alias');
  await fs.symlink(a, alias);
  const c = normalizeConfig({ projects: [{ workspace: a }, { workspace: alias }] });
  await assert.rejects(selectScope(c, execution(a)), { code: 'AMBIGUOUS_PROJECT' });
});

test('explicit boardRoot and missing unrelated workspace are supported', async (t) => {
  const root = await temporary(t), a = await board(root, 'a'), b = await board(root, 'b');
  const config = normalizeConfig({ projects: [{ workspace: '/nonexistent-dsh-pinwhy' }, { workspace: a, boardRoot: b }] });
  assert.equal((await selectScope(config, execution(a))).boardRoot, b);
});

test('auto-discovery requires explicit opt-in before finding an initialized ancestor board', async (t) => {
  const root = await temporary(t), project = await board(root, 'auto-project');
  const sub = path.join(project, 'src/sub');
  await fs.mkdir(sub, { recursive: true });
  await assert.rejects(selectScope(normalizeConfig(), execution(project)), { code: 'NOT_ENABLED' });
  await assert.rejects(selectScope(normalizeConfig(), execution(sub)), { code: 'NOT_ENABLED' });
  // Directly in board root
  const scope1 = await selectScope(normalizeConfig({ autoDiscover: true }), execution(project));
  assert.equal(scope1.boardRoot, project);
  // In a subdirectory of board root
  const scope2 = await selectScope(normalizeConfig({ autoDiscover: true }), execution(sub));
  assert.equal(scope2.boardRoot, project);
  // When autoDiscover is disabled
  await assert.rejects(selectScope(normalizeConfig({ autoDiscover: false }), execution(project)), { code: 'NOT_ENABLED' });
});

test('symlinked .pinwhy or events.jsonl escaping boardRoot is rejected in both configured and autoDiscover modes', async (t) => {
  const root = await temporary(t);
  const victim = await board(root, 'victim');
  const attacker = path.join(root, 'attacker');
  const attacker2 = path.join(root, 'attacker2');
  await fs.mkdir(attacker);
  await fs.mkdir(path.join(attacker2, '.pinwhy'), { recursive: true });
  await fs.symlink(path.join(victim, '.pinwhy'), path.join(attacker, '.pinwhy'));
  await fs.symlink(path.join(victim, '.pinwhy', 'events.jsonl'), path.join(attacker2, '.pinwhy', 'events.jsonl'));

  await assert.rejects(selectScope(normalizeConfig({ projects: [{ workspace: attacker }] }), execution(attacker)), { code: 'BOARD_NOT_INITIALIZED' });
  await assert.rejects(selectScope(normalizeConfig({ projects: [{ workspace: attacker2 }] }), execution(attacker2)), { code: 'BOARD_NOT_INITIALIZED' });
  await assert.rejects(selectScope(normalizeConfig({ autoDiscover: true }), execution(attacker)), { code: 'NOT_ENABLED' });
  await assert.rejects(selectScope(normalizeConfig({ autoDiscover: true }), execution(attacker2)), { code: 'NOT_ENABLED' });
});
