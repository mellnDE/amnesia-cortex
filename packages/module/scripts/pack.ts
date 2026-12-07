import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { unzipSync, zipSync, type Zippable } from 'fflate';
import {
  MODULE_FILE_TYPES,
  MODULE_LIMITS,
  moduleManifestProblems,
  moduleManifestSchema,
  parseNetPermission,
  type ModuleManifest,
} from '@cortex/protocol';

const MODULE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXED_DATE = new Date(2000, 0, 1);
const SDK_SRC = '/api/v1/module-sdk/v1.js';
const OUTSIDE = /^(?:[a-z][a-z0-9+.-]*:)?\/\//i;

export class PackError extends Error {}

export interface PackCortexOptions {
  hub: string;
  http?: boolean;
  sign?: {
    privateKeyPem: string;
    keyId?: string;
  };
  trusted?: boolean;
}

export interface PackCortexResult {
  manifest: ModuleManifest;
  hubOrigin: string;
  netPermission: string;
  zip: Uint8Array;
  files: string[];
  warnings: string[];
}

function tagAttrs(markup: string): { tag: string; name: string; value: string }[] {
  const out: { tag: string; name: string; value: string }[] = [];
  for (const t of markup.replace(/<!--[\s\S]*?-->/g, '').matchAll(/<([a-z][a-z0-9-]*)\b([^>]*)>/gi)) {
    for (const a of t[2].matchAll(/([^\s"'=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)) {
      out.push({ tag: t[1].toLowerCase(), name: a[1].toLowerCase(), value: a[2] ?? a[3] ?? a[4] ?? '' });
    }
  }
  return out;
}

export function htmlWarnings(file: string, html: string, entry: boolean): string[] {
  const w: string[] = [];
  const markup = html.replace(/<!--[\s\S]*?-->/g, '');
  const inlineScript = /<script\b(?![^>]*\bsrc\s*=)[^>]*>([\s\S]*?)<\/script>/gi;
  for (const m of markup.matchAll(inlineScript)) {
    if (m[1].trim() && !/type\s*=\s*["']?application\/(ld\+)?json/i.test(m[0])) {
      w.push(`${file}: Inline-Skript wird von der Sicherheitsrichtlinie blockiert`);
      break;
    }
  }
  const attrs = tagAttrs(markup);
  if (/<style\b/i.test(markup) || attrs.some((a) => a.name === 'style')) {
    w.push(`${file}: Inline-Styles (<style> oder style="…") werden blockiert`);
  }
  if (attrs.some((a) => /^on[a-z]+$/.test(a.name))) {
    w.push(`${file}: Ereignis-Attribute (onclick="…") werden blockiert`);
  }
  if (
    attrs.some(
      (a) =>
        ['src', 'href', 'xlink:href', 'srcset', 'poster', 'data'].includes(a.name) &&
        (OUTSIDE.test(a.value.trim()) || /^javascript:/i.test(a.value.trim())),
    )
  ) {
    w.push(`${file}: Adressen außerhalb des Moduls werden blockiert`);
  }
  if (entry && !attrs.some((a) => a.tag === 'script' && a.name === 'src' && a.value.trim() === SDK_SRC)) {
    w.push(`${file}: Das SDK fehlt – <script src="${SDK_SRC}"></script> einbinden`);
  }
  return w;
}

export function cssWarnings(file: string, css: string): string[] {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const refs = [...text.matchAll(/url\(\s*["']?([^"')]*)/gi), ...text.matchAll(/@import\s+["']([^"']*)/gi)].map((m) =>
    m[1].trim(),
  );
  return refs.some((r) => OUTSIDE.test(r)) ? [`${file}: Adressen außerhalb des Moduls in url()/@import werden blockiert`] : [];
}

function normalizeHubArg(rawHub: string, useHttp = false): { hostPort: string; hubOrigin: string; netPermission: string } {
  let cleaned = rawHub.trim();
  let scheme = useHttp ? 'http' : 'https';
  if (/^https?:\/\//i.test(cleaned)) {
    const u = new URL(cleaned);
    scheme = u.protocol.replace(/:$/, '');
    cleaned = u.host;
  }
  cleaned = cleaned.replace(/\/+$/, '');
  const normalized = parseNetPermission(`net:${cleaned}`);
  if (!normalized) {
    throw new PackError(
      `Ungültige Hub-Domain „${rawHub}“. Amnesia ModuleProxy erlaubt ausschließlich öffentliche Domains (FQDN, z. B. cortex.example.com) — keine localhost-, IP- oder .local-Adressen.`,
    );
  }
  return {
    hostPort: normalized,
    hubOrigin: `${scheme}://${normalized}`,
    netPermission: `net:${normalized}`,
  };
}

export async function packCortexModule(opts: PackCortexOptions): Promise<PackCortexResult> {
  const { hubOrigin, netPermission } = normalizeHubArg(opts.hub, opts.http);
  if (opts.trusted && !opts.sign) {
    throw new PackError('„--trusted“ erfordert eine ed25519-Signatur („--sign <priv.pem>“)');
  }

  const baseManifestRaw = JSON.parse(fs.readFileSync(path.join(MODULE_DIR, 'manifest.base.json'), 'utf8')) as Record<string, unknown>;
  const perms = new Set<string>(Array.isArray(baseManifestRaw.permissions) ? (baseManifestRaw.permissions as string[]) : []);
  perms.add(netPermission);
  const manifestObj: Record<string, unknown> = {
    ...baseManifestRaw,
    permissions: [...perms],
    ...(opts.trusted ? { trusted: true } : {}),
  };

  const parsed = moduleManifestSchema.safeParse(manifestObj);
  if (!parsed.success) {
    throw new PackError(`Ungültiges Manifest:\n${parsed.error.issues.map((i) => ` - ${i.path.join('.')}: ${i.message}`).join('\n')}`);
  }
  const manifest = parsed.data;
  const problems = moduleManifestProblems(manifest);
  if (problems.length > 0) {
    throw new PackError(`Manifest-Prüfung fehlgeschlagen:\n${problems.map((p) => ` - ${p}`).join('\n')}`);
  }

  // Bundle UI, Widget, and Backend via esbuild (no .map files!)
  const [mainBuild, widgetBuild, backendBuild] = await Promise.all([
    esbuild.build({
      entryPoints: [path.join(MODULE_DIR, 'src/ui/main.ts')],
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: ['es2022'],
      minify: true,
      sourcemap: false,
      write: false,
    }),
    esbuild.build({
      entryPoints: [path.join(MODULE_DIR, 'src/ui/widget.ts')],
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: ['es2022'],
      minify: true,
      sourcemap: false,
      write: false,
    }),
    esbuild.build({
      entryPoints: [path.join(MODULE_DIR, 'src/backend/index.ts')],
      bundle: true,
      format: 'esm',
      platform: 'node',
      target: ['node22'],
      minify: false,
      sourcemap: false,
      write: false,
      define: {
        __CORTEX_HUB_URL__: JSON.stringify(hubOrigin),
      },
    }),
  ]);

  const rawFiles: Record<string, Buffer> = {
    'index.html': fs.readFileSync(path.join(MODULE_DIR, 'src/ui/index.html')),
    'style.css': fs.readFileSync(path.join(MODULE_DIR, 'src/ui/style.css')),
    'main.js': Buffer.from(mainBuild.outputFiles[0].contents),
    'widget.html': fs.readFileSync(path.join(MODULE_DIR, 'src/ui/widget.html')),
    'widget.css': fs.readFileSync(path.join(MODULE_DIR, 'src/ui/widget.css')),
    'widget.js': Buffer.from(widgetBuild.outputFiles[0].contents),
    'backend/index.mjs': Buffer.from(backendBuild.outputFiles[0].contents),
  };

  const manifestText = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  if (manifestText.length > MODULE_LIMITS.manifestBytes) {
    throw new PackError('module.json überschreitet das Größenlimit (64 KB)');
  }

  const tree: Zippable = {
    'module.json': [new Uint8Array(manifestText), { mtime: FIXED_DATE }],
  };
  const hashes: Record<string, string> = {
    'module.json': createHash('sha256').update(manifestText).digest('hex'),
  };
  const warnings: string[] = [];
  let totalBytes = manifestText.length;

  for (const name of Object.keys(rawFiles).sort()) {
    const ext = path.extname(name).toLowerCase();
    if (!Object.hasOwn(MODULE_FILE_TYPES, ext)) {
      throw new PackError(`Nicht erlaubter Dateityp: ${name}`);
    }
    const buf = rawFiles[name];
    totalBytes += buf.length;
    hashes[name] = createHash('sha256').update(buf).digest('hex');

    if (/\.html?$/i.test(name)) {
      const html = new TextDecoder('utf-8', { fatal: true }).decode(buf);
      if (buf.length > MODULE_LIMITS.htmlBytes) throw new PackError(`${name} überschreitet 2 MB`);
      warnings.push(...htmlWarnings(name, html, name === 'index.html' || name === 'widget.html'));
    } else if (/\.css$/i.test(name)) {
      warnings.push(...cssWarnings(name, buf.toString('utf8')));
    }
    tree[name] = [new Uint8Array(buf), { mtime: FIXED_DATE }];
  }

  const packedFiles = ['module.json', ...Object.keys(rawFiles).sort()];

  if (opts.sign) {
    const privKey = createPrivateKey(opts.sign.privateKeyPem);
    if (privKey.asymmetricKeyType !== 'ed25519') {
      throw new PackError('Nur ed25519-Schlüssel werden unterstützt');
    }
    const pubDer = createPublicKey(privKey).export({ type: 'spki', format: 'der' });
    const keyId = opts.sign.keyId?.trim() || createHash('sha256').update(pubDer).digest('hex').slice(0, 16);
    const sortedHashes: Record<string, string> = {};
    for (const k of Object.keys(hashes).sort()) sortedHashes[k] = hashes[k];
    const sigPayload = Buffer.from(
      JSON.stringify({ version: 1, algorithm: 'ed25519', keyId, files: sortedHashes }),
      'utf8',
    );
    const signature = sign(null, sigPayload, privKey).toString('base64');
    const sigBuf = Buffer.from(
      JSON.stringify({ version: 1, algorithm: 'ed25519', keyId, files: sortedHashes, signature }, null, 2),
      'utf8',
    );
    totalBytes += sigBuf.length;
    tree['module.sig'] = [new Uint8Array(sigBuf), { mtime: FIXED_DATE }];
    packedFiles.push('module.sig');
  }

  if (packedFiles.length > MODULE_LIMITS.files) {
    throw new PackError(`Zu viele Dateien (${packedFiles.length} > ${MODULE_LIMITS.files})`);
  }
  if (totalBytes > MODULE_LIMITS.extractedBytes) {
    throw new PackError(`Entpackt zu groß (${totalBytes} Bytes)`);
  }

  const zip = zipSync(tree, { level: 9 });
  if (zip.length > MODULE_LIMITS.uploadBytes) {
    throw new PackError(`ZIP zu groß (${zip.length} Bytes)`);
  }

  return { manifest, hubOrigin, netPermission, zip, files: packedFiles, warnings };
}

/** Exact verification matching Amnesia `apps/server/src/services/module-signing.ts`. */
export function verifyModuleZipSignature(zipBytes: Uint8Array, publicKeyPem: string): { ok: boolean; keyId?: string; reason?: string } {
  const entries = unzipSync(zipBytes);
  const sigRaw = entries['module.sig'];
  if (!sigRaw) return { ok: false, reason: 'module.sig fehlt' };
  const sigJson = JSON.parse(Buffer.from(sigRaw).toString('utf8')) as {
    version: number;
    algorithm: string;
    keyId: string;
    files: Record<string, string>;
    signature: string;
  };
  if (sigJson.version !== 1 || sigJson.algorithm !== 'ed25519') {
    return { ok: false, reason: 'Ungültiges Signatur-Format' };
  }
  const pubKey = createPublicKey(publicKeyPem);
  const sortedHashes: Record<string, string> = {};
  for (const k of Object.keys(sigJson.files).sort()) sortedHashes[k] = sigJson.files[k];
  const payload = Buffer.from(
    JSON.stringify({ version: 1, algorithm: 'ed25519', keyId: sigJson.keyId, files: sortedHashes }),
    'utf8',
  );
  const sigOk = verify(null, payload, pubKey, Buffer.from(sigJson.signature, 'base64'));
  if (!sigOk) return { ok: false, reason: 'Signatur ungültig' };

  const actualFiles = Object.keys(entries).filter((n) => n !== 'module.sig').sort();
  const signedFiles = Object.keys(sortedHashes).sort();
  if (JSON.stringify(actualFiles) !== JSON.stringify(signedFiles)) {
    return { ok: false, reason: 'Dateiliste stimmt nicht 1:1 mit Signatur überein' };
  }
  for (const f of actualFiles) {
    const hash = createHash('sha256').update(entries[f]).digest('hex');
    if (hash !== sortedHashes[f]) {
      return { ok: false, reason: `Hash-Abweichung bei ${f}` };
    }
  }
  return { ok: true, keyId: sigJson.keyId };
}

function takeFlag(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx < 0) return undefined;
  return args.splice(idx, 2)[1] ?? '';
}

async function main(argv: string[]): Promise<number> {
  const args = argv.flatMap((a) => {
    for (const f of ['--hub=', '--out=', '--sign=', '--key-id=']) {
      if (a.startsWith(f)) return [f.slice(0, -1), a.slice(f.length)];
    }
    return [a];
  });
  const hub = takeFlag(args, '--hub');
  const out = takeFlag(args, '--out');
  const signPath = takeFlag(args, '--sign');
  const keyId = takeFlag(args, '--key-id');
  const http = args.includes('--http');
  const trusted = args.includes('--trusted');

  if (!hub || signPath === '' || keyId === '' || out === '') {
    console.error('Aufruf: npm run pack -- --hub <cortex.deinedomain.de> [--sign <priv.pem> [--trusted]] [--out <datei.zip>]');
    return 2;
  }

  try {
    const signOpts = signPath
      ? { privateKeyPem: fs.readFileSync(path.resolve(signPath), 'utf8'), ...(keyId ? { keyId } : {}) }
      : undefined;
    const res = await packCortexModule({ hub, http, sign: signOpts, trusted });
    const defaultName = `${res.manifest.id}-${res.manifest.version}.zip`;
    let outFile = out ? path.resolve(out) : path.resolve('dist', defaultName);
    if (out && (/[\\/]$/.test(out) || (fs.existsSync(outFile) && fs.statSync(outFile).isDirectory()))) {
      outFile = path.join(outFile, defaultName);
    }
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, res.zip);

    process.stdout.write(`${res.manifest.name} ${res.manifest.version} (${res.manifest.id}) gepackt:\n`);
    process.stdout.write(`  Hub:    ${res.hubOrigin} (${res.netPermission})\n`);
    process.stdout.write(`  Datei:  ${outFile} (${res.zip.length} Bytes, ${res.files.length} Dateien)\n`);
    process.stdout.write(`  Rechte: ${(res.manifest.permissions ?? []).join(', ')}\n`);
    for (const w of res.warnings) process.stderr.write(`WARNUNG: ${w}\n`);
    if (res.warnings.length > 0) return 1;
    return 0;
  } catch (err) {
    console.error(err instanceof PackError ? `Nicht gepackt:\n${err.message}` : err);
    return 1;
  }
}

function isMain(): boolean {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(path.resolve(process.argv[1]));
  } catch {
    return false;
  }
}

if (isMain()) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
