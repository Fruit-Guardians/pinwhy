import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveNodeBinary } from '../hooks/index.js';
import { resolvePort } from './viewer.js';
import { LABEL, readOptional, runNative, serviceState } from './common.js';

const ILLEGAL_XML_AND_LINE = /[\x00-\x08\x0B\x0C\x0E-\x1F\r\n]/;
const KNOWN_PLIST_KEYS = new Set([
  'Label', 'ProgramArguments', 'WorkingDirectory', 'EnvironmentVariables',
  'PINWHY_CWD', 'RunAtLoad', 'KeepAlive', 'StandardOutPath', 'StandardErrorPath',
]);

function assertSafePlistPath(value, label) {
  if (typeof value !== 'string' || !path.posix.isAbsolute(value) || ILLEGAL_XML_AND_LINE.test(value)) {
    throw new Error(`Invalid launchd ${label} path`);
  }
  return value;
}

function xml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function unescapeXml(value) {
  return value.replace(/&(amp|lt|gt|quot|apos);/g, (_, entity) =>
    ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" })[entity]);
}

function plistString(raw, key) {
  const value = new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`).exec(raw)?.[1];
  return value === undefined ? null : unescapeXml(value);
}

function plistKeys(raw) {
  return [...raw.matchAll(/<key>([^<]*)<\/key>/g)].map((match) => unescapeXml(match[1]));
}

function plistProgram(raw) {
  const args = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(raw)?.[1] || '';
  return [...args.matchAll(/<string>([^<]*)<\/string>/g)].map((match) => unescapeXml(match[1]));
}

function plistPort(programArgs) {
  const index = programArgs.indexOf('--port');
  const value = index >= 0 ? programArgs[index + 1] : undefined;
  if (value === undefined || !/^\d+$/.test(value)) return null;
  try {
    return resolvePort({ port: value });
  } catch {
    return null;
  }
}

export function renderLaunchAgent({ cwd, cli, node = resolveNodeBinary(), port, home = os.homedir() }) {
  assertSafePlistPath(cwd, 'WorkingDirectory');
  assertSafePlistPath(cli, 'CLI');
  assertSafePlistPath(node, 'Node');
  port = resolvePort({ cwd, port });
  const logDir = path.join(home, 'Library', 'Logs', 'pinwhy');
  const log = path.join(logDir, 'workspace.log');
  const err = path.join(logDir, 'workspace.err.log');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(node)}</string>
    <string>${xml(cli)}</string>
    <string>serve</string>
    <string>--port</string>
    <string>${Number(port)}</string>
  </array>
  <key>WorkingDirectory</key><string>${xml(cwd)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PINWHY_CWD</key><string>${xml(cwd)}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(err)}</string>
</dict>
</plist>
`;
}

async function bootstrapService(ctl, domain, file) {
  let failure;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (attempt) await new Promise((resolve) => setTimeout(resolve, 150 * attempt));
    try {
      ctl(['bootstrap', domain, file]);
      return;
    } catch (error) { failure = error; }
  }
  throw failure;
}

/** Create the macOS launchd service adapter. */
export function createLaunchdService({ run = runNative, home = os.homedir(), uid = process.getuid?.() } = {}) {
  const file = path.join(home, 'Library', 'LaunchAgents', `${LABEL}.plist`);
  const logDir = path.join(home, 'Library', 'Logs', 'pinwhy');
  const domain = `gui/${uid}`;
  const target = `${domain}/${LABEL}`;
  const ctl = (args) => run('launchctl', args);

  const unload = () => {
    try { ctl(['bootout', target]); }
    catch (error) { if (error.status !== 113 && error.status !== 3) throw error; }
  };

  return {
    mode: 'launchd',
    file,
    defaultMode: 0o644,
    stagedName: 'replacement.plist',
    recoveryName: 'original.plist',
    render: (config) => renderLaunchAgent({ ...config, home }),
    status({ cwd = process.cwd() } = {}) {
      const buf = readOptional(file);
      const raw = buf ? buf.toString('utf8') : '';
      const owner = raw ? plistString(raw, 'WorkingDirectory') : null;
      const envCwd = raw ? plistString(raw, 'PINWHY_CWD') : null;
      const program = raw ? plistProgram(raw) : [];
      const parsedPort = plistPort(program);
      const keys = raw ? plistKeys(raw) : [];
      const managed = !!buf && plistString(raw, 'Label') === LABEL
        && program.length === 5
        && path.posix.isAbsolute(program[0])
        && path.posix.isAbsolute(program[1]) && /\/bin\/pinwhy\.js$/.test(program[1])
        && program[2] === 'serve'
        && program[3] === '--port'
        && parsedPort !== null
        && !!owner && path.posix.isAbsolute(owner) && !ILLEGAL_XML_AND_LINE.test(owner)
        && envCwd === owner
        && keys.length > 0 && keys.every((key) => KNOWN_PLIST_KEYS.has(key));
      let loaded = false;
      let running = false;
      try {
        const output = ctl(['print', target]);
        loaded = true;
        running = /^\s*state\s*=\s*running\s*$/m.test(output);
      } catch (error) {
        if (error.status !== 113 && error.status !== 3) throw error;
      }
      const [node, cli] = managed ? program : [];
      return serviceState({
        mode: 'launchd',
        file,
        cwd,
        configured: !!buf,
        managed,
        loaded,
        running,
        config: managed ? { cwd: owner, port: parsedPort, node, cli } : null,
      });
    },
    deactivate(previous = {}) {
      if (previous.loaded) unload();
    },
    async activate(_config, start) {
      fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });
      if (start) await bootstrapService(ctl, domain, file);
    },
    async restore(previous) {
      if (previous.loaded) await bootstrapService(ctl, domain, file);
    },
    remove() { /* snapshot holds launchd state without temp staging files */ },
  };
}
