import assert from 'node:assert/strict';
import { loadExtensions } from '../../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js';
const loaded = await loadExtensions([process.env.APPROVAL_PROBE], process.env.APPROVAL_PACKAGE_ROOT);
assert.deepEqual(loaded.errors, []);
const { requestDonorApproval, approvalPayload } = globalThis.__approvalAdapter;
let mounted = false;
const result = await requestDonorApproval({ mode: 'tui', hasUI: true, ui: { custom() { mounted = true; throw Error('must not mount'); } } },
  approvalPayload('bash', '/', { command: 'echo proof' }), new AbortController().signal, false, 1000);
assert.equal(result, 'deny'); assert.equal(mounted, false);
assert.equal(loaded.extensions[0].handlers.size, 0);
console.log('dependency/entry failure denied without donor registration or UI');
