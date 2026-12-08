import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

if (process.env.CI || process.env.HUSKY === '0') process.exit(0);

const huskyBin = fileURLToPath(new URL('../node_modules/husky/bin.js', import.meta.url));
const result = spawnSync(process.execPath, [huskyBin], { stdio: 'inherit' });

process.exit(result.status ?? 1);
