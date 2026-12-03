// Deploy with the KV namespace ids filled in from the environment, so the ids never live in the repo.
// Usage: OAUTH_KV_ID=... STATE_KV_ID=... npm run deploy
import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const ids = { __OAUTH_KV_ID__: process.env.OAUTH_KV_ID, __STATE_KV_ID__: process.env.STATE_KV_ID };
for (const [placeholder, value] of Object.entries(ids)) {
  if (!value || !/^[0-9a-f]{32}$/.test(value)) {
    console.error(`Set ${placeholder.slice(2, -2)} to the 32-character KV namespace id.`);
    process.exit(1);
  }
}

let config = readFileSync('wrangler.jsonc', 'utf8');
for (const [placeholder, value] of Object.entries(ids)) {
  if (!config.includes(placeholder)) {
    console.error(`wrangler.jsonc no longer contains ${placeholder}.`);
    process.exit(1);
  }
  config = config.replaceAll(placeholder, value);
}

const out = '.wrangler.deploy.jsonc';
writeFileSync(out, config);
try {
  const r = spawnSync('npx', ['wrangler', 'deploy', '--config', out, ...process.argv.slice(2)], { stdio: 'inherit' });
  process.exitCode = r.status ?? 1;
} finally {
  rmSync(out, { force: true });
}
