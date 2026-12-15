// Offline fixture resolver: maps declared public package exports only.
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveForkCandidate } from './pi-forks.mjs';
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../..');
const base = process.env.WORKFLOW_TEST_SDK_ROOT ?? join(resolveForkCandidate(repoRoot, 'pi', { deps: true }), 'node_modules');
const cache = new Map();
function esmTarget(specifier) {
  const match = /^(@earendil-works\/[^/]+|typebox)(\/.*)?$/.exec(specifier);
  if (!match) return undefined;
  if (!existsSync(join(base, match[1]))) return undefined;
  const root = realpathSync(join(base, match[1]));
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const subpath = match[2] ? '.' + match[2] : '.';
  let selected = manifest.exports?.[subpath];
  if (!selected && manifest.exports) for (const [key, value] of Object.entries(manifest.exports)) {
    const star = key.indexOf('*');
    if (star < 0 || !subpath.startsWith(key.slice(0, star)) || !subpath.endsWith(key.slice(star + 1))) continue;
    const middle = subpath.slice(star, subpath.length - key.slice(star + 1).length);
    selected = typeof value === 'string' ? value.replace('*', middle) : Object.fromEntries(Object.entries(value).map(([k,v]) => [k, typeof v === 'string' ? v.replace('*', middle) : v]));
  }
  if (!manifest.exports && subpath === '.') selected = manifest.module ?? manifest.main;
  while (selected && typeof selected === 'object') selected = selected.import ?? selected.node ?? selected.default;
  if (typeof selected !== 'string') throw new Error('No public ESM export: ' + specifier);
  if (process.env.WORKFLOW_TEST_SOURCE === '1' && match[1].startsWith('@earendil-works/pi-')) selected = selected.replace(/^(\.\/)?dist\//, 'src/').replace(/\.js$/, '.ts');
  return pathToFileURL(join(root, selected)).href;
}
registerHooks({ resolve(specifier, context, nextResolve) {
  if (!cache.has(specifier)) cache.set(specifier, esmTarget(specifier));
  const url = cache.get(specifier);
  return url ? { url, shortCircuit: true } : nextResolve(specifier, context);
}});
