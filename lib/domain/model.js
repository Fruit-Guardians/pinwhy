// Shared Pinwhy model. Imported by the CLI, server, and browser viewer.
// Keep this file free of Node-only APIs.

export const NODE_TYPES = [
  'start', 'goal', 'intent', 'observation', 'fact', 'hypothesis', 'question',
  'action', 'result', 'finding', 'vuln', 'hint', 'summary', 'note',
  // Legacy node type. New compaction events use checkpoints instead.
  'compact',
];

export const EDGE_KINDS = [
  'related-to', 'derived-from', 'supports', 'contradicts', 'depends-on',
  'proves', 'caused-by', 'refines', 'duplicates', 'supersedes', 'resolves',
  // Legacy relations remain readable.
  'derive', 'intent-chain', 'produce', 'prove',
];

export const TYPE_PREFIX = {
  start: 's', goal: 'g', intent: 'i', observation: 'o', fact: 'f',
  hypothesis: 'hy', question: 'q', action: 'a', result: 'r', finding: 'fd',
  vuln: 'v', hint: 'h', summary: 'sm', note: 'n', compact: 'c',
};

export const TYPE_LABEL = {
  start: 'Start', goal: 'Goal', intent: 'Intent', observation: 'Observation', fact: 'Fact',
  hypothesis: 'Hypothesis', question: 'Question', action: 'Action', result: 'Result',
  finding: 'Finding', vuln: 'Vulnerability', hint: 'Hint', summary: 'Summary', note: 'Note',
  compact: 'Compaction',
};

export const EDGE_LABEL = {
  'related-to': 'related', 'derived-from': 'derived from', supports: 'supports',
  contradicts: 'contradicts', 'depends-on': 'depends on', proves: 'proves',
  'caused-by': 'caused by', refines: 'refines', duplicates: 'duplicates',
  supersedes: 'supersedes', resolves: 'resolves',
  derive: 'derives', 'intent-chain': 'intent chain', produce: 'produces', prove: 'proves',
};

export const NODE_STATES = [
  'open', 'active', 'done', 'blocked', 'dead', 'confirmed', 'refuted', 'deferred',
  'superseded',
];
export const INTENT_STATUS = NODE_STATES;
export const SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'];
// Confidence is independent from workflow status and severity. A candidate can
// be active, a reproduced issue can still be under remediation, and neither
// concept should be inferred from the node type.
export const CONFIDENCE_LEVELS = ['suspected', 'static-confirmed', 'reproduced', 'confirmed'];
export const CONFIDENCE_LABEL = {
  suspected: 'Suspected',
  'static-confirmed': 'Statically confirmed',
  reproduced: 'Reproduced',
  confirmed: 'Confirmed',
};

// Format version stamped on every new event. Raise it only when an older
// release would replay the new events into a wrong graph; additive fields and
// new ops keep the version, because older releases skip what they do not know.
export const EVENT_VERSION = 1;

/** Public node dimensions are explicit; the authored event remains untouched. */
export function projectNode(node) {
  if (node == null) return null;
  return { ...node, status: node.status ?? null, severity: node.severity ?? null, confidence: node.confidence ?? null };
}

export function projectNodeMap(nodes) {
  return Object.fromEntries(Object.entries(nodes).map(([id, node]) => [id, projectNode(node)]));
}

/** Written by a newer release in a format this one cannot replay safely. */
export function isFutureEvent(ev) {
  return Number(ev?.eventVersion) > EVENT_VERSION;
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** True when a string key can safely index a graph map without touching Object.prototype. */
export function isSafeKey(value) {
  return typeof value === 'string' && value.length > 0 && !FORBIDDEN_KEYS.has(value);
}

const hasOwn = (obj, key) => Boolean(obj) && isSafeKey(key) && Object.hasOwn(obj, key);

function assignSafe(target, source, skip = []) {
  for (const key of Object.keys(source)) {
    if (FORBIDDEN_KEYS.has(key) || skip.includes(key)) continue;
    target[key] = source[key];
  }
}

export function emptyGraph() {
    return {
      meta: {},
      nodes: {},
      edges: {},
      cursors: {},
      cursorTrail: [],
      activities: {},
      checkpoints: {},
      // Node ids that were removed but still exist in the log. A removed id is
      // never handed out again: replaying history would resurrect the old node,
      // its relations, and any cursor trail pointing at it onto the new one.
      retiredIds: {},
      // Events the log held but replay could not use; lint reports them.
      // futureEvents: skipped because a newer release wrote them; unknownOps:
      // ops this release does not know, ignored rather than guessed at.
      integrity: { corruptLines: 0, rejected: 0, futureEvents: 0, unknownOps: 0 },
    };
  }

/** Replay one event onto the Pinwhy board in place. Events are the source of truth. */
export function apply(g, ev) {
  if (!ev || typeof ev !== 'object') return g;
  switch (ev.op) {
    case 'node':
      if (ev.node && typeof ev.node === 'object' && !Array.isArray(ev.node) && isSafeKey(ev.node.id) && typeof ev.node.type === 'string' && ev.node.type) {
        const clean = {};
        assignSafe(clean, ev.node);
        g.nodes[ev.node.id] = clean;
      } else if (g.integrity) g.integrity.rejected++;
      break;
    case 'edge': {
      // An edge is only meaningful between two existing, distinct nodes; a
      // damaged or hand-edited log must not leave dangling edges in the graph.
      const e = ev.edge;
      if (e && typeof e === 'object' && !Array.isArray(e) && isSafeKey(e.id) && isSafeKey(e.from) && isSafeKey(e.to) && e.from !== e.to && hasOwn(g.nodes, e.from) && hasOwn(g.nodes, e.to)) {
        const clean = {};
        assignSafe(clean, e);
        g.edges[e.id] = clean;
      } else if (g.integrity) g.integrity.rejected++;
      break;
    }
    case 'patch': {
      const n = hasOwn(g.nodes, ev.id) ? g.nodes[ev.id] : null;
      if (n && ev.set && typeof ev.set === 'object' && !Array.isArray(ev.set)) {
        // A node's identity and creation time are fixed; everything else may change.
        const skip = ['id', 'ts'];
        if (typeof ev.set.type !== 'string' || !ev.set.type) skip.push('type');
        assignSafe(n, ev.set, skip);
      }
      break;
    }
    case 'remove': {
      // A human tidying the board. The log keeps the whole history; the graph just stops showing it.
      if (ev.kind === 'edge' && hasOwn(g.edges, ev.id)) delete g.edges[ev.id];
      else if (ev.kind === 'node' && hasOwn(g.nodes, ev.id)) {
        delete g.nodes[ev.id];
        g.retiredIds[ev.id] = true;
        for (const [id, e] of Object.entries(g.edges)) if (e.from === ev.id || e.to === ev.id) delete g.edges[id];
      }
      break;
    }
    case 'cursor': {
      const c = ev.cursor;
      if (!c || typeof c !== 'object' || Array.isArray(c) || !isSafeKey(c.agentId)) break;
      const clean = {};
      assignSafe(clean, c);
      g.cursors[c.agentId] = clean;
      g.cursorTrail.push(clean);
      // Legacy projection for old viewers and exports.
      if (c.agentId === 'agent:primary') g.meta.focus = c.to || null;
      break;
    }
    case 'activity':
      if (ev.activity && typeof ev.activity === 'object' && !Array.isArray(ev.activity) && isSafeKey(ev.activity.id)) {
        const clean = {};
        assignSafe(clean, ev.activity);
        g.activities[ev.activity.id] = clean;
      }
      break;
    case 'checkpoint':
      if (ev.checkpoint && typeof ev.checkpoint === 'object' && !Array.isArray(ev.checkpoint) && isSafeKey(ev.checkpoint.id)) {
        const clean = {};
        assignSafe(clean, ev.checkpoint);
        g.checkpoints[ev.checkpoint.id] = clean;
      }
      break;
    case 'meta':
      if (ev.set && typeof ev.set === 'object' && !Array.isArray(ev.set)) assignSafe(g.meta, ev.set);
      break;
    case 'receipt':
      // Command receipts are log metadata, not logic/cursor/activity state.
      break;
    case 'reset': {
      const fresh = emptyGraph();
      // Reset replaces board state, but cannot erase diagnostics about records
      // still present in the append-only source.
      if (g.integrity) fresh.integrity = { ...g.integrity };
      return fresh;
    }
    default:
      if (g.integrity) g.integrity.unknownOps++;
      break;
  }
  return g;
}

export function applyAll(g, events) {
  // `apply` returns a fresh graph for `reset`, so its result must be kept.
  for (const ev of events) g = apply(g, ev);
  return g;
}

/** The default relation is deliberately weak; semantic links are Agent decisions. */
export function inferEdgeKind(_fromType = undefined, _toType = undefined) {
  return 'related-to';
}

/**
 * Next short id for `prefix` ("n" → n1, n2…). Existing ids set the floor; ids in
 * `retired` (nodes removed but still present in the log) are never reused, so
 * replaying history cannot graft old relations or cursors onto a new node.
 */
export function nextShortId(existing, prefix, retired = {}) {
  const re = new RegExp(`^${prefix}(\\d+)$`);
  let max = 0;
  for (const id of Object.keys(existing)) {
    const m = re.exec(id);
    if (m) max = Math.max(max, Number(m[1]));
  }
  for (const id of Object.keys(retired)) {
    const m = re.exec(id);
    if (m) max = Math.max(max, Number(m[1]));
  }
  let id = `${prefix}${max + 1}`;
  while (hasOwn(existing, id) || hasOwn(retired, id)) id = `${prefix}${Number(id.slice(prefix.length)) + 1}`;
  return id;
}

/**
 * Resolve what an Agent typed to a real id. Accepts the exact id, the form
 * copied out of a digest ("[n12]"), a case-insensitive match, or a unique prefix
 * (handy for older, long ids). Ambiguity is an error that lists the candidates.
 */
export function resolveRef(map, ref, label = 'node') {
  const raw = String(ref ?? '').trim();
  let clean = raw.replace(/^[[#@]+/, '');
  let end = clean.length;
  while (end > 0 && '],.;:)'.includes(clean[end - 1])) end -= 1;
  clean = clean.slice(0, end);
  if (!clean) throw Object.assign(new Error(`no such ${label}: ${raw}`), { code: 'not_found' });
  if (hasOwn(map, clean) && map[clean]) return clean;
  const keys = Object.keys(map);
  const lower = clean.toLowerCase();
  const ci = keys.filter((k) => k.toLowerCase() === lower);
  if (ci.length === 1) return ci[0];
  const prefixed = keys.filter((k) => k.toLowerCase().startsWith(lower));
  if (prefixed.length === 1) return prefixed[0];
  if (prefixed.length > 1) {
    const shown = prefixed.slice(0, 5).join(', ');
    throw Object.assign(new Error(`ambiguous ${label} reference "${clean}": ${shown}${prefixed.length > 5 ? ', …' : ''}`), { code: 'ambiguous_ref', candidates: prefixed.slice(0, 20) });
  }
  throw Object.assign(new Error(`no such ${label}: ${clean}`), { code: 'not_found' });
}

export function edgeId(from, to, kind) {
  return `${from}->${to}:${kind}`;
}

export function currentCursor(g, agentId = 'agent:primary') {
  const cursor = hasOwn(g.cursors, agentId) ? g.cursors[agentId] : null;
  const id = cursor?.to || (agentId === 'agent:primary' ? g.meta?.focus : null) || null;
  // A cursor on a node that has since been removed points at nothing.
  return id && hasOwn(g.nodes, id) ? id : null;
}
