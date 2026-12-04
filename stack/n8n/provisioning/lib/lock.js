// One Provision · Sync run at a time. Plan takes this lock and Record gives
// it back; a run that finds it taken waits (up to 3 minutes). A lock left
// behind by a run that crashed is taken over after 3 minutes.
// The lock is a file in settings.cacheDir (n8n's data volume); without a
// cacheDir (tests, dev/cli.js) there's no locking.

const STALE_MS = 3 * 60 * 1000;
const WAIT_MS = 3 * 60 * 1000;
const STEP_MS = 1500;

const sleep = (ms) => new Promise((resolve) => {
  if (typeof setTimeout === 'function') { setTimeout(resolve, ms); return; }
  const until = Date.now() + ms;
  while (Date.now() < until) { /* no timers in this sandbox: wait it out */ }
  resolve();
});

async function acquire(settings) {
  if (!settings.cacheDir) return () => {};
  const fs = require('fs');
  const file = settings.cacheDir + '/sync.lock';
  const me = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const started = Date.now();
  for (;;) {
    try {
      fs.writeFileSync(file, me, { flag: 'wx', mode: 0o600 });
      return () => {
        try { if (fs.readFileSync(file, 'utf8') === me) fs.unlinkSync(file); } catch (e) { /* gone */ }
      };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    let age = 0;
    try { age = Date.now() - fs.statSync(file).mtimeMs; } catch (e) { continue; }
    if (age > STALE_MS) { try { fs.unlinkSync(file); } catch (e) { /* someone else took it */ } continue; }
    if (Date.now() - started > WAIT_MS) throw new Error('another provisioning sync has been running for over 3 minutes');
    await sleep(STEP_MS);
  }
}

module.exports = { acquire };
