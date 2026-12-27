import { key, fingerprint } from './history.js';
// الاكتشاف والتحليل والتحميل
import { analyze, extractFace, listFaces, covers } from './sfnt.js';

const span = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
const ARABIC = [...span(0x621, 0x63a), ...span(0x641, 0x64a)];
const LATIN = [...span(65, 90), ...span(97, 122)];
const HARAKAT = span(0x64b, 0x652);
const AR_DIGITS = span(0x660, 0x669);
const all = (ranges, list) => list.every((c) => covers(ranges, c));
const IGNORABLE = /[\s\p{Default_Ignorable_Code_Point}\p{Cc}]/u;

const STYLE_WEIGHTS = [[/thin|hairline/, 100], [/(extra|ultra)[ -]?light/, 200], [/semi[ -]?light/, 350], [/light/, 300], [/medium/, 500], [/(semi|demi)[ -]?bold/, 600], [/(extra|ultra)[ -]?bold/, 800], [/black|heavy/, 900], [/bold/, 700]];
const weightFromStyle = (s) => (STYLE_WEIGHTS.find(([re]) => re.test(s.toLowerCase())) || [null, 400])[1];

let ids = 0;
function makeFace(meta, data, source) {
  const clean = (s) => (s || '').trim();
  const fullName = clean(meta.fullName) || clean(meta.postscriptName);
  const family = clean(meta.family) || fullName || 'بلا اسم';
  const style = clean(meta.style) || 'Regular';
  return {
    id: ids++, data, source, family, style, fullName: fullName || family,
    postscriptName: clean(meta.postscriptName) || fullName || family,
    group: source === 'imported' ? `\u0001${family}` : family,
    fallbackName: !clean(meta.family),
    weight: weightFromStyle(style), italic: /italic|oblique/i.test(style), width: 5,
    info: null, status: 'pending', error: null, method: null,
  };
}

export async function discover() {
  return (await window.queryLocalFonts()).map((data) => makeFace(data, data, 'system'));
}

// ملفات من مجلد يختاره المستخدم: تُقرأ في الذاكرة فقط
export async function importFiles(files, onProgress) {
  const faces = [], skipped = [];
  let n = 0;
  for (const file of files) {
    onProgress(++n);
    const ext = (file.name.match(/\.([^.]+)$/)?.[1] || '').toLowerCase();
    if (ext === 'woff' || ext === 'woff2') { skipped.push([file.name, 'WOFF غير مدعوم في الاستيراد']); continue; }
    if (ext && !['ttf', 'otf', 'ttc', 'otc'].includes(ext)) continue;
    try {
      for (const meta of await listFaces(file)) faces.push(makeFace(meta, { blob: async () => file }, 'imported'));
    } catch (e) {
      if (ext) skipped.push([file.name, e.message]);
    }
  }
  return { faces, skipped };
}

function applyInfo(face, info) {
  face.info = info;
  face.weight = info.weight || face.weight;
  face.width = info.width || 5;
  face.italic = info.italic;
  const r = info.ranges;
  face.arabic = !info.symbol && all(r, ARABIC);
  face.arabicPartial = !face.arabic && ARABIC.some((c) => covers(r, c));
  face.latin = !info.symbol && all(r, LATIN);
  face.harakat = face.arabic && all(r, HARAKAT);
  face.arDigits = face.arabic && all(r, AR_DIGITS);
}

const toBuffer = async (face, blob) =>
  (face.info.ttcOffset === null ? blob : await extractFace(blob, face.info.ttcOffset)).arrayBuffer();

// يحاول ببيانات الملف أولًا، ثم local() بالاسم الدقيق. لا بديل غيرهما.
async function makeFontFace(face, alias, blob) {
  try {
    const ff = new FontFace(alias, await toBuffer(face, blob || await face.data.blob()));
    await ff.load();
    face.method = 'bytes';
    return ff;
  } catch (first) {
    try {
      if (face.source === 'imported') throw first;
      const q = (s) => s.replace(/["\\]/g, '\\$&');
      const ff = new FontFace(alias, `local("${q(face.postscriptName)}"), local("${q(face.fullName)}")`);
      await ff.load();
      face.method = 'local';
      return ff;
    } catch {
      throw new Error(`رفض المتصفح تحميل الملف (${first.name}: ${first.message})`);
    }
  }
}

function fail(face, e) {
  face.status = 'failed';
  face.error = e && e.name === 'NotReadableError' ? 'تعذرت قراءة ملف الخط من القرص' : (e.message || String(e));
}

// تحليل كل وجه في Worker واختبار تحميله فعليًا ثم تحريره من الذاكرة
export function scan(faces, { onProgress, signal, previous }) {
  let worker = null;
  const waiting = new Map();
  try {
    worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = ({ data }) => { waiting.get(data.id)?.(data); waiting.delete(data.id); };
    worker.onerror = () => { worker = null; waiting.forEach((done) => done({ retry: true })); waiting.clear(); };
  } catch { worker = null; }

  const inWorker = (face, blob) => new Promise((resolve) => {
    waiting.set(face.id, resolve);
    worker.postMessage({ id: face.id, blob, face: { family: face.family, postscriptName: face.postscriptName, fullName: face.fullName, style: face.style } });
  });

  let next = 0, done = 0;
  const lane = async () => {
    while (next < faces.length && !signal.aborted) {
      const face = faces[next++];
      try {
        const blob = await face.data.blob();
        const cached = previous?.get(key(face));
        if (previous) face.digest = await fingerprint(blob);
        if (signal.aborted) return;
        if (face.digest && cached?.digest === face.digest) {
          applyInfo(face,cached.info);
          face.method = cached.method;
          face.status = 'ok';
          face.reused = true;
          onProgress(++done,face);
          continue;
        }
        let res = worker ? await inWorker(face, blob) : { retry: true };
        if (res.retry) res = { info: await analyze(blob, face) };
        if (res.error) throw new Error(res.error);
        applyInfo(face, res.info);
        await makeFontFace(face, `harf-test-${face.id}`, blob); // لا يُضاف إلى document.fonts
        face.status = 'ok';
      } catch (e) {
        fail(face, e);
      }
      onProgress(++done, face);
    }
  };
  return Promise.all([lane(), lane(), lane(), lane()]).finally(() => worker?.terminate());
}

// ذاكرة محدودة للخطوط الظاهرة فقط
const LIMIT = 160;
const cache = new Map();
let serial = 0;

export function load(face) {
  let entry = cache.get(face.id);
  if (entry) { cache.delete(face.id); cache.set(face.id, entry); return entry.promise; }
  const alias = `harf-${++serial}`;
  entry = { ff: null, dead: false };
  entry.promise = makeFontFace(face, alias).then((ff) => {
    if (!entry.dead) { entry.ff = ff; document.fonts.add(ff); }
    return alias;
  }).catch((e) => { cache.delete(face.id); fail(face, e); throw e; });
  cache.set(face.id, entry);
  while (cache.size > LIMIT) {
    const [key, old] = cache.entries().next().value;
    old.dead = true;
    if (old.ff) document.fonts.delete(old.ff);
    cache.delete(key);
  }
  return entry.promise;
}

export function clearCache() {
  cache.forEach((e) => { e.dead = true; if (e.ff) document.fonts.delete(e.ff); });
  cache.clear();
}

export function missingChars(face, text) {
  if (!face.info) return new Set();
  const { ranges, symbol } = face.info;
  const out = new Set();
  for (const ch of text) {
    if (IGNORABLE.test(ch)) continue;
    const cp = ch.codePointAt(0);
    if (!covers(ranges, cp) && !(symbol && cp < 256 && covers(ranges, 0xf000 + cp))) out.add(ch);
  }
  return out;
}

// الخطوط الرمزية تضع رموزها في منطقة الاستخدام الخاص U+F0xx
export function mapChar(face, ch) {
  const cp = ch.codePointAt(0);
  return face.info?.symbol && cp > 32 && cp < 256 && !covers(face.info.ranges, cp) ? String.fromCharCode(0xf000 + cp) : ch;
}

