// Loader for n8n Code nodes. The provisioning code is plain CommonJS files in
// this folder (mounted read-only into n8n at /opt/provisioning). Each Code
// node starts with:
//
//   const fs = require('fs');
//   const load = new Function('fs', 'nodeRequire',
//     fs.readFileSync('/opt/provisioning/load.js', 'utf8'))(fs, require);
//   const sync = load('sync.js');
//
// This file is a function body: it receives `fs` and the Code node's own
// `require` (allowed modules only: NODE_FUNCTION_ALLOW_BUILTIN=fs,crypto in
// stack/n8n.yaml) and returns load(path).

const ROOT = '/opt/provisioning/';
const modules = {};

function resolve(from, rel) {
  const base = from.slice(0, from.lastIndexOf('/') + 1);
  const out = [];
  for (const part of (base + rel).split('/')) {
    if (part === '..') out.pop();
    else if (part !== '.' && part !== '') out.push(part);
  }
  return out.join('/');
}

function load(path) {
  if (modules[path]) return modules[path].exports;
  const mod = (modules[path] = { exports: {} });
  const src = fs.readFileSync(ROOT + path, 'utf8');
  const req = (name) => (name.startsWith('.') ? load(resolve(path, name)) : nodeRequire(name));
  new Function('module', 'exports', 'require', src)(mod, mod.exports, req);
  return mod.exports;
}

return load;
