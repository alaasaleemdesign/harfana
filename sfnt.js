// قارئ SFNT مصغّر: يقرأ من الـ Blob الأجزاء التي يحتاجها فقط.
const view = async (blob, off, len) => new DataView(await blob.slice(off, off + len).arrayBuffer());
const tag = (dv, o) => String.fromCharCode(dv.getUint8(o), dv.getUint8(o + 1), dv.getUint8(o + 2), dv.getUint8(o + 3));
const norm = (s) => String(s || '').toLowerCase().replace(/[\s\-_]/g, '');

async function directory(blob, offset) {
  const head = await view(blob, offset, 12);
  const version = head.getUint32(0);
  if (![0x00010000, 0x4f54544f, 0x74727565, 0x74797031].includes(version)) throw new Error('صيغة ملف غير معروفة (ليست TrueType/OpenType)');
  const n = head.getUint16(4);
  const recs = await view(blob, offset + 12, n * 16);
  const tables = {};
  for (let i = 0; i < n; i++) {
    const o = i * 16;
    tables[tag(recs, o)] = { checksum: recs.getUint32(o + 4), offset: recs.getUint32(o + 8), length: recs.getUint32(o + 12) };
  }
  return { version, tables };
}
const table = async (blob, dir, t) => dir.tables[t] ? view(blob, dir.tables[t].offset, dir.tables[t].length) : null;

function parseNames(dv) {
  const names = new Map();
  if (!dv) return names;
  const count = dv.getUint16(2), base = dv.getUint16(4);
  for (let i = 0; i < count; i++) {
    const o = 6 + i * 12;
    const platform = dv.getUint16(o), lang = dv.getUint16(o + 4), id = dv.getUint16(o + 6);
    const len = dv.getUint16(o + 8), at = base + dv.getUint16(o + 10);
    if (at + len > dv.byteLength) continue;
    let s = '';
    if (platform === 1) for (let j = 0; j < len; j++) s += String.fromCharCode(dv.getUint8(at + j));
    else for (let j = 0; j + 1 < len; j += 2) s += String.fromCharCode(dv.getUint16(at + j));
    if (!names.has(id)) names.set(id, []);
    // الإنجليزية أولًا
    if (lang === 0x409) names.get(id).unshift(s); else names.get(id).push(s);
  }
  return names;
}
const hasName = (names, id, value) => (names.get(id) || []).some((s) => norm(s) === norm(value));

function parseFvar(dv, names) {
  if (!dv) return null;
  const axesAt = dv.getUint16(4), axisCount = dv.getUint16(8), axisSize = dv.getUint16(10);
  const instCount = dv.getUint16(12), instSize = dv.getUint16(14);
  const axes = [], instances = [];
  for (let i = 0; i < axisCount; i++) {
    const o = axesAt + i * axisSize;
    axes.push({ tag: tag(dv, o), def: dv.getInt32(o + 8) / 65536 });
  }
  const start = axesAt + axisCount * axisSize;
  for (let i = 0; i < instCount; i++) {
    const o = start + i * instSize;
    const coords = axes.map((_, a) => dv.getInt32(o + 4 + a * 4) / 65536);
    const psId = instSize >= axisCount * 4 + 6 ? dv.getUint16(o + 4 + axisCount * 4) : 0xffff;
    instances.push({ subfamily: names.get(dv.getUint16(o)) || [], ps: names.get(psId) || [], coords });
  }
  return { axes, instances };
}

function parseStat(dv, names) {
  if (!dv) return [];
  const size = dv.getUint16(4), count = dv.getUint16(6), axesAt = dv.getUint32(8);
  const n = dv.getUint16(12), at = dv.getUint32(14);
  const tags = Array.from({ length: count }, (_, i) => tag(dv, axesAt + i * size));
  const order = Array.from({ length: count }, (_, i) => dv.getUint16(axesAt + i * size + 6));
  const out = [];
  for (let i = 0; i < n; i++) {
    const o = at + dv.getUint16(at + i * 2), format = dv.getUint16(o);
    if (format < 1 || format > 4) continue;
    const coords = {};
    if (format === 4) {
      for (let k = 0; k < dv.getUint16(o + 2); k++) coords[tags[dv.getUint16(o + 8 + k * 6)]] = dv.getInt32(o + 10 + k * 6) / 65536;
    } else coords[tags[dv.getUint16(o + 2)]] = dv.getInt32(o + 8) / 65536;
    const rank = Math.min(...Object.keys(coords).map((t) => order[tags.indexOf(t)]));
    for (const name of names.get(dv.getUint16(o + 6)) || []) out.push({ name, coords, rank });
  }
  return out;
}

// "Semi Bold Condensed" -> [semibold, condensed] ، والأسماء المركبة مثل "5-8" تبقى كلمة واحدة
function tokens(s) {
  const words = String(s || '').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[\s_,]+|(?<!\d)-|-(?!\d)/).filter(Boolean);
  const out = [];
  for (let i = 0; i < words.length; i++) {
    if (/^(semi|demi|extra|ultra)$/.test(words[i]) && words[i + 1]) out.push(words[i].replace('demi', 'semi') + words[++i]);
    else out.push(words[i]);
  }
  return out.filter((w) => !/^(regular|normal|roman)$/.test(w));
}
const inOrder = (a, b) => a.length === b.length && a.every((w, i) => w === b[i]);
const anyOrder = (a, b) => inOrder([...a].sort(), [...b].sort());

// كل الطرق لتوزيع كلمات النمط على قيم STAT، بشرط محور واحد لكل قيمة
function statParses(want, stat, ordered) {
  const found = new Map();
  const walk = (left, coords, rank) => {
    if (!left.length) { found.set(JSON.stringify(Object.entries(coords).sort()), coords); return; }
    for (const v of stat) {
      const t = tokens(v.name);
      if (!t.length || Object.keys(v.coords).some((a) => a in coords) || (ordered && v.rank <= rank)) continue;
      const at = ordered ? 0 : left.indexOf(t[0]);
      if (at < 0 || !t.every((w, i) => left[at + i] === w)) continue;
      walk([...left.slice(0, at), ...left.slice(at + t.length)], { ...coords, ...v.coords }, v.rank);
    }
  };
  if (want.length <= 8) walk(want, {}, -1);
  return [...found.values()];
}
const WEIGHTS = { thin: 100, hairline: 100, extralight: 200, ultralight: 200, light: 300, semilight: 350, book: 400, medium: 500, semibold: 600, bold: 700, extrabold: 800, ultrabold: 800, black: 900, heavy: 900 };
const WIDTHS = { ultracondensed: 50, extracondensed: 62.5, condensed: 75, semicondensed: 87.5, semiexpanded: 112.5, expanded: 125, extraexpanded: 150 };

// أي إحداثيات في الخط المتغير تقابل هذا الوجه؟ مرتبة من الأوثق إلى الأضعف
function matchVariable(fvar, stat, names, face) {
  const defaults = Object.fromEntries(fvar.axes.map((a) => [a.tag, a.def]));
  const result = (how, changes) => ({ how, coords: { ...defaults, ...changes } });
  const instance = (how, i) => result(how, Object.fromEntries(fvar.axes.map((a, k) => [a.tag, i.coords[k]])));
  const bases = [...(names.get(16) || []), ...(names.get(1) || [])];
  const prefixes = [...(names.get(25) || []), ...bases];

  let i = fvar.instances.find((x) => x.ps.some((s) => norm(s) === norm(face.postscriptName)));
  if (i) return instance('PostScript', i);
  i = fvar.instances.find((x) => x.subfamily.some((s) => prefixes.some((p) => norm(p + s) === norm(face.postscriptName))));
  if (i) return instance('اسم النسخة', i);

  // Windows قد ينقل جزءًا من اسم النمط إلى اسم العائلة (مثل Display أو 5-8)
  const family = tokens(face.family);
  const base = bases.map(tokens).filter((b) => b.every((w) => family.includes(w))).sort((a, b) => b.length - a.length)[0];
  const style = tokens(face.style);
  const extra = base ? family.filter((w) => !base.includes(w) && !style.includes(w)) : [];
  const want = [...extra, ...style];

  // لا نقبل إلا نتيجة وحيدة؛ الالتباس يعني «غير مطابق» لا تخمينًا
  const unique = (list) => (new Set(list.map((x) => x.coords.join())).size === 1 ? list[0] : null);
  for (const test of [inOrder, anyOrder]) {
    i = unique(fvar.instances.filter((x) => x.subfamily.some((s) => test(tokens(s), want))));
    if (i) return instance('اسم النسخة', i);
  }
  if (!want.length) return result('الوضع الافتراضي', {});

  // أسماء قيم المحاور من جدول STAT، بترتيب المحاور أولًا
  for (const ordered of [true, false]) {
    const parses = statParses(want, stat, ordered);
    if (parses.length === 1) return result('STAT', Object.fromEntries(Object.entries(parses[0]).filter(([t]) => t in defaults)));
    if (parses.length > 1) break;
  }

  // استنتاج من كلمات الوزن والعرض القياسية فقط
  const guess = {};
  const ok = want.every((w) => {
    if (w in WEIGHTS && 'wght' in defaults) { guess.wght = WEIGHTS[w]; return true; }
    if (w in WIDTHS && 'wdth' in defaults) { guess.wdth = WIDTHS[w]; return true; }
    if (/^(italic|oblique)$/.test(w)) { if ('ital' in defaults) guess.ital = 1; return 'ital' in defaults || /italic|oblique/i.test(bases.concat(names.get(2) || []).join(' ')); }
    return false;
  });
  return ok ? result('استنتاج', guess) : null;
}

function pickCmap(dv) {
  const n = dv.getUint16(2);
  let best = null;
  for (let i = 0; i < n; i++) {
    const p = dv.getUint16(4 + i * 8), e = dv.getUint16(6 + i * 8), off = dv.getUint32(8 + i * 8);
    const fmt = dv.getUint16(off);
    let score = 0;
    if ((p === 3 && e === 10) || (p === 0 && (e === 4 || e === 6))) score = fmt === 12 || fmt === 13 ? 5 : 3;
    else if ((p === 3 && e === 1) || (p === 0 && e <= 3)) score = 4;
    else if (p === 3 && e === 0) score = 2;
    else if (p === 1 && e === 0) score = 1;
    if (score && (!best || score > best.score)) best = { score, off, fmt, symbol: p === 3 && e === 0, mac: p === 1 };
  }
  if (!best) throw new Error('لا يوجد جدول cmap مقروء');
  return best;
}

export function parseCmap(dv) {
  const { off, fmt, symbol, mac } = pickCmap(dv);
  const ranges = [];
  const add = (a, b) => {
    const last = ranges[ranges.length - 1];
    if (last && a <= last[1] + 1) last[1] = Math.max(last[1], b); else ranges.push([a, b]);
  };
  if (fmt === 4) {
    const seg = dv.getUint16(off + 6) / 2;
    const ends = off + 14, starts = ends + seg * 2 + 2, deltas = starts + seg * 2, offsets = deltas + seg * 2;
    for (let i = 0; i < seg; i++) {
      const end = dv.getUint16(ends + i * 2), start = dv.getUint16(starts + i * 2);
      const delta = dv.getUint16(deltas + i * 2), ro = dv.getUint16(offsets + i * 2);
      for (let c = start; c <= end && c !== 0xffff; c++) {
        let g;
        if (ro === 0) g = (c + delta) & 0xffff;
        else {
          const at = offsets + i * 2 + ro + (c - start) * 2;
          if (at + 1 >= dv.byteLength) continue;
          g = dv.getUint16(at);
          if (g) g = (g + delta) & 0xffff;
        }
        if (g) add(c, c);
      }
    }
  } else if (fmt === 12 || fmt === 13) {
    const groups = dv.getUint32(off + 12);
    for (let i = 0; i < groups; i++) {
      const o = off + 16 + i * 12;
      let start = dv.getUint32(o);
      const end = dv.getUint32(o + 4);
      if (dv.getUint32(o + 8) === 0) start++; // الرمز الأول يشير إلى .notdef
      if (start <= end) add(start, end);
    }
  } else if (fmt === 6) {
    const first = dv.getUint16(off + 6), count = dv.getUint16(off + 8);
    for (let i = 0; i < count; i++) if (dv.getUint16(off + 10 + i * 2)) add(first + i, first + i);
  } else if (fmt === 0) {
    for (let c = 0; c < 256; c++) if (dv.getUint8(off + 6 + c)) add(c, c);
  } else throw new Error(`صيغة cmap غير مدعومة (${fmt})`);
  // خطوط Mac Roman: نثق بنطاق ASCII فقط
  return { ranges: mac ? ranges.filter(([a]) => a < 128).map(([a, b]) => [a, Math.min(b, 127)]) : ranges, symbol };
}

async function readFaces(blob) {
  const magic = tag(await view(blob, 0, 4), 0);
  if (magic === 'wOFF' || magic === 'wOF2') throw new Error('ملف WOFF مضغوط: لا يمكن قراءة cmap منه');

  // داخل ملفات TTC يجب تحديد الوجه الصحيح، وإلا عرض المتصفح الوجه الأول
  let offsets = [0];
  if (magic === 'ttcf') {
    const n = (await view(blob, 8, 4)).getUint32(0);
    const list = await view(blob, 12, n * 4);
    offsets = Array.from({ length: n }, (_, i) => list.getUint32(i * 4));
  }
  const faces = [];
  for (const offset of offsets) {
    const dir = await directory(blob, offset);
    const names = parseNames(await table(blob, dir, 'name'));
    faces.push({ offset, dir, names, fvar: parseFvar(await table(blob, dir, 'fvar'), names) });
  }
  return { magic, faces };
}

// كل الأوجه داخل ملف مستورد (أوجه TTC ونسخ الخط المتغير)
export async function listFaces(blob) {
  const { faces } = await readFaces(blob);
  return faces.flatMap(({ names, fvar }) => {
    const first = (...ids) => ids.map((id) => names.get(id)?.[0]).find((s) => s?.trim()) || '';
    const family = first(16, 1), ps = first(6);
    const one = { family, style: first(17, 2) || 'Regular', fullName: first(4), postscriptName: ps };
    if (!fvar?.instances.length) return [one];
    const prefix = (first(25) || family).replace(/[^A-Za-z0-9]/g, '');
    return fvar.instances.map((i) => {
      const style = i.subfamily[0] || 'Regular';
      return { family, style, fullName: `${family} ${style}`, postscriptName: i.ps[0] || `${prefix}-${style.replace(/[^A-Za-z0-9]/g, '')}` };
    });
  });
}

export async function analyze(blob, face) {
  const { magic, faces } = await readFaces(blob);
  const chosen = faces.find((f) => hasName(f.names, 6, face.postscriptName))
    || faces.find((f) => f.fvar?.instances.some((i) => i.ps.some((s) => norm(s) === norm(face.postscriptName))))
    || faces.find((f) => hasName(f.names, 4, face.fullName))
    || (faces.length === 1 ? faces[0] : null);
  if (!chosen) throw new Error('تعذر تحديد الوجه المطلوب داخل مجموعة TTC');

  const { dir, names, fvar, offset } = chosen;
  const cmapTable = await table(blob, dir, 'cmap');
  if (!cmapTable) throw new Error('الخط لا يحتوي جدول cmap');
  const info = { ...parseCmap(cmapTable), ttcOffset: magic === 'ttcf' ? offset : null, weight: null, width: 5, italic: /italic|oblique/i.test(face.style), variation: null, note: null, arabShaping: false };

  const os2 = await table(blob, dir, 'OS/2');
  if (os2 && os2.byteLength >= 64) {
    info.weight = os2.getUint16(4);
    info.width = os2.getUint16(6);
    info.italic = info.italic || !!(os2.getUint16(62) & 1);
  }
  const head = await table(blob, dir, 'head');
  if (head && head.byteLength >= 54) {
    // بصمة الملف: تربط الوجه بملفه على القرص دون الاعتماد على الأسماء
    info.fp = `${blob.size}-${head.getUint32(8)}-${head.getUint32(32)}`;
    const upm = head.getUint16(18) || 1000;
    let height = os2 && os2.byteLength >= 78 ? os2.getUint16(74) + os2.getUint16(76) : 0;
    const hhea = await table(blob, dir, 'hhea');
    if (hhea) height = Math.max(height, hhea.getInt16(4) - hhea.getInt16(6));
    info.vratio = height / upm;
  }
  if (fvar && fvar.axes.length) {
    const m = matchVariable(fvar, parseStat(await table(blob, dir, 'STAT'), names), names, face);
    if (m) {
      info.variation = Object.entries(m.coords).map(([t, v]) => `"${t}" ${v}`).join(', ');
      info.match = m.how;
      if (m.coords.wght >= 50) info.weight = Math.round(m.coords.wght); // بعض الخطوط تستخدم مقياسًا خاصًا للمحور
    } else {
      info.match = null;
      info.instances = fvar.instances.map((i) => i.subfamily[0]).filter(Boolean);
      // أسماء وأرقام فقط، للمساعدة في تشخيص المطابقة
      info.debug = { axes: fvar.axes.map((a) => a.tag), instances: fvar.instances.map((i) => [i.subfamily[0], ...i.coords]), stat: parseStat(await table(blob, dir, 'STAT'), names) };
      info.note = 'خط متغير: لم تُطابَق النسخة، والمعروض هو الوضع الافتراضي';
    }
    info.variable = true;
  }
  const gsub = await table(blob, dir, 'GSUB');
  if (gsub) {
    const at = gsub.getUint16(4), count = gsub.getUint16(at);
    for (let i = 0; i < count; i++) if (tag(gsub, at + 2 + i * 6) === 'arab') info.arabShaping = true;
  }
  if (!info.arabShaping) info.arabShaping = !!dir.tables.morx || covers(info.ranges, 0xfe91);
  return info;
}

// يستخرج وجهًا واحدًا من TTC كملف SFNT مستقل
export async function extractFace(blob, offset) {
  const { version, tables } = await directory(blob, offset);
  const list = Object.entries(tables).sort(([a], [b]) => (a < b ? -1 : 1));
  const n = list.length, header = new DataView(new ArrayBuffer(12 + n * 16));
  const log = Math.floor(Math.log2(n));
  header.setUint32(0, version); header.setUint16(4, n);
  header.setUint16(6, 16 << log); header.setUint16(8, log); header.setUint16(10, n * 16 - (16 << log));
  const parts = [header.buffer];
  let pos = header.byteLength;
  list.forEach(([t, r], i) => {
    const o = 12 + i * 16;
    for (let k = 0; k < 4; k++) header.setUint8(o + k, t.charCodeAt(k));
    header.setUint32(o + 4, r.checksum); header.setUint32(o + 8, pos); header.setUint32(o + 12, r.length);
    const pad = (4 - (r.length % 4)) % 4;
    parts.push(blob.slice(r.offset, r.offset + r.length), new Uint8Array(pad));
    pos += r.length + pad;
  });
  return new Blob(parts);
}

export function covers(ranges, cp) {
  let lo = 0, hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cp < ranges[mid][0]) hi = mid - 1;
    else if (cp > ranges[mid][1]) lo = mid + 1;
    else return true;
  }
  return false;
}
