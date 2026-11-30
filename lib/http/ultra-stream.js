// SSE stream for Pinwhy Ultra: pushes updated Ultra snapshots when either
// .pinwhy/events.jsonl or .pinwhy/ultra/ledger.jsonl changes.
import fs from 'node:fs';
import { paths } from '../storage/layout.js';
import { ultraPaths } from '../ultra/ledger.js';
import { buildUltraSnapshot } from '../ultra/engine.js';

const PING = ': ping\n\n';
const MAX_CLIENTS = 32;
const BLOCKED_TIMEOUT_MS = 30000;

function stamp(file) {
  try {
    const st = fs.statSync(file);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return 'none';
  }
}

export function createUltraStream(cwd) {
  const eventsFile = paths(cwd).events;
  const ledgerFile = ultraPaths(cwd).ledger;
  const clients = new Map();
  let poll = null;
  let heartbeat = null;
  let lastSig = null;

  const signature = () => `${stamp(eventsFile)}|${stamp(ledgerFile)}`;
  const frame = () => `event: ultra\ndata: ${JSON.stringify(buildUltraSnapshot(cwd))}\n\n`;

  function stopTimers() {
    clearInterval(poll);
    clearInterval(heartbeat);
    poll = heartbeat = null;
  }

  function remove(client) {
    clients.delete(client.res);
    client.res.off('close', client.close);
    client.res.off('drain', client.drain);
    client.pending = null;
    if (!clients.size) stopTimers();
  }

  function send(client, data) {
    if (client.res.destroyed || client.res.writableEnded) {
      remove(client);
      return;
    }
    if (client.blocked) {
      if (data !== PING) client.pending = data;
      return;
    }
    try {
      client.blocked = !client.res.write(data);
      client.blockedSince = client.blocked ? Date.now() : 0;
    } catch {
      remove(client);
      client.res.destroy();
    }
  }

  function tick() {
    if (!clients.size) return;
    try {
      const sig = signature();
      if (sig === lastSig) return;
      const data = frame();
      lastSig = sig;
      for (const client of clients.values()) send(client, data);
    } catch { /* Wait for next readable tick. */ }
  }

  function subscribe(_req, res) {
    if (clients.size >= MAX_CLIENTS) {
      res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ error: 'too_many_streams' }));
      return;
    }
    const first = clients.size === 0;
    const sig = first ? signature() : null;
    const data = frame();
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff',
      'Cross-Origin-Resource-Policy': 'same-origin',
    });
    const client = { res, blocked: false, blockedSince: 0, pending: null, close: null, drain: null };
    client.close = () => remove(client);
    client.drain = () => {
      client.blocked = false;
      client.blockedSince = 0;
      const pending = client.pending;
      client.pending = null;
      if (pending !== null) send(client, pending);
    };
    clients.set(res, client);
    res.once('close', client.close);
    res.on('drain', client.drain);
    send(client, data);
    if (first && clients.size) {
      lastSig = sig;
      poll = setInterval(tick, 250);
      heartbeat = setInterval(() => {
        const now = Date.now();
        for (const entry of clients.values()) {
          if (entry.blocked && entry.blockedSince && now - entry.blockedSince > BLOCKED_TIMEOUT_MS) {
            remove(entry);
            entry.res.destroy();
            continue;
          }
          send(entry, PING);
        }
      }, 15000);
    }
  }

  function close() {
    for (const client of clients.values()) {
      remove(client);
      client.res.end();
    }
    stopTimers();
  }

  return { subscribe, close };
}
