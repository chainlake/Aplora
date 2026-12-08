// Launch `wrangler dev` with local-development database settings injected from
// `.dev.vars`.
//
// wrangler reads the Hyperdrive local connection string
// (CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_<BINDING>) from process.env —
// NOT from .dev.vars (which wrangler turns into worker secret bindings after
// the config is validated). This launcher bridges that gap so the Aiven
// password can stay out of wrangler.jsonc / the repo.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const HYPERDRIVE_PREFIXES = [
  'CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_',
  'WRANGLER_HYPERDRIVE_LOCAL_CONNECTION_STRING_',
];

const devVarsPath = resolve(import.meta.dir, '..', '.dev.vars');
if (existsSync(devVarsPath)) {
  for (const line of readFileSync(devVarsPath, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!match) continue;
    const [, key, value] = match;
    const isHyperdrive = HYPERDRIVE_PREFIXES.some((prefix) => key.startsWith(prefix));
    if (isHyperdrive && !(key in process.env)) {
      process.env[key] = value;
    }
  }
}

const child = spawn('npx', ['wrangler', 'dev', ...process.argv.slice(2)], {
  stdio: 'inherit',
  shell: process.platform === 'win32',
});
child.on('exit', (code) => process.exit(code ?? 0));
