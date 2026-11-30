// Live server: serves the viewer, the graph snapshot, and an SSE stream that
// ticks whenever the event log grows.

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getReceipt } from './store.js';
import { isInitialized } from './storage/board.js';
import { assertBoardRoot, assertRegularOrAbsent, isWithinPath, writeFileNoFollow } from './storage/layout.js';
import { replay, readEvents, readEventsAsOf } from './storage/event-log.js';
import { buildAgentContext } from './queries/context.js';
import { buildNodeHistory, buildCheckpointChanges } from './queries/history.js';
import { resolvePort, viewerRuntimePath, viewerUrl } from './services/viewer.js';
import { buildGraphSnapshot } from './queries/snapshot.js';
import { json, jsonError, requestGuard } from './http/request.js';
import { handleWrite } from './http/write.js';
import { createGraphStream } from './http/graph-stream.js';
import { createUltraStream } from './http/ultra-stream.js';
import { buildUltraSnapshot } from './ultra/engine.js';
import { buildInfo } from './release/build-info.js';
import { checkForUpdates } from './release/update.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(HERE, '..', 'public');
const REAL_PUBLIC_DIR = fs.existsSync(PUBLIC_DIR) ? fs.realpathSync(PUBLIC_DIR) : PUBLIC_DIR;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

// A host may embed the viewer under a token prefix. The prefix is matched as one
// literal path, so it must arrive already normalized: no dot segments, empty
// segments, query, fragment, backslash, whitespace or percent-encoding.
const BASE_SEGMENT = /^[A-Za-z0-9._~-]+$/;

function invalidBasePath(value) {
  return Object.assign(new Error(
    `Invalid --base-path ${JSON.stringify(value)}; expected one normalized absolute path such as /pinwhy-viewer/<token>/ with no dot segments, query, fragment, backslash or percent-encoding`,
  ), { code: 'invalid_value' });
}

/** `''` (the root) or one `/segment/…/` prefix the viewer answers under. */
export function normalizeBasePath(value) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string') throw invalidBasePath(value);
  let base = value.startsWith('/') ? value : `/${value}`;
  if (!base.endsWith('/')) base = `${base}/`;
  if (base === '/') return '';
  if (base.length > 512 || /[\s\x00-\x1f\x7f\\?#%]/.test(base)) throw invalidBasePath(value);
  const segments = base.slice(1, -1).split('/');
  if (segments.some((segment) => !BASE_SEGMENT.test(segment) || segment === '.' || segment === '..')) {
    throw invalidBasePath(value);
  }
  return base;
}

/** The whole log, or the prefix ending at `?asOf=<checkpoint>`; a read never writes. */
function readSourceAt(cwd, url) {
  return url.searchParams.has('asOf') ? readEventsAsOf(cwd, url.searchParams.get('asOf')) : readEvents(cwd);
}

/** A bad `asOf` names itself, so the viewer can tell it from a missing `since`. */
function asOfError(error) {
  if (error.asOf === undefined) return null;
  if (error.code === 'ambiguous_ref') return { error: error.message, code: 'ambiguous_ref', asOf: error.asOf, candidates: error.candidates };
  return { error: 'checkpoint_not_found', asOf: error.asOf };
}

function resolveMountPath(res, url, basePath) {
  if (!basePath) return url.pathname;
  // The page itself is only reachable at the prefix; a host proxy forwards the same path.
  if (url.pathname === basePath.slice(0, -1)) {
    res.writeHead(308, { Location: `${basePath}${url.search}`, 'Cache-Control': 'no-store' });
    res.end();
    return null;
  }
  if (!url.pathname.startsWith(basePath)) {
    json(res, 404, { error: 'not_found' });
    return null;
  }
  // Everything below handles paths relative to the mount point.
  const p = url.pathname.slice(basePath.length - 1);
  url.pathname = p; // write handlers route on the same relative path
  return p;
}

function serveStatic(p, res, { ephemeral = false } = {}) {
  const file = p === '/' ? '/index.html' : p;
  const abs = path.join(PUBLIC_DIR, path.normalize(file).replace(/^(\.\.[/\\])+/, ''));
  if (!isWithinPath(PUBLIC_DIR, abs)) {
    res.writeHead(403);
    return res.end('forbidden');
  }
  let st = null;
  let real = null;
  try {
    st = fs.lstatSync(abs);
    if (st.isSymbolicLink() || !st.isFile()) st = null;
    else {
      real = fs.realpathSync(abs);
      if (!isWithinPath(REAL_PUBLIC_DIR, real)) {
        res.writeHead(403);
        return res.end('forbidden');
      }
    }
  } catch { /* missing asset returns 404 */ }
  if (!st || !real) {
    res.writeHead(404);
    return res.end('not found');
  }
  const ext = path.extname(real);
  const headers = {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    ...(!ephemeral ? {
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "frame-ancestors 'none'",
    } : {}),
  };
  res.writeHead(200, headers);
  // A vanished or unreadable file must answer 404/500, never kill the server.
  fs.createReadStream(real).on('error', () => {
    if (!res.headersSent) res.writeHead(500);
    res.end('read error');
  }).pipe(res);
}

function serveReceipt(res, url, cwd) {
  const requestId = url.searchParams.get('requestId');
  if (requestId === null || requestId === '') return json(res, 400, { error: 'request_id_required' });
  try {
    const receipt = getReceipt(requestId, cwd);
    if (!receipt) return json(res, 404, { error: 'receipt_not_found', requestId });
    return json(res, 200, { schema: 'pinwhy.receipt-response.v1', readOnly: true, prescriptive: false, receipt });
  } catch (error) {
    return json(res, error.status || 400, { error: error.message });
  }
}

function serveProjection(res, url, cwd, paramKey, project, detailKey) {
  const value = url.searchParams.get(paramKey)?.trim();
  if (!value) return json(res, 400, { error: `${paramKey}_required` });
  try {
    const source = readSourceAt(cwd, url);
    return json(res, 200, project(source.events, value, source));
  } catch (error) {
    return json(res, error.status || 400, asOfError(error) ?? { error: error.message, [detailKey]: value });
  }
}

function serveContext(res, url, cwd) {
  try {
    const source = readSourceAt(cwd, url);
    const g = replay(cwd, source);
    const focus = url.searchParams.get('focus') || null;
    if (focus && !Object.hasOwn(g.nodes, focus)) return json(res, 404, { error: 'focus_not_found', focus });
    return json(res, 200, buildAgentContext(g, {
      agentId: url.searchParams.get('agent') || 'agent:primary',
      focus,
      depth: url.searchParams.get('depth') ?? 2,
      budgetTokens: url.searchParams.get('budget') ?? 4000,
      since: url.searchParams.get('since') ?? undefined,
      events: url.searchParams.has('since') ? source.events : undefined,
      maxItems: url.searchParams.get('limit') ?? undefined,
    }));
  } catch (error) {
    return json(res, error.status || 400, asOfError(error) ?? { error: error.message });
  }
}

function serveSnapshot(res, url, cwd, readOnly, build, digestOnly) {
  try {
    const source = url.searchParams.has('asOf') ? readSourceAt(cwd, url) : undefined;
    const snap = buildGraphSnapshot(cwd, { writable: !readOnly, build, source });
    return json(res, 200, digestOnly ? { digest: snap.digest } : snap);
  } catch (error) {
    return json(res, error.status || 500, asOfError(error) ?? { error: error.message });
  }
}

function serveUltra(res, url, cwd) {
  try {
    const source = url.searchParams.has('asOf') ? readSourceAt(cwd, url) : undefined;
    return json(res, 200, buildUltraSnapshot(cwd, { source }));
  } catch (error) {
    return json(res, error.status || 500, asOfError(error) ?? { error: error.message });
  }
}

function createApiRoutes({ cwd, readOnly, build, instanceId, graphStream, ultraStream }) {
  return {
    '/api/status': (_req, res) => json(res, 200, { cwd, readOnly, pid: process.pid, build, ...(instanceId ? { instanceId } : {}) }),
    '/api/update': (_req, res) => {
      checkForUpdates({ currentVersion: build.version })
        .then((result) => json(res, 200, result))
        .catch((error) => json(res, 502, { error: error.message }));
    },
    '/events': (req, res) => {
      try { graphStream.subscribe(req, res); }
      catch (error) { json(res, 500, { error: error.message }); }
    },
    '/ultra-events': (req, res) => {
      try { ultraStream.subscribe(req, res); }
      catch (error) { json(res, 500, { error: error.message }); }
    },
    '/api/receipt': (_req, res, url) => serveReceipt(res, url, cwd),
    '/api/history': (_req, res, url) => serveProjection(res, url, cwd, 'node', buildNodeHistory, 'nodeId'),
    '/api/changes': (_req, res, url) => serveProjection(res, url, cwd, 'since', buildCheckpointChanges, 'since'),
    '/api/context': (_req, res, url) => serveContext(res, url, cwd),
    '/api/graph': (_req, res, url) => serveSnapshot(res, url, cwd, readOnly, build, false),
    '/api/digest': (_req, res, url) => serveSnapshot(res, url, cwd, readOnly, build, true),
    '/api/ultra': (_req, res, url) => serveUltra(res, url, cwd),
  };
}

export function startServer({ cwd = process.cwd(), port, open = false, readOnly = false, ephemeral = false, basePath = '', author = 'human' } = {}) {
  // A host-embedded viewer is a read-only projection; it may never edit the board.
  if (ephemeral && !readOnly) throw new Error('An ephemeral viewer requires readOnly: true');
  if (ephemeral && open) throw new Error('An ephemeral viewer cannot open a system browser');
  // An embedded viewer defaults to an OS-chosen port and consults no project configuration.
  port = resolvePort({ cwd, port: ephemeral && port === undefined ? 0 : port, allowZero: port !== undefined || ephemeral });
  basePath = normalizeBasePath(basePath);
  if (!isInitialized(cwd)) {
    throw new Error('The current directory has no .pinwhy/; run pinwhy init first');
  }
  cwd = fs.realpathSync(cwd);
  const build = buildInfo();
  const instanceId = ephemeral ? null : crypto.randomBytes(16).toString('hex');
  const graphStream = createGraphStream(cwd, { writable: !readOnly });
  const ultraStream = createUltraStream(cwd);
  const routes = createApiRoutes({ cwd, readOnly, build, instanceId, graphStream, ultraStream });
  let listenPort = 0;

  const cleanupRuntime = () => {
    process.off('exit', cleanupRuntime);
    if (!instanceId) return;
    try {
      const runtimeFile = viewerRuntimePath(cwd);
      assertBoardRoot(cwd);
      const st = assertRegularOrAbsent(runtimeFile, { allowMissing: true, label: 'viewer runtime' });
      if (!st) return;
      const existing = JSON.parse(fs.readFileSync(runtimeFile, 'utf8'));
      if (existing?.instanceId === instanceId) fs.unlinkSync(runtimeFile);
    } catch { /* best-effort runtime cleanup */ }
  };
  if (instanceId) process.once('exit', cleanupRuntime);

  const server = http.createServer((req, res) => {
    const activePort = listenPort || server.address()?.port;
    if (!activePort) return json(res, 503, { error: 'server_unavailable' });
    const rawUrl = req.url;
    if (typeof rawUrl !== 'string' || !rawUrl.startsWith('/') || rawUrl.startsWith('//')) {
      return json(res, 400, { error: 'invalid_url' });
    }
    const hostGuard = requestGuard(req, activePort, { ephemeral });
    if (!hostGuard.ok && hostGuard.error === 'host_not_allowed') {
      return json(res, hostGuard.status, { error: hostGuard.error });
    }
    let url;
    try {
      url = new URL(rawUrl, `http://${req.headers.host}`);
    } catch {
      return json(res, 400, { error: 'invalid_url' });
    }
    const p = resolveMountPath(res, url, basePath);
    if (p === null) return;
    const guard = requestGuard(req, activePort, { pathname: p, ephemeral });
    if (!guard.ok) return json(res, guard.status, { error: guard.error });

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      if (!p.startsWith('/api/')) return json(res, 404, { error: 'not_found' });
      if (readOnly) return json(res, 403, { error: 'read_only' });
      handleWrite(req, res, url, cwd, author).catch((error) => jsonError(req, res, error));
      return;
    }

    if (Object.hasOwn(routes, p)) return routes[p](req, res, url);
    return serveStatic(p, res, { ephemeral });
  });

  server.on('close', () => {
    cleanupRuntime();
    graphStream.close();
    ultraStream.close();
  });

  return new Promise((resolve, reject) => {
    server.once('error', (error) => {
      cleanupRuntime();
      graphStream.close();
      ultraStream.close();
      reject(error);
    });
    server.listen(port, '127.0.0.1', () => {
      listenPort = server.address().port;
      if (instanceId) {
        try {
          assertBoardRoot(cwd);
          writeFileNoFollow(viewerRuntimePath(cwd), JSON.stringify({
            pid: process.pid, port: listenPort, instanceId, startedAt: Date.now(),
          }, null, 2), { mode: 0o600, label: 'viewer runtime' });
        } catch { /* allow read-only host environments where .pinwhy is unmodifiable */ }
      }
      const addr = `${viewerUrl(listenPort)}${basePath}`;
      if (open) {
        import('node:child_process').then(({ execFile }) => {
          const opener = process.platform === 'darwin' ? 'open'
            : process.platform === 'win32' ? path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'rundll32.exe')
              : 'xdg-open';
          const openerArgs = process.platform === 'win32' ? ['url.dll,FileProtocolHandler', addr] : [addr];
          execFile(opener, openerArgs, { cwd: os.tmpdir() }, () => { /* ignore browser open failure */ });
        });
      }
      resolve(server);
    });
  });
}
