#!/usr/bin/env node
import path from 'node:path';
import { createHubServer } from './server.js';

function parseArgs(argv: string[]) {
  const args = argv.slice(2);
  let port = Number(process.env.PORT ?? 8787);
  let host = process.env.HOST ?? '0.0.0.0';
  let dataDir = process.env.DATA_DIR ?? path.resolve(process.cwd(), 'data');

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === 'start') continue;
    if ((a === '--port' || a === '-p') && args[i + 1]) port = Number(args[++i]);
    else if ((a === '--host' || a === '-h') && args[i + 1]) host = args[++i];
    else if ((a === '--data' || a === '-d') && args[i + 1]) dataDir = path.resolve(args[++i]);
  }
  return { port, host, dataDir };
}

async function main() {
  const opts = parseArgs(process.argv);
  const hub = createHubServer({
    dataDir: opts.dataDir,
    host: opts.host,
    port: opts.port,
  });

  const info = await hub.start();
  process.stdout.write(`Cortex Hub listening on ${info.httpUrl} (WSS: ${info.wsUrl})\n`);
  if (hub.bootstrapToken) {
    process.stdout.write(`\n============================================================\n`);
    process.stdout.write(`INITIAL AMNESIA MODULE TOKEN (save once for #/m/cortex/settings):\n`);
    process.stdout.write(`${hub.bootstrapToken}\n`);
    process.stdout.write(`============================================================\n\n`);
  }

  const stop = async () => {
    await hub.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => void stop());
  process.on('SIGINT', () => void stop());
}

main().catch((err) => {
  process.stderr.write(`Cortex Hub failed: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
