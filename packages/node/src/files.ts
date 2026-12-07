import fs from 'node:fs';
import path from 'node:path';
import type { FileTreeEntry } from '@cortex/protocol';
import type { WorkspaceGuard } from './security.js';

const IGNORED_DIRS = new Set(['.git', 'node_modules', 'dist', '.next', '.turbo', '.cache', '__pycache__', '.venv']);

export class FileService {
  constructor(private readonly guard: WorkspaceGuard) {}

  roots(): { roots: string[] } {
    return { roots: this.guard.roots };
  }

  listFiles(rawCwd: string, subpath = '', maxDepth = 3): { cwd: string; entries: FileTreeEntry[] } {
    const { cwd, abs } = subpath ? this.guard.assertPathInside(rawCwd, subpath) : { cwd: this.guard.assertCwd(rawCwd), abs: this.guard.assertCwd(rawCwd) };
    const entries: FileTreeEntry[] = [];
    const MAX_ENTRIES = 600;

    const walk = (dir: string, depth: number) => {
      if (depth > maxDepth || entries.length >= MAX_ENTRIES) return;
      let items: fs.Dirent[];
      try {
        items = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      items.sort((a, b) => {
        if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
      for (const item of items) {
        if (entries.length >= MAX_ENTRIES) break;
        if (item.isSymbolicLink()) continue;
        if (IGNORED_DIRS.has(item.name)) continue;
        const full = path.join(dir, item.name);
        const rel = path.relative(cwd, full).split(path.sep).join('/');
        if (item.isDirectory()) {
          entries.push({ name: item.name, path: rel, type: 'dir' });
          walk(full, depth + 1);
        } else if (item.isFile()) {
          let size: number | undefined;
          try {
            size = fs.statSync(full).size;
          } catch {
            size = undefined;
          }
          entries.push({ name: item.name, path: rel, type: 'file', size });
        }
      }
    };

    walk(abs, 1);
    return { cwd, entries };
  }

  readFile(rawCwd: string, relPath: string): { path: string; content: string; truncated: boolean } {
    const { abs, rel } = this.guard.assertPathInside(rawCwd, relPath);
    const st = fs.statSync(abs);
    if (!st.isFile()) throw new Error('Kein reguläre Datei');
    const MAX_READ = 180 * 1024;
    const readLen = Math.min(st.size, MAX_READ);
    const fd = fs.openSync(abs, 'r');
    try {
      const buf = Buffer.alloc(readLen);
      fs.readSync(fd, buf, 0, readLen, 0);
      if (buf.includes(0)) {
        throw new Error('Binärdatei kann nicht als Text angezeigt werden');
      }
      return { path: rel, content: buf.toString('utf8'), truncated: st.size > MAX_READ };
    } finally {
      fs.closeSync(fd);
    }
  }
}
