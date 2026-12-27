import { analyze } from './sfnt.js';

self.onmessage = async ({ data: { id, blob, face } }) => {
  try {
    self.postMessage({ id, info: await analyze(blob, face) });
  } catch (e) {
    self.postMessage({ id, error: e.message || String(e) });
  }
};
