import fs from 'node:fs';
import path from 'node:path';
import {
  isWithinPath,
  lstatOrNull,
  paths,
  resolveStorageLocation,
  writeFileNoFollow,
} from '../storage/layout.js';
import { replay } from '../storage/event-log.js';
import { ultraPaths } from '../ultra/ledger.js';
import { OUTPUTS } from '../domain/contracts.js';
import { renderFileResult } from './results.js';

/** Export and archive commands own file destinations without changing board records. */
export function createFileCommands({ cwd, needInitRead, readSource, refOrFail, fail, out }, { version: VERSION }) {
  async function cmdExport(args, flags) {
    needInitRead();
    const { renderExport } = await import('../exports/html.js');
    const format = flags.format || 'html';
    const extension = { html: 'html', markdown: 'md', mermaid: 'mmd', sarif: 'sarif' }[format];
    if (!extension) fail('--format must be html|markdown|mermaid|sarif');
    const abs = path.resolve(cwd(), flags.out || `pinwhy.${extension}`);
    const board = paths(cwd());
    const ultra = ultraPaths(cwd());
    const linkStat = lstatOrNull(abs);
    if (linkStat?.isSymbolicLink()) fail('Export destination cannot be a symbolic link');
    const actual = resolveStorageLocation(abs);
    const realBoardRoot = fs.realpathSync(board.root);
    if (isWithinPath(realBoardRoot, actual) || isWithinPath(board.root, abs)) {
      fail('Export files cannot be written to the board data directory');
    }
    if ([abs, actual].some((file) => file.split(path.sep).includes(path.basename(board.root)))) {
      fail('Export files cannot be written to the board data directory');
    }
    if (linkStat) {
      for (const file of [board.events, board.state, board.config, board.digest, ultra.ledger]) {
        if (!lstatOrNull(file)) continue;
        const sourceStat = fs.lstatSync(file);
        if (linkStat.dev === sourceStat.dev && linkStat.ino === sourceStat.ino) {
          fail('Export files cannot overwrite board data or aliases of its files');
        }
      }
    }
    const source = readSource(flags);
    const relatedTo = flags['related-to'] ? refOrFail(replay(cwd(), source).nodes, flags['related-to']) : undefined;
    const content = renderExport({
      cwd: cwd(), source: flags['as-of'] === undefined ? undefined : source, format, version: VERSION, query: args.join(' '),
      type: flags.type, status: flags.status, excludeStatus: flags['exclude-status'], severity: flags.sev, confidence: flags.confidence,
      tags: flags.tag, relation: flags.rel, relatedTo, sort: flags.sort, groupBy: flags['group-by'],
      maxNodes: flags['max-nodes'] === undefined ? undefined : Number(flags['max-nodes']),
    });
    writeFileNoFollow(abs, content, { label: 'export destination' });
    if (flags.json) return out(flags, { file: abs, format }, OUTPUTS.export);
    console.log(renderFileResult('export', { file: abs, format, cwd: cwd(),
      ...(source.asOf ? { asOf: source.asOf.id } : {}),
      ...(format !== 'html' && args.length ? { query: args.join(' ') } : {}),
    }));
  }
  async function cmdBackup(_args, flags) {
    needInitRead();
    const { backupBoard } = await import('../storage/backup.js');
    const result = backupBoard(cwd(), path.resolve(cwd(), flags.out));
    if (flags.json) return out(flags, result, OUTPUTS.backup);
    console.log(renderFileResult('backup', result));
  }

  async function cmdRestore(args, flags) {
    const { restoreBoard } = await import('../storage/backup.js');
    const result = restoreBoard(path.resolve(process.cwd(), args[0]), path.resolve(process.cwd(), flags.into));
    if (flags.json) return out(flags, result, OUTPUTS.restore);
    console.log(renderFileResult('restore', result));
  }
  return { cmdExport, cmdBackup, cmdRestore };
}
