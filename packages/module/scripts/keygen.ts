import { createHash, generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface GeneratedModuleKeypair {
  privateKeyPem: string;
  publicKeyPem: string;
  fingerprint: string;
  keyId: string;
}

export function generateModuleKeypair(): GeneratedModuleKeypair {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
  const fingerprint = createHash('sha256').update(spkiDer).digest('hex');
  return {
    privateKeyPem,
    publicKeyPem,
    fingerprint,
    keyId: fingerprint.slice(0, 16),
  };
}

function main(argv: string[]) {
  const idx = argv.indexOf('--out');
  const outDir = path.resolve(idx >= 0 && argv[idx + 1] ? argv[idx + 1] : './keys');
  fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });

  const kp = generateModuleKeypair();
  const privFile = path.join(outDir, 'priv.pem');
  const pubFile = path.join(outDir, 'pub.pem');

  fs.writeFileSync(privFile, kp.privateKeyPem, { mode: 0o600 });
  fs.writeFileSync(pubFile, kp.publicKeyPem, { mode: 0o644 });

  process.stdout.write(`ed25519 Schlüsselpaar erzeugt:\n`);
  process.stdout.write(`  Key ID:      ${kp.keyId}\n`);
  process.stdout.write(`  Fingerprint: ${kp.fingerprint}\n`);
  process.stdout.write(`  Privat:      ${privFile} (geheim halten!)\n`);
  process.stdout.write(`  Öffentlich:  ${pubFile} → in Amnesia unter Administration → Module → Vertraute Schlüssel hinterlegen\n`);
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
  main(process.argv.slice(2));
}
