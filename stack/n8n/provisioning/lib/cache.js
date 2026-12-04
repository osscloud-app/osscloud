// Small values that must outlive one n8n execution (each adapter call is its
// own execution): an admin session cookie, a rotated refresh token. Kept in
// settings.cacheDir inside n8n's data volume (only n8n's user can read it).
// Without a cacheDir (tests, dev/cli.js) it's in memory for this process.

const memory = {};

function cache(settings) {
  const dir = settings.cacheDir;
  const fs = dir ? require('fs') : null;
  const file = (key) => dir + '/' + key.replace(/[^a-z0-9_-]/gi, '_') + '.json';
  return {
    get(key, maxAgeMs) {
      let entry = memory[key];
      if (!entry && fs) {
        try { entry = JSON.parse(fs.readFileSync(file(key), 'utf8')); } catch (e) { entry = null; }
      }
      if (!entry) return null;
      if (maxAgeMs && Date.now() - entry.at > maxAgeMs) return null;
      return entry.value;
    },
    set(key, value) {
      const entry = { at: Date.now(), value };
      memory[key] = entry;
      if (fs) fs.writeFileSync(file(key), JSON.stringify(entry), { mode: 0o600 });
    },
    clear(key) {
      delete memory[key];
      if (fs) { try { fs.unlinkSync(file(key)); } catch (e) { /* gone */ } }
    },
  };
}

module.exports = { cache };
