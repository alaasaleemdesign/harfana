const week = 7 * 86400000;
export const recent = (face, now = Date.now()) => !!face.addedAt && now - face.addedAt < week;
export const key = f => JSON.stringify([f.postscriptName,f.family,f.fullName,f.style]);
export function compareInventory(list, prior, now = Date.now()) {
  const old = new Map(prior || []), next = new Map();
  let added = 0;
  for (const f of list) {
    const id = f.postscriptName;
    const fresh = prior != null && !old.has(id) && !next.has(id);
    if (fresh) added++;
    f.addedAt = next.get(id) || old.get(id) || f.created || (fresh ? now : 0);
    next.set(id,f.addedAt);
  }
  return { added, next:[...next] };
}

// Only derived metadata is persisted. Never store a font file or a FontFace.
let memory = null;
function snapshot(write) {
  return new Promise((resolve,reject)=>{
    const req = indexedDB.open('harf-analysis',1);
    req.onupgradeneeded = () => req.result.createObjectStore('snapshots');
    req.onblocked = req.onerror = () => reject();
    req.onsuccess = () => {
      const db = req.result;
      try {
        const tx = db.transaction('snapshots', write ? 'readwrite':'readonly');
        const os = tx.objectStore('snapshots');
        const op = write ? os.put(write,'v1') : os.get('v1');
        tx.oncomplete = () => resolve(op.result);
        tx.onabort = tx.onerror = () => reject();
      } catch(e) { reject(e); }
      finally { db.close(); }
    };
  });
}
export async function readAnalysis() {
  if (memory) return memory;
  try { memory = new Map(await snapshot()); } catch { memory = new Map(); }
  return memory;
}
export async function saveAnalysis(list) {
  memory = new Map(list.filter(f=>f.digest && f.status==='ok' && f.info)
    .map(f=>[key(f), {digest:f.digest,info:f.info,method:f.method}]));
  try { await snapshot(memory); } catch { /* keep the session cache */ }
}
export async function fingerprint(blob) {
  try {
    const digest = await crypto.subtle.digest('SHA-256',await blob.arrayBuffer());
    return Array.from(new Uint8Array(digest), n=>n.toString(16).padStart(2,'0')).join('');
  } catch { return null; }
}
