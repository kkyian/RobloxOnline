import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { startGateway } from './src/node.mjs';

export const DEFAULT_UDP_CIDRS = Object.freeze([
  '103.140.28.0/23',
  '128.116.0.0/17',
  '141.193.3.0/24',
  '205.201.62.0/24',
]);
export const DEFAULT_ORIGINS = Object.freeze([
  'http://127.0.0.1:8080',
  'http://localhost:8080',
  'https://kkyian.github.io',
]);

/** Local launcher settings. Neither the bind address nor secret comes from env. */
export function localOptions(env = process.env) {
  return {
    host: '127.0.0.1',
    port: 8787,
    vars: {
      ...env,
      TOKEN_SECRET: randomBytes(48).toString('base64url'),
      ALLOWED_ORIGINS: env.ALLOWED_ORIGINS ?? DEFAULT_ORIGINS.join(','),
      UDP_ALLOW_CIDRS: env.UDP_ALLOW_CIDRS ?? DEFAULT_UDP_CIDRS.join(','),
      UDP_ALLOW_PORTS: env.UDP_ALLOW_PORTS ?? '3478,49152-65535',
      LIMIT_CONNS: env.LIMIT_CONNS ?? '64',
      LIMIT_RATE: env.LIMIT_RATE ?? '8388608',
      LIMIT_BURST: env.LIMIT_BURST ?? '16777216',
      LIMIT_BYTES: env.LIMIT_BYTES ?? '2147483648',
      LIMIT_UDP_FLOWS: env.LIMIT_UDP_FLOWS ?? '16',
      LIMIT_UDP_RATE: env.LIMIT_UDP_RATE ?? '1024',
      LIMIT_UDP_BURST: env.LIMIT_UDP_BURST ?? '2048',
    },
  };
}

export async function startLocal(env = process.env) {
  return startGateway(localOptions(env));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    const gateway = await startLocal();
    console.log(`Local network gateway: ${gateway.url}`);
    console.log('Open http://127.0.0.1:8080/?gateway=http://127.0.0.1:8787');
    let stopping = false;
    const stop = async () => {
      if (stopping) return;
      stopping = true;
      const timeout = setTimeout(() => process.exit(1), 5000);
      timeout.unref();
      try { await gateway.close(); }
      finally { clearTimeout(timeout); }
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  } catch (error) {
    console.error(`Local gateway could not start: ${error.message}`);
    process.exitCode = 1;
  }
}
