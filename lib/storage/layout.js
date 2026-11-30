// The board's on-disk layout and symlink-safe file primitives shared by storage readers and writers.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const PINWHY_DIR = '.pinwhy';

export function paths(cwd = process.cwd()) {
  const root = path.join(cwd, PINWHY_DIR);
  return {
    cwd, root,
    events: path.join(root, 'events.jsonl'),
    state: path.join(root, 'state.json'),
    config: path.join(root, 'config.json'),
    digest: path.join(root, 'digest.md'),
    lock: path.join(root, 'lock'),
  };
}

export function lstatOrNull(targetPath) {
  try {
    return fs.lstatSync(targetPath);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export function isWithinPath(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function resolveStorageLocation(targetPath) {
  let ancestor = path.resolve(targetPath);
  const suffix = [];
  while (!lstatOrNull(ancestor)) {
    suffix.unshift(path.basename(ancestor));
    const parent = path.dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  return path.join(fs.realpathSync(ancestor), ...suffix);
}

export function assertRealDirectory(dir, { allowMissing = false, label = 'directory' } = {}) {
  const stat = lstatOrNull(dir);
  if (!stat) {
    if (allowMissing) return null;
    throw Object.assign(new Error(`Missing ${label}: ${dir}`), { code: 'ENOENT' });
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw Object.assign(new Error(`Refusing non-directory or symbolic link ${label}: ${dir}`), { code: 'EACCES' });
  }
  return stat;
}

export function assertRegularOrAbsent(file, { allowMissing = true, label = 'file' } = {}) {
  const stat = lstatOrNull(file);
  if (!stat) {
    if (allowMissing) return null;
    throw Object.assign(new Error(`Missing ${label}: ${file}`), { code: 'ENOENT' });
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw Object.assign(new Error(`Refusing symbolic link or non-regular ${label}: ${file}`), { code: 'EACCES' });
  }
  return stat;
}

export function assertBoardRoot(cwd, { allowMissing = false } = {}) {
  return assertRealDirectory(paths(cwd).root, { allowMissing, label: '.pinwhy directory' });
}

export function assertContainedRealPath(baseDir, targetPath, { label = 'target' } = {}) {
  const baseAbs = path.resolve(baseDir);
  const realBase = fs.realpathSync(baseAbs);
  const targetAbs = path.resolve(targetPath);
  if (!isWithinPath(baseAbs, targetAbs)) {
    throw Object.assign(new Error(`Refusing ${label} outside ${baseDir}: ${targetPath}`), { code: 'EACCES' });
  }
  const rel = path.relative(baseAbs, targetAbs);
  const parts = rel ? rel.split(path.sep).filter(Boolean) : [];
  let cursor = baseAbs;
  for (let i = 0; i < parts.length; i += 1) {
    cursor = path.join(cursor, parts[i]);
    const st = lstatOrNull(cursor);
    if (!st) break;
    if (st.isSymbolicLink()) {
      throw Object.assign(new Error(`Refusing symbolic link in ${label}: ${cursor}`), { code: 'EACCES' });
    }
    if (i < parts.length - 1 && !st.isDirectory()) {
      throw Object.assign(new Error(`Expected directory component in ${label}: ${cursor}`), { code: 'ENOTDIR' });
    }
  }
  const realTarget = resolveStorageLocation(targetAbs);
  if (!isWithinPath(realBase, realTarget)) {
    throw Object.assign(new Error(`Refusing ${label} escaping ${baseDir}: ${targetPath}`), { code: 'EACCES' });
  }
}

export function openReadNoFollow(file, label = 'file') {
  const expected = assertRegularOrAbsent(file, { allowMissing: false, label });
  const fd = fs.openSync(file, 'r');
  try {
    const actual = fs.fstatSync(fd);
    if (!actual.isFile() || actual.dev !== expected.dev || actual.ino !== expected.ino) {
      throw Object.assign(new Error(`Refusing changed or non-regular ${label}: ${file}`), { code: 'EACCES' });
    }
    return fd;
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

export function openReadWriteNoFollow(file, label = 'file') {
  const expected = assertRegularOrAbsent(file, { allowMissing: false, label });
  const fd = fs.openSync(file, 'r+');
  try {
    const actual = fs.fstatSync(fd);
    if (!actual.isFile() || actual.dev !== expected.dev || actual.ino !== expected.ino) {
      throw Object.assign(new Error(`Refusing changed or non-regular ${label}: ${file}`), { code: 'EACCES' });
    }
    return fd;
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

export function readFileNoFollow(file, encoding = null, label = 'file') {
  const fd = openReadNoFollow(file, label);
  try {
    const buf = fs.readFileSync(fd);
    return encoding ? buf.toString(encoding) : buf;
  } finally {
    fs.closeSync(fd);
  }
}

export function readTextNoFollow(file, label = 'file') {
  const fd = openReadNoFollow(file, label);
  try {
    return fs.readFileSync(fd).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

export function writeFileNoFollow(file, data, { mode = undefined, label = 'file' } = {}) {
  assertRegularOrAbsent(file, { allowMissing: true, label });
  fs.writeFileSync(file, data, mode !== undefined ? { mode } : undefined);
}

export function appendFileNoFollow(file, data, { label = 'file' } = {}) {
  assertRegularOrAbsent(file, { allowMissing: true, label });
  fs.appendFileSync(file, data);
}

export function writeFileAtomicNoFollow(file, data, { tmpPath = null, mode = undefined, label = 'file' } = {}) {
  assertRegularOrAbsent(file, { allowMissing: true, label });
  const tmp = tmpPath || `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  assertRegularOrAbsent(tmp, { allowMissing: true, label: `${label} temp file` });
  try {
    fs.writeFileSync(tmp, data, mode !== undefined ? { mode } : undefined);
    assertRegularOrAbsent(tmp, { allowMissing: false, label: `${label} temp file` });
    assertRegularOrAbsent(file, { allowMissing: true, label });
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch { /* best-effort temp cleanup */ }
    throw error;
  }
}
