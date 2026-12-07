import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export class WorkspaceAccessError extends Error {
  readonly code = 'workspace_forbidden';
  readonly status = 403;
  constructor(message: string) {
    super(message);
  }
}

function expandHome(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) {
    return path.join(os.homedir(), p.slice(2));
  }
  return p;
}

function isWithin(target: string, root: string): boolean {
  if (target === root) return true;
  if (root === path.parse(root).root) {
    return target.startsWith(root);
  }
  return target.startsWith(root + path.sep);
}

/**
 * Confines all filesystem, Git, shell, and agent operations on a node to explicit `allowedRoots`.
 * Prevents `..` traversal, null-byte injection, and symlink escapes outside allowed roots.
 */
export class WorkspaceGuard {
  readonly roots: string[];

  constructor(allowedRoots: string[]) {
    const resolved: string[] = [];
    for (const raw of allowedRoots) {
      const expanded = path.resolve(expandHome(raw.trim()));
      try {
        resolved.push(fs.realpathSync(expanded));
      } catch {
        resolved.push(expanded);
      }
    }
    this.roots = [...new Set(resolved)];
  }

  assertCwd(rawCwd: string): string {
    if (!rawCwd || rawCwd.includes('\0')) {
      throw new WorkspaceAccessError('Ungültiger Arbeitsordner');
    }
    if (this.roots.length === 0) {
      throw new WorkspaceAccessError('Für diesen Rechner sind keine Arbeitsordner (allowedRoots) freigegeben');
    }
    const candidate = path.resolve(expandHome(rawCwd));
    let real: string;
    try {
      real = fs.realpathSync(candidate);
    } catch {
      throw new WorkspaceAccessError(`Arbeitsordner existiert nicht: ${rawCwd}`);
    }
    const st = fs.statSync(real);
    if (!st.isDirectory()) {
      throw new WorkspaceAccessError(`Kein Verzeichnis: ${rawCwd}`);
    }
    if (!this.roots.some((r) => isWithin(real, r))) {
      throw new WorkspaceAccessError(`Zugriff verweigert: „${real}“ liegt außerhalb der freigegebenen Ordner`);
    }
    return real;
  }

  assertPathInside(rawCwd: string, rawRelPath: string): { cwd: string; abs: string; rel: string } {
    const cwd = this.assertCwd(rawCwd);
    if (!rawRelPath || rawRelPath.includes('\0')) {
      throw new WorkspaceAccessError('Ungültiger Dateipfad');
    }
    const normalizedRel = rawRelPath.replace(/\\/g, '/').replace(/^\/+/, '');
    if (normalizedRel.split('/').some((seg) => seg === '..')) {
      throw new WorkspaceAccessError('Pfadtraversierung (..) ist nicht erlaubt');
    }
    const target = path.resolve(cwd, normalizedRel);
    let realTarget: string;
    if (fs.existsSync(target)) {
      realTarget = fs.realpathSync(target);
    } else {
      const parent = path.dirname(target);
      if (!fs.existsSync(parent)) {
        throw new WorkspaceAccessError('Zielverzeichnis existiert nicht');
      }
      realTarget = path.join(fs.realpathSync(parent), path.basename(target));
    }
    if (!isWithin(realTarget, cwd) || !this.roots.some((r) => isWithin(realTarget, r))) {
      throw new WorkspaceAccessError('Symlink oder Pfad zeigt außerhalb des erlaubten Arbeitsordners');
    }
    const rel = path.relative(cwd, realTarget).split(path.sep).join('/');
    return { cwd, abs: realTarget, rel };
  }
}
