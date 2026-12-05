// The vault check with the Bitwarden CLI: signs in to Vaultwarden as the check
// account (its API key and master password), makes a secure note, reads it
// back and deletes it for good.
// Installs the CLI with npm the first time (cached in /root/.npm).

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BW_VERSION = '2026.10.1';

function run(cmd, args, { env, input, timeout = 120000 } = {}) {
  return new Promise((resolve, reject) => {
    const p = execFile(cmd, args, { env, timeout, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${path.basename(cmd)} ${args[0]} failed: ${String(stderr || err.message).trim().split('\n').pop()}`));
      else resolve(String(stdout).trim());
    });
    if (input !== undefined) { p.stdin.end(input); }
  });
}

export async function bw(env, name, { server = env.CHECKS_VAULT_URL || `https://${env.VAULT_HOST}` } = {}) {
  const prefix = path.join(os.homedir(), '.npm', 'oss-bw', BW_VERSION);
  const bin = path.join(prefix, 'node_modules', '.bin', 'bw');
  if (!fs.existsSync(bin)) {
    await run('npm', ['install', '--prefix', prefix, '--no-audit', '--no-fund', '--ignore-scripts', `@bitwarden/cli@${BW_VERSION}`], { env: process.env, timeout: 300000 });
  }
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-'));
  const e = { ...process.env, BITWARDENCLI_APPDATA_DIR: home, BW_NOINTERACTION: 'true', BW_PASSWORD: env.CHECKS_VAULT_PASSWORD };
  // A local workspace's front door has its own certificate authority.
  if (fs.existsSync('/ws/stack/local-ca/root.crt')) e.NODE_EXTRA_CA_CERTS = '/ws/stack/local-ca/root.crt';
  try {
    await run(bin, ['config', 'server', server], { env: e });
    // Sign in with the account's API key, then unlock with its master password.
    await run(bin, ['login', '--apikey'], { env: { ...e, BW_CLIENTID: env.BW_CLIENTID, BW_CLIENTSECRET: env.BW_CLIENTSECRET } });
    const session = await run(bin, ['unlock', '--passwordenv', 'BW_PASSWORD', '--raw'], { env: e });
    const s = { ...e, BW_SESSION: session };
    const item = { type: 2, name, notes: 'Acme check', secureNote: { type: 0 }, fields: [], login: null, folderId: null, organizationId: null, favorite: false, reprompt: 0 };
    const encoded = Buffer.from(JSON.stringify(item)).toString('base64');
    const made = JSON.parse(await run(bin, ['create', 'item', encoded], { env: s }));
    const back = JSON.parse(await run(bin, ['get', 'item', made.id], { env: s }));
    if (back.name !== name) throw new Error('read back another item');
    await run(bin, ['delete', 'item', made.id, '--permanent'], { env: s });
    await run(bin, ['logout'], { env: s }).catch(() => {});
    return 'signed in with bw, an item made, read back and deleted';
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}
