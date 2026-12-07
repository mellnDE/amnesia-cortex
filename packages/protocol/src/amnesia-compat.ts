import { z } from 'zod';

/**
 * Exact compatibility layer matching mellnDE/amnesia v2.37 (`packages/shared/src/modules.ts`).
 */

export const MODULE_API_VERSION = 1;
export const MODULE_ID_RE = /^[a-z][a-z0-9-]{1,39}$/;
export const MODULE_SLOTS = ['nav', 'settingsPage', 'adminPage', 'startWidget', 'commands', 'noteMenu'] as const;
export type ModuleSlot = (typeof MODULE_SLOTS)[number];

export const BUILTIN_MODULE_IDS = ['home', 'ai', 'learn'];

export const MODULE_PERMISSIONS = [
  'vaults:read',
  'notes:recent',
  'notes:read',
  'notes:write',
  'notes:delete',
  'learn:read',
  'notify',
  'storage',
] as const;
export type ModulePermission = (typeof MODULE_PERMISSIONS)[number];

export const MODULE_LIMITS = {
  uploadBytes: 20 * 1024 * 1024,
  extractedBytes: 50 * 1024 * 1024,
  files: 500,
  extractMs: 60_000,
  manifestBytes: 64 * 1024,
  htmlBytes: 2 * 1024 * 1024,
  storagePerUser: 1024 * 1024,
  keyLength: 200,
  valueBytes: 256 * 1024,
  storageKeys: 1000,
  notifyPerDay: 20,
  notifyTitle: 80,
  notifyBody: 200,
  noteBytes: 512 * 1024,
  recentMax: 50,
} as const;

export const MODULE_FRAME_LIMITS = {
  messageBytes: 320 * 1024,
  pending: 16,
} as const;

export const MODULE_FILE_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.woff2': 'font/woff2',
};

export const MODULE_THEME_TOKENS = [
  '--bg',
  '--bg-secondary',
  '--bg-elevated',
  '--bg-hover',
  '--bg-active',
  '--border',
  '--text',
  '--text-muted',
  '--text-faint',
  '--accent',
  '--accent-strong',
  '--accent-contrast',
  '--accent-text',
  '--danger',
  '--success',
  '--warning',
  '--font-ui',
  '--font-text',
  '--font-mono',
  '--radius',
  '--radius-sm',
  '--radius-md',
  '--radius-lg',
  '--shadow',
] as const;

export const NOTIFY_NO_LINKS_RE = /(https?:\/\/|www\.|\b[a-z0-9-]+\.(?:com|net|org|de|io|app|xyz|ru|cn)\b)/i;

const localized = z.string().min(1).max(80);

export const modulePathSchema = z
  .string()
  .max(200)
  .regex(/^[A-Za-z0-9._~\-/]*$/)
  .refine((p) => !p.split('/').some((x) => x === '..' || x === '.'), 'Ungültiger Pfad');

export const moduleWidgetDeclSchema = z
  .object({
    id: z.string().regex(MODULE_ID_RE),
    title: localized,
    i18n: z.record(z.string().regex(/^[a-z]{2}$/), z.object({ title: localized }).strict()).optional(),
    entry: z.string().min(1).max(200),
    defaultHeight: z.number().int().min(120).max(800).optional(),
    minHeight: z.number().int().min(100).max(600).optional(),
    maxHeight: z.number().int().min(160).max(1000).optional(),
  })
  .strict();

export const moduleCommandDeclSchema = z
  .object({
    id: z.string().regex(MODULE_ID_RE),
    title: localized,
    i18n: z.record(z.string().regex(/^[a-z]{2}$/), z.object({ title: localized }).strict()).optional(),
    icon: z.string().regex(/^[a-z0-9-]{1,40}$/).optional(),
    action: z.discriminatedUnion('type', [
      z.object({ type: z.literal('route'), path: modulePathSchema }).strict(),
      z.object({ type: z.literal('backend'), method: z.string().regex(/^[a-zA-Z0-9._-]{1,64}$/) }).strict(),
    ]),
    scope: z.enum(['global', 'vault']).optional(),
  })
  .strict();

export const moduleManifestSchema = z
  .object({
    id: z.string().regex(MODULE_ID_RE),
    version: z.string().regex(/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/),
    apiVersion: z.number().int().min(1).max(MODULE_API_VERSION),
    name: localized,
    i18n: z.record(z.string().regex(/^[a-z]{2}$/), z.object({ name: localized }).strict()).optional(),
    icon: z.string().regex(/^[a-z0-9-]{1,40}$/),
    nav: z.object({ order: z.number().int().min(0).max(1000) }).strict().optional(),
    routes: z.array(z.string().regex(/^[a-z0-9/_:-]{0,80}$/)).max(20).optional(),
    slots: z.array(z.enum(MODULE_SLOTS)).max(MODULE_SLOTS.length).optional(),
    requires: z.array(z.string().min(1).max(40)).max(10).optional(),
    permissions: z.array(z.string().min(1).max(120)).max(40).optional(),
    provides: z.array(z.string().regex(/^[a-z][a-z0-9-]*@\d+$/)).max(20).optional(),
    consumes: z.array(z.string().regex(/^[a-z][a-z0-9-]*@\d+$/)).max(20).optional(),
    frontend: z.string().max(200).optional(),
    backend: z.string().max(200).optional(),
    widgets: z.array(moduleWidgetDeclSchema).max(6).optional(),
    commands: z.array(moduleCommandDeclSchema).max(20).optional(),
    trusted: z.boolean().optional(),
    builtin: z.boolean().optional(),
  })
  .strict();
export type ModuleManifest = z.infer<typeof moduleManifestSchema>;

const NET_PERM_RE =
  /^net:([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+)(?::([1-9]\d{0,4}))?$/;
const FORBIDDEN_HOST_SUFFIXES = ['.local', '.internal', '.localhost', '.arpa'] as const;

export function parseNetPermission(perm: string): string | null {
  if (typeof perm !== 'string') return null;
  const lower = perm.toLowerCase();
  const m = NET_PERM_RE.exec(lower);
  if (!m) return null;
  const host = m[1];
  const portStr = m[2];
  if (host.length > 253) return null;
  if (host === 'localhost' || FORBIDDEN_HOST_SUFFIXES.some((s) => host.endsWith(s))) return null;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return null;
  const tld = host.slice(host.lastIndexOf('.') + 1);
  if (!/^[a-z][a-z0-9-]{1,}$/.test(tld)) return null;
  if (portStr !== undefined) {
    const port = Number(portStr);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return `${host}:${port}`;
  }
  return host;
}

export function isValidNetPermission(perm: string): boolean {
  return parseNetPermission(perm) !== null;
}

export function requestedPermissions(m: ModuleManifest): {
  known: ModulePermission[];
  net: string[];
  unknown: string[];
} {
  const known = new Set<ModulePermission>(['storage']);
  const net = new Set<string>();
  const unknown: string[] = [];
  for (const p of m.permissions ?? []) {
    if ((MODULE_PERMISSIONS as readonly string[]).includes(p)) known.add(p as ModulePermission);
    else {
      const host = parseNetPermission(p);
      if (host) net.add(`net:${host}`);
      else unknown.push(p);
    }
  }
  return { known: MODULE_PERMISSIONS.filter((p) => known.has(p)), net: [...net].sort(), unknown };
}

const ANTI_SPOOF_RE = /[\p{Cc}\p{Cf}"'„“”‚‘’«»‹›]/u;

function isCleanRelPath(p: string, extRe: RegExp): boolean {
  if (!p || p.startsWith('/') || p.includes('\\') || p.includes('\0')) return false;
  const parts = p.split('/');
  if (parts.some((s) => !s || s === '.' || s === '..' || s.startsWith('.'))) return false;
  return extRe.test(p);
}

export function moduleManifestProblems(m: ModuleManifest): string[] {
  const out: string[] = [];
  if (BUILTIN_MODULE_IDS.includes(m.id)) out.push(`„${m.id}“ ist ein eingebautes Modul`);
  const names = [m.name, ...Object.values(m.i18n ?? {}).map((l) => l.name)];
  if (names.some((n) => ANTI_SPOOF_RE.test(n))) {
    out.push('Der Name des Moduls darf keine Anführungszeichen oder Steuerzeichen enthalten');
  }
  const uiTitles: string[] = [];
  for (const w of m.widgets ?? []) {
    uiTitles.push(w.title, ...Object.values(w.i18n ?? {}).map((l) => l.title));
  }
  for (const c of m.commands ?? []) {
    uiTitles.push(c.title, ...Object.values(c.i18n ?? {}).map((l) => l.title));
  }
  if (uiTitles.some((t) => ANTI_SPOOF_RE.test(t))) {
    out.push('Titel von Widgets und Befehlen dürfen keine Anführungszeichen oder Steuerzeichen enthalten');
  }
  if (m.builtin) out.push('Installierte Module dürfen nicht „builtin“ sein');
  if (m.backend !== undefined && !isCleanRelPath(m.backend, /\.m?js$/i)) {
    out.push('„backend“ muss ein relativer Pfad zu einer .js- oder .mjs-Datei im Modul sein');
  }
  const { net, unknown } = requestedPermissions(m);
  if (net.length && !m.backend) out.push('Netzwerk-Rechte (net:…) erfordern ein Modul-Backend („backend“)');
  if ((m.commands ?? []).some((c) => c.action.type === 'backend') && !m.backend) {
    out.push('Backend-Befehle erfordern ein Modul-Backend („backend“)');
  }
  if (unknown.length) out.push(`Unbekannte Rechte: ${unknown.join(', ')}`);
  const widgetIds = new Set<string>();
  for (const w of m.widgets ?? []) {
    if (widgetIds.has(w.id)) {
      out.push(`Doppelte Widget-ID: „${w.id}“`);
      break;
    }
    widgetIds.add(w.id);
  }
  for (const w of m.widgets ?? []) {
    if (!isCleanRelPath(w.entry, /\.html?$/i)) out.push(`Widget „${w.id}“: entry muss eine relative HTML-Datei im Modul sein`);
    if (
      (w.minHeight !== undefined && w.maxHeight !== undefined && w.minHeight > w.maxHeight) ||
      (w.defaultHeight !== undefined && w.minHeight !== undefined && w.defaultHeight < w.minHeight) ||
      (w.defaultHeight !== undefined && w.maxHeight !== undefined && w.defaultHeight > w.maxHeight)
    ) {
      out.push(`Widget „${w.id}“: minHeight <= defaultHeight <= maxHeight verletzt`);
    }
  }
  const commandIds = new Set<string>();
  for (const c of m.commands ?? []) {
    if (commandIds.has(c.id)) {
      out.push(`Doppelte Befehls-ID: „${c.id}“`);
      break;
    }
    commandIds.add(c.id);
  }
  if (!m.frontend) out.push('„frontend“ fehlt (die HTML-Seite des Moduls)');
  return out;
}
