// Locked write operations mutating .pinwhy/ultra/ledger.jsonl.
import path from 'node:path';
import { resolveRef } from '../domain/model.js';
import { relativizeProjectPath } from '../exports/shared-paths.js';
import { replay } from '../storage/event-log.js';
import { buildUltraSnapshot } from './gaps.js';
import { invalidValue } from './helpers.js';
import { appendUltraRecord, applyUltraRecord, assertUltraDir, LEDGER_VERSION, readUltraLedger, ultraPaths, withUltraLock } from './ledger.js';
import { DEFAULT_MAX_SLICE_LINES, scanTargetTree, sectorOfPath } from './scanner.js';
import { formatBreakCycleCommand, isFlaggingNode, parseProbeLocation, resolveSliceIds } from './slices.js';
import { appendFileNoFollow } from '../storage/layout.js';
import fs from 'node:fs';

function collectCycleWarnings(snapshot, sliceIds) {
  const touchedSet = new Set(sliceIds);
  const sliceById = new Map((snapshot.slices || []).map((item) => [item.id, item]));
  const warnings = [];
  for (const cyc of snapshot.gaps.dependencyCycles || []) {
    const targetId = cyc.sliceIds.find((id) => touchedSet.has(id));
    if (!targetId) continue;
    const target = sliceById.get(targetId);
    warnings.push({
      code: 'dependency_cycle',
      cycle: cyc.cycle,
      sliceIds: cyc.sliceIds,
      resolved: cyc.resolved,
      breakHint: target ? formatBreakCycleCommand(target, cyc.sliceIds) : cyc.breakHint,
    });
  }
  return warnings;
}

/** Sync target workspace slices into .pinwhy/ultra/ledger.jsonl under lock. */
export function syncUltra(cwd = process.cwd(), { target = null, scope = '', maxSliceLines = DEFAULT_MAX_SLICE_LINES, includeAux = false, compact = false, agent = 'agent:primary' } = {}) {
  const scanRoot = path.resolve(target || cwd);
  return withUltraLock(() => {
    const before = readUltraLedger(cwd);
    const beforeKeys = new Map(Object.values(before.slices).filter((s) => s.kind !== 'probe').map((s) => [s.key, s]));
    const scanned = scanTargetTree(scanRoot, { scope, maxSliceLines, includeAux: Boolean(includeAux) });
    const at = Date.now();
    appendUltraRecord({
      op: 'sync',
      at,
      agent,
      scope: scanned.scope,
      maxSliceLines: scanned.maxSliceLines,
      includeAux: scanned.includeAux,
      slices: scanned.slices,
    }, cwd);
    const after = readUltraLedger(cwd);
    const afterSlices = Object.values(after.slices).filter((s) => s.kind !== 'probe');

    let added = 0;
    let unchanged = 0;
    let stale = 0;
    for (const s of afterSlices) {
      const prev = beforeKeys.get(s.key);
      if (!prev) {
        if (s.status === 'stale') stale += 1;
        else added += 1;
      } else if (prev.hash === s.hash) {
        unchanged += 1;
      } else {
        stale += 1;
      }
    }
    const afterIds = new Set(afterSlices.map((s) => s.id));
    const removed = Object.values(before.slices).filter((s) => s.kind !== 'probe' && !afterIds.has(s.id)).length;
    const snapshot = buildUltraSnapshot(cwd, { compact: Boolean(compact) });

    return {
      schema: 'pinwhy.ultra-sync.v1',
      scope: scanned.scope,
      maxSliceLines: scanned.maxSliceLines,
      includeAux: scanned.includeAux,
      stats: {
        filesScanned: scanned.filesScanned,
        skippedBinary: scanned.skippedBinary,
        skippedLarge: scanned.skippedLarge,
        skippedAux: scanned.skippedAux,
        added,
        unchanged,
        stale,
        removed,
        totalActive: afterSlices.length,
      },
      snapshot,
    };
  }, cwd);
}

const MAX_ULTRA_TEXT = { title: 1000, sector: 200, at: 1000, note: 20000, reason: 4000 };

function assertUltraLength(value, field) {
  const str = String(value ?? '');
  if (str.length > MAX_ULTRA_TEXT[field]) {
    throw invalidValue(`${field} exceeds maximum length of ${MAX_ULTRA_TEXT[field]} characters`);
  }
  return str;
}

/** Add dynamic check/test probes for Swarm enumeration and mid-audit fission. */
export function addUltraProbes(cwd = process.cwd(), { titles = [], sector = '', at = '', dependsOn = [], agent = 'agent:primary' } = {}) {
  const cleanTitles = [].concat(titles || []).map((t) => assertUltraLength(t, 'title').trim()).filter(Boolean);
  if (!cleanTitles.length) throw invalidValue('At least one probe title is required');
  assertUltraLength(at, 'at');
  const parsedAt = parseProbeLocation(at);
  if (parsedAt?.path) {
    const relPath = relativizeProjectPath(parsedAt.path, cwd);
    if (relPath !== null) parsedAt.path = relPath;
  }
  const cleanSector = assertUltraLength(sector, 'sector').trim();
  const resolvedSector = cleanSector || (parsedAt?.path ? sectorOfPath(parsedAt.path) : 'general');
  const depTokens = [].concat(dependsOn || []).map((d) => String(d ?? '').trim()).filter(Boolean);

  return withUltraLock(() => {
    const ledger = readUltraLedger(cwd);
    const beforeIds = new Set(Object.keys(ledger.slices || {}));
    const resolvedDeps = depTokens.length ? resolveSliceIds(ledger, depTokens, { cwd }) : [];
    const probes = cleanTitles.map((title) => ({
      title,
      sector: resolvedSector,
      ...(parsedAt?.path ? { path: parsedAt.path, startLine: parsedAt.startLine, endLine: parsedAt.endLine } : {}),
      ...(resolvedDeps.length ? { dependsOn: resolvedDeps } : {}),
    }));
    appendUltraRecord({
      op: 'probe',
      at: Date.now(),
      agent,
      probes,
    }, cwd);
    const nextSnapshot = buildUltraSnapshot(cwd);
    const added = (nextSnapshot.slices || []).filter((s) => s.kind === 'probe' && !beforeIds.has(s.id));
    const warnings = collectCycleWarnings(nextSnapshot, added.map((s) => s.id));
    return {
      schema: 'pinwhy.ultra-add.v1',
      added,
      summary: nextSnapshot.summary,
      ...(warnings.length ? { warnings } : {}),
    };
  }, cwd);
}

/** Mark one or more slices or probes reviewed after careful inspection/testing. */
export function markUltraDone(cwd = process.cwd(), { sliceIds = [], note = '', refs = [], dependsOn = [], status = null, allowSector = false, agent = 'agent:primary' } = {}) {
  const inputs = [].concat(sliceIds || []).filter(Boolean);
  if (!inputs.length) throw invalidValue('At least one slice ID is required');
  if (status && !['cleared', 'flagged', 'excluded'].includes(status)) {
    throw invalidValue(`Invalid slice review status: ${status}; expected cleared, flagged, or excluded`);
  }

  return withUltraLock(() => {
    const ledger = readUltraLedger(cwd);
    const resolvedIds = resolveSliceIds(ledger, inputs, { allowSector, cwd });
    const graph = replay(cwd);
    const resolvedRefs = [];
    for (const ref of [].concat(refs || []).filter(Boolean)) {
      resolvedRefs.push(resolveRef(graph.nodes || {}, ref, 'node'));
    }

    const rawDeps = [].concat(dependsOn || []).filter(Boolean).map((d) => String(d).trim()).filter(Boolean);
    const clearDeps = rawDeps.some((d) => d === 'none' || d === '-');
    const depTokens = rawDeps.filter((d) => d !== 'none' && d !== '-');
    const resolvedDeps = depTokens.length ? resolveSliceIds(ledger, depTokens, { cwd }) : null;
    const selfDepIds = resolvedDeps ? resolvedIds.filter((id) => resolvedDeps.includes(id)) : [];

    const at = Date.now();
    const reviewedHashes = {};
    for (const id of resolvedIds) reviewedHashes[id] = ledger.slices[id].hash;

    const trimmedNote = typeof note === 'string' ? assertUltraLength(note, 'note').trim() : '';

    // Merge refs / dependsOn per slice so follow-up marks never silently erase prior links.
    const updated = [];
    for (const id of resolvedIds) {
      const prev = ledger.slices[id];
      const mergedRefs = [...new Set([...(prev.refs || []), ...resolvedRefs])];
      const baseDeps = clearDeps ? [] : (prev.dependsOn || []);
      const mergedDeps = resolvedDeps
        ? [...new Set([...baseDeps, ...resolvedDeps.filter((d) => d !== id)])]
        : [...baseDeps];
      const explicitStatus = Boolean(status);
      const hasFlaggingRef = mergedRefs.some((refId) => isFlaggingNode(graph.nodes?.[refId]));
      const finalStatus = status || (hasFlaggingRef ? 'flagged' : 'cleared');
      const finalNote = trimmedNote || prev.note || '';
      appendUltraRecord({
        op: 'review',
        at,
        agent,
        sliceIds: [id],
        status: finalStatus,
        ...(explicitStatus ? { explicitStatus: true } : {}),
        note: finalNote,
        refs: mergedRefs,
        dependsOn: mergedDeps,
        reviewedHashes: { [id]: reviewedHashes[id] },
      }, cwd);
    }

    const warnings = selfDepIds.map((id) => ({
      code: 'self_dependency_ignored',
      sliceIds: [id],
      cycle: [id, id],
      resolved: true,
      breakHint: null,
    }));
    const nextSnapshot = buildUltraSnapshot(cwd);
    warnings.push(...collectCycleWarnings(nextSnapshot, resolvedIds));
    for (const id of resolvedIds) {
      const s = (nextSnapshot.slices || []).find((item) => item.id === id);
      if (s) updated.push(s);
    }
    return {
      schema: 'pinwhy.ultra-done.v1',
      updated,
      summary: nextSnapshot.summary,
      ...(warnings.length ? { warnings } : {}),
    };
  }, cwd);
}

/** Explicitly exclude out-of-scope slices, files, or sectors with a documented rationale. */
export function excludeUltraSlices(cwd = process.cwd(), { sliceIds = [], note = '', agent = 'agent:primary' } = {}) {
  const res = markUltraDone(cwd, {
    sliceIds,
    note,
    status: 'excluded',
    allowSector: true,
    agent,
  });
  return {
    schema: 'pinwhy.ultra-exclude.v1',
    excluded: res.updated,
    summary: res.summary,
  };
}

/** Reopen reviewed slices back to pending for fresh inspection. */
export function reopenUltraSlices(cwd = process.cwd(), { sliceIds = [], reason = '', agent = 'agent:primary' } = {}) {
  const inputs = [].concat(sliceIds || []).filter(Boolean);
  if (!inputs.length) throw invalidValue('At least one slice ID is required');
  const cleanReason = assertUltraLength(reason, 'reason').trim();
  return withUltraLock(() => {
    const ledger = readUltraLedger(cwd);
    const resolvedIds = resolveSliceIds(ledger, inputs, { cwd });
    appendUltraRecord({
      op: 'reopen',
      at: Date.now(),
      agent,
      sliceIds: resolvedIds,
      reason: cleanReason,
    }, cwd);
    const nextSnapshot = buildUltraSnapshot(cwd);
    return {
      schema: 'pinwhy.ultra-reopen.v1',
      reopened: resolvedIds.map((id) => (nextSnapshot.slices || []).find((s) => s.id === id)).filter(Boolean),
      summary: nextSnapshot.summary,
    };
  }, cwd);
}

/** Reset the Ultra coverage ledger without affecting the main reasoning board. */
export function resetUltra(cwd = process.cwd(), { agent = 'agent:primary' } = {}) {
  return withUltraLock(() => {
    appendUltraRecord({ op: 'reset', at: Date.now(), agent }, cwd);
    return { schema: 'pinwhy.ultra-reset.v1', reset: true };
  }, cwd);
}

const MAX_ULTRA_BATCH_OPS = 500;

function expandUltraAliases(tokens, aliasMap) {
  return [].concat(tokens || []).flatMap((raw) => String(raw ?? '').split(',')).map((item) => item.trim()).filter(Boolean).map((token) => {
    if (!token.startsWith('$')) return token;
    const key = token.slice(1);
    if (!aliasMap.has(key)) throw invalidValue(`Unknown batch $ref "${token}"`);
    return aliasMap.get(key);
  });
}

/**
 * Execute multiple heterogeneous Ultra probe/review/exclude/reopen operations atomically
 * under a single lock, validating all references before writing to .pinwhy/ultra/ledger.jsonl.
 */
export function batchUltra(cwd = process.cwd(), { ops = [], checkOnly = false, compact = false, agent = 'agent:primary' } = {}) {
  if (!Array.isArray(ops) || ops.length === 0) throw invalidValue('batch requires at least one operation');
  if (ops.length > MAX_ULTRA_BATCH_OPS) throw invalidValue(`batch exceeds maximum of ${MAX_ULTRA_BATCH_OPS} operations`);

  return withUltraLock(() => {
    const state = readUltraLedger(cwd);
    const graph = replay(cwd);
    const records = [];
    const aliasMap = new Map();
    const addedIds = [];
    const updatedIds = [];
    const reopenedIds = [];
    const selfDepIds = [];
    let now = Date.now();

    for (let idx = 0; idx < ops.length; idx += 1) {
      const item = ops[idx];
      const prefix = `op #${idx + 1}`;
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw invalidValue(`${prefix}: expected an operation object`);
      }
      const opKind = String(item.op || '').trim();
      const opAgent = typeof item.agent === 'string' && item.agent.trim() ? item.agent.trim() : agent;
      const atTs = now++;

      try {
        if (opKind === 'add' || opKind === 'probe') {
          const rawTitles = item.titles !== undefined ? item.titles : item.title;
          const cleanTitles = [].concat(rawTitles || []).map((t) => assertUltraLength(t, 'title').trim()).filter(Boolean);
          if (!cleanTitles.length) throw invalidValue('add requires title or titles');
          if (item.ref !== undefined && cleanTitles.length !== 1) {
            throw invalidValue('add with "ref" must declare exactly one title');
          }
          assertUltraLength(item.at || '', 'at');
          const parsedAt = parseProbeLocation(item.at || '');
          if (parsedAt?.path) {
            const relPath = relativizeProjectPath(parsedAt.path, cwd);
            if (relPath !== null) parsedAt.path = relPath;
          }
          const cleanSector = assertUltraLength(item.sector || '', 'sector').trim();
          const resolvedSector = cleanSector || (parsedAt?.path ? sectorOfPath(parsedAt.path) : 'general');
          const depTokens = expandUltraAliases(item.dependsOn, aliasMap);
          const resolvedDeps = depTokens.length ? resolveSliceIds(state, depTokens, { cwd }) : [];
          const beforeIds = new Set(Object.keys(state.slices || {}));
          const record = {
            op: 'probe',
            at: atTs,
            agent: opAgent,
            probes: cleanTitles.map((title) => ({
              title,
              sector: resolvedSector,
              ...(parsedAt?.path ? { path: parsedAt.path, startLine: parsedAt.startLine, endLine: parsedAt.endLine } : {}),
              ...(resolvedDeps.length ? { dependsOn: resolvedDeps } : {}),
            })),
          };
          applyUltraRecord(state, record);
          records.push(record);
          const newIds = Object.keys(state.slices).filter((id) => !beforeIds.has(id));
          addedIds.push(...newIds);
          if (typeof item.ref === 'string' && item.ref.trim() && newIds[0]) {
            const refKey = item.ref.trim().replace(/^\$/, '');
            if (['__proto__', 'constructor', 'prototype'].includes(refKey)) {
              throw invalidValue(`Invalid batch ref "${refKey}"`);
            }
            if (aliasMap.has(refKey)) throw invalidValue(`Duplicate batch ref "${refKey}"`);
            aliasMap.set(refKey, newIds[0]);
          }
          continue;
        }

        if (opKind === 'done' || opKind === 'review' || opKind === 'exclude') {
          const isExclude = opKind === 'exclude';
          const rawTargets = item.ids ?? item.slices ?? item.sliceIds ?? item.id ?? item.slice;
          const targetTokens = expandUltraAliases(rawTargets, aliasMap);
          if (!targetTokens.length) throw invalidValue(`${opKind} requires id or ids`);
          const explicitStatusValue = isExclude ? 'excluded' : (item.status ? String(item.status).trim() : null);
          if (explicitStatusValue && !['cleared', 'flagged', 'excluded'].includes(explicitStatusValue)) {
            throw invalidValue(`Invalid slice review status: ${explicitStatusValue}; expected cleared, flagged, or excluded`);
          }
          const resolvedIds = resolveSliceIds(state, targetTokens, { allowSector: isExclude, cwd });
          const rawRefs = item.refs !== undefined ? [].concat(item.refs).flatMap((r) => String(r ?? '').split(',')) : [];
          const resolvedRefs = rawRefs.map((r) => r.trim()).filter(Boolean).map((ref) => resolveRef(graph.nodes || {}, ref, 'node'));

          const rawDeps = expandUltraAliases(item.dependsOn, aliasMap);
          const clearDeps = rawDeps.some((d) => d === 'none' || d === '-');
          const depTokens = rawDeps.filter((d) => d !== 'none' && d !== '-');
          const resolvedDeps = depTokens.length ? resolveSliceIds(state, depTokens, { cwd }) : null;
          if (resolvedDeps) {
            for (const id of resolvedIds) {
              if (resolvedDeps.includes(id)) selfDepIds.push(id);
            }
          }
          const trimmedNote = typeof item.note === 'string' ? assertUltraLength(item.note, 'note').trim() : '';
          for (const id of resolvedIds) {
            const prev = state.slices[id];
            const mergedRefs = [...new Set([...(prev.refs || []), ...resolvedRefs])];
            const baseDeps = clearDeps ? [] : (prev.dependsOn || []);
            const mergedDeps = resolvedDeps
              ? [...new Set([...baseDeps, ...resolvedDeps.filter((d) => d !== id)])]
              : [...baseDeps];
            const explicitStatus = Boolean(explicitStatusValue);
            const hasFlaggingRef = mergedRefs.some((refId) => isFlaggingNode(graph.nodes?.[refId]));
            const finalStatus = explicitStatusValue || (hasFlaggingRef ? 'flagged' : 'cleared');
            const finalNote = trimmedNote || prev.note || '';
            const record = {
              op: 'review',
              at: atTs,
              agent: opAgent,
              sliceIds: [id],
              status: finalStatus,
              ...(explicitStatus ? { explicitStatus: true } : {}),
              note: finalNote,
              refs: mergedRefs,
              dependsOn: mergedDeps,
              reviewedHashes: { [id]: prev.hash },
            };
            applyUltraRecord(state, record);
            records.push(record);
            updatedIds.push(id);
          }
          continue;
        }

        if (opKind === 'reopen') {
          const rawTargets = item.ids ?? item.slices ?? item.sliceIds ?? item.id ?? item.slice;
          const targetTokens = expandUltraAliases(rawTargets, aliasMap);
          if (!targetTokens.length) throw invalidValue('reopen requires id or ids');
          const resolvedIds = resolveSliceIds(state, targetTokens, { cwd });
          const record = {
            op: 'reopen',
            at: atTs,
            agent: opAgent,
            sliceIds: resolvedIds,
            reason: typeof item.reason === 'string' ? assertUltraLength(item.reason, 'reason').trim() : '',
          };
          applyUltraRecord(state, record);
          records.push(record);
          reopenedIds.push(...resolvedIds);
          continue;
        }

        throw invalidValue(`Unsupported batch op "${opKind || '<empty>'}"; expected add, done, exclude, or reopen`);
      } catch (error) {
        if (error?.message && !error.message.startsWith(`${prefix}:`)) {
          error.message = `${prefix}: ${error.message}`;
        }
        throw error;
      }
    }

    const refsOut = Object.fromEntries(aliasMap);
    if (checkOnly) {
      return {
        schema: 'pinwhy.ultra-batch.v1',
        valid: true,
        checked: ops.length,
        addedIds: [...new Set(addedIds)],
        updatedIds: [...new Set(updatedIds)],
        reopenedIds: [...new Set(reopenedIds)],
        refs: refsOut,
      };
    }

    const p = ultraPaths(cwd);
    if (!assertUltraDir(cwd, { allowMissing: true })) fs.mkdirSync(p.dir, { recursive: true });
    const serialized = `${records.map((rec) => JSON.stringify({ ledgerVersion: LEDGER_VERSION, ...rec })).join('\n')}\n`;
    appendFileNoFollow(p.ledger, serialized, { label: 'ultra ledger' });

    const warnings = [...new Set(selfDepIds)].map((id) => ({
      code: 'self_dependency_ignored',
      sliceIds: [id],
      cycle: [id, id],
      resolved: true,
      breakHint: null,
    }));
    const fullSnapshot = buildUltraSnapshot(cwd);
    const touchedIds = [...new Set([...addedIds, ...updatedIds])];
    warnings.push(...collectCycleWarnings(fullSnapshot, touchedIds));

    return {
      schema: 'pinwhy.ultra-batch.v1',
      applied: ops.length,
      addedIds: [...new Set(addedIds)],
      updatedIds: [...new Set(updatedIds)],
      reopenedIds: [...new Set(reopenedIds)],
      refs: refsOut,
      summary: fullSnapshot.summary,
      ...(compact ? {} : {}),
      ...(warnings.length ? { warnings } : {}),
    };
  }, cwd);
}
