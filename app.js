import { key, recent, compareInventory, readAnalysis, saveAnalysis } from './history.js';
import { discover, importFiles, scan, load, clearCache, missingChars, mapChar } from './fonts.js?v=34';
import { STRINGS } from './i18n.js?v=36';

const $ = (id) => document.getElementById(id);
const $$ = (q) => document.querySelectorAll(q);
const DEFAULTS = { text: 'الإبداع يبدأ من التفاصيل', size: 48, fg: null, bg: null, lang: 'all', fullOnly: true, view: 'grid', cols: '0', sort: 'asc', split: false, fit: true, theme: 'dark', ui: 'ar' };
const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* التخزين معطل */ } },
};
const settings = { ...DEFAULTS, ...store.get('harf.settings', {}) };
const favorites = new Set(store.get('harf.favorites', []));
const selected = new Set();
const chosen = new Map(); // العائلة -> الوجه المختار
let faces = [], families = new Map(), items = [], comparing = false, favOnly = false, query = '';
let recentOnly = false, recentFull = false, lastCheck = 0;
let retryOnReturn = false;
let inventory = store.get('harf.inventory.v1',null);
const fullFilter = () => recentOnly ? recentFull : settings.fullOnly;
function announceNew(count) {
  if (!count) return;
  const notify = () => toast(t('newNotice') + ' · ' + fmt(count),4200);
  if ($('intro').hidden) notify(); else setTimeout(notify,1750);
}
let controller = null, stats = null, source = 'all', skipped = [], busy = false;
let state = null, progressText = '', revealing = false;
const collator = new Intl.Collator(['ar', 'en'], { numeric: true });
const motionQuery = matchMedia('(prefers-reduced-motion: reduce)');
const rootMotion = document.documentElement;
let motionMode = location.hash === '#play-motion' ? 'on' : store.get('harf.motion','on');
if (!['on','off','auto'].includes(motionMode)) motionMode = 'on';
const still = { get matches() { return motionMode === 'off' || (motionMode === 'auto' && motionQuery.matches); } };
rootMotion.dataset.motion = still.matches ? 'off' : 'on';
const canScan = 'queryLocalFonts' in window;
const canFolder = 'webkitdirectory' in document.createElement('input') && !matchMedia('(pointer: coarse)').matches;
const t = (k) => STRINGS[settings.ui]?.[k] ?? STRINGS.ar[k] ?? k;

const el = (tag, props = {}, ...kids) => {
  const n = Object.assign(document.createElement(tag), props);
  n.append(...kids);
  return n;
};
const icon = (name) => {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'ic');
  svg.setAttribute('aria-hidden', 'true');
  svg.innerHTML = `<use href="#i-${name}"/>`;
  return svg;
};

/* ---------- الحالات والرسائل ---------- */
const STATES = {
  emptyNew: ['emptyNew','emptyNewB'],
  welcome: ['welcomeT', 'welcomeB', 'welcomeCta'], unsupported: ['unsupportedT', 'unsupportedB'],
  waiting: ['waitT', 'waitB'], loading: ['loadT', 'loadB'], denied: ['deniedT', 'deniedB', 'retry'],
  error: ['errorT', null, 'retry'], zero: ['zeroT', 'zeroB', 'retry'],
  none: ['noneT', 'noneB'], noFav: ['noFavT', 'noFavB'], noCmp: ['noCmpT', 'noCmpB'],
};
let detail = '';
function message(name, extra) {
  if (extra !== undefined) detail = extra;
  state = name;
  const box = $('message');
  box.hidden = !name;
  if (!name) return;
  const [title, body, cta] = STATES[name];
  box.replaceChildren(el('h2', { textContent: t(title) }), el('p', { textContent: body ? t(body) : detail }));
  if (name === 'waiting' || name === 'loading') box.append(el('i', { className: 'loader' }));
  const row = el('div', { className: 'row' });
  if (cta) row.append(el('button', { className: 'primary', textContent: t(cta), onclick: startScan }));
  if (['welcome', 'unsupported', 'denied', 'error', 'zero'].includes(name)) {
    row.append(el('button', { className: name === 'unsupported' ? 'primary' : 'ghost', textContent: t(canFolder ? 'importFolder' : 'importFiles'), onclick: pickFiles }));
    box.append(row, el('small', { textContent: t('privacy') }));
  }
}

/* ---------- الفحص ---------- */
async function startScan(mode) {
  if (busy) return;
  const background = mode === 'return';
  if (!canScan) return message('unsupported');
  controller?.abort();
  controller = new AbortController();
  const { signal } = controller;
  setBusy(true);
  if (!background) closePops();
  if (!faces.length) message('waiting');
  const t0 = performance.now();
  let found;
  try {
    found = await discover();
  } catch (e) {
    setBusy(false);
    if (background) return;
    const denied = e.name === 'NotAllowedError' || e.name === 'SecurityError';
    faces = faces.filter((f) => f.source === 'imported'); group(); refresh();
    return message(denied ? 'denied' : 'error', `${e.name}: ${e.message}`);
  }
  const enumerationMs = performance.now() - t0;
  if (background && !found.length) { setBusy(false); return; }
  const current = installed();
  if (background && current.length === found.length) {
    const known = new Map(current.map(f=>[key(f),f]));
    if (found.every(f=>known.has(key(f))) && Date.now()-lastCheck < 60000) {
      setBusy(false);
      if (current.some(f=>f.wasRecent !== recent(f))) refresh(true);
      return;
    }
  }
  if (!found.length) {
    setBusy(false);
    faces = faces.filter((f) => f.source === 'imported'); group(); refresh();
    return message('zero');
  }
  const prior = store.get('harf.inventory.v1',inventory);
  const delta = compareInventory(found,Array.isArray(prior) ? prior : null);
  const previous = await readAnalysis();
  const byKey = new Map(current.map(f=>[key(f),f]));
  function publish() {
    const picks = new Map(faces.filter(f=>chosen.get(f.group)===f.id).map(f=>[f.group,key(f)]));
    clearCache();
    faces = [...found, ...faces.filter((f) => f.source === 'imported')]; chosen.clear(); stats = null;
    $('report').disabled = true;
    for (const f of faces) if (picks.get(f.group) === key(f)) chosen.set(f.group,f.id);
  }
  if (!background) { publish(); group(); refresh(); }
  await analyse(found, signal, 'analysing',previous,background);
  if (signal.aborted) return;
  if (background && found.length === current.length && found.every(f=>{
    const old=byKey.get(key(f));
    return old && f.reused && old.digest === f.digest && old.addedAt === f.addedAt && old.wasRecent === recent(f);
  })) {
    lastCheck=Date.now();
    setBusy(false);
    showStats();
    return;
  }
  inventory = delta.next;
  store.set('harf.inventory.v1',inventory);
  lastCheck = Date.now();
  await saveAnalysis(found);
  if (background) publish();
  stats = { enumerationMs, totalMs: performance.now() - t0 };
  setBusy(false);
  $('report').disabled = false;
  revealing = !items.length || !mounted.size;
  group(); refresh(true);
  announceNew(delta.added);
  if (!delta.added && !background && mode?.type === 'click') toast(t('checkedFonts')+' · '+fmt(found.length),3000);
}

async function analyse(list, signal, label, previous, background=false) {
  const bar = $('progress');
  bar.hidden = false; bar.max = list.length || 1; bar.value = 0;
  let last = performance.now(), shown = false;
  await scan(list, {
    signal, previous,
    onProgress(done) {
      if (signal.aborted) return;
      bar.value = done;
      progressText = `${t(label)} ${done} / ${list.length}`;
      showStats();
      // أول دفعة تظهر بحركة متتابعة، وما بعدها يُحدَّث بهدوء
      if (!background && performance.now() - last > (shown ? 1500 : 500)) {
        last = performance.now();
        if (!shown) revealing = true;
        refresh(true);
        shown = shown || items.length > 0;
      }
    },
  });
  if (signal.aborted) return;
  progressText = '';
  bar.hidden = true;
}

function group() {
  families = new Map();
  for (const f of faces) {
    if (!families.has(f.group)) families.set(f.group, []);
    families.get(f.group).push(f);
  }
  for (const list of families.values()) list.sort((a, b) => a.width - b.width || a.weight - b.weight || a.italic - b.italic || collator.compare(a.style, b.style));
}

/* ---------- الفلترة ---------- */
const faceKey = (f) => `${f.source === 'imported' ? 'i' : ''}p:${f.postscriptName}`;
const familyKey = (f) => `f:${f.group}`;
const keyOf = (f) => (settings.split ? faceKey(f) : familyKey(f));

function passes(f) {
  if (recentOnly && !recent(f)) return false;
  if (source !== 'all' && f.source !== source) return false;
  if (settings.lang === 'ar' && !f.arabic) return false;
  if (settings.lang === 'en' && !f.latin) return false;
  if (fullFilter() && (!f.info || f.status === 'failed' || missingChars(f, settings.text.normalize() || DEFAULTS.text).size)) return false;
  if (favOnly && !favorites.has(faceKey(f)) && !favorites.has(familyKey(f))) return false;
  if (comparing && !selected.has(faceKey(f)) && !selected.has(familyKey(f))) return false;
  return !query || `${f.family}\n${f.fullName}\n${f.postscriptName}`.toLowerCase().includes(query);
}

const score = (f) => Math.abs(f.weight - 400) + (f.italic ? 1000 : 0) + Math.abs(f.width - 5) * 500;

function representative(list) {
  const pick = list.find((f) => f.id === chosen.get(f.group));
  if (pick) return pick;
  const text = settings.text.normalize();
  const rank = (f) => score(f) + (f.status === 'failed' ? 1e5 : 0) + (missingChars(f, text).size ? 1e4 : 0);
  return list.reduce((a, b) => (rank(b) < rank(a) ? b : a));
}

const fmt = (n) => n.toLocaleString('en-US');
function showStats() {
  const out = $('stats');
  if (progressText) return out.replaceChildren(el('span', { textContent: progressText }));
  if (!faces.length) return out.replaceChildren();
  out.replaceChildren(...[['total', faces.length], ['families', families.size], ['results', items.length]]
    .map(([k, v]) => el('span', {}, t(k), el('b', { textContent: fmt(v) }))));
}

function refresh(keepScroll) {
  for (const f of faces) f.wasRecent = recent(f);
  const newly = faces.filter(f => f.wasRecent);
  const count = settings.split ? newly.length : new Set(newly.map(f=>f.group)).size;
  $('newCount').textContent = count || '';
  $('newCount').parentElement.title = t('recentHint');
  moveInk();
  if (settings.split) items = faces.filter(passes).map((f) => ({ face: f, list: [f] }));
  else {
    items = [];
    for (const list of families.values()) {
      const ok = list.filter(passes);
      if (ok.length) items.push({ face: representative(ok), list: ok });
    }
  }
  const dir = settings.sort === 'asc' ? 1 : -1;
  items.sort((a, b) => dir * (collator.compare(a.face.family, b.face.family) || a.face.weight - b.face.weight || collator.compare(a.face.fullName, b.face.fullName)));
  if (recentOnly) {
    for (const item of items) item.newest = Math.max(...item.list.map(f=>f.addedAt));
    items.sort((a,b)=>b.newest-a.newest);
  }
  if (!keepScroll) { toResults(); revealing = true; }
  if (faces.length) {
    if (items.length) message(null);
    else if (busy) message('loading');
    else if (recentOnly && !count) message('emptyNew');
    else message(comparing && !selected.size ? 'noCmp' : favOnly && !favorites.size ? 'noFav' : 'none');
  }
  showStats();
  layout();
}

/* ---------- التمرير الافتراضي (على مستوى الصفحة ليظهر التذييل في النهاية) ---------- */
const GAP = 16, CHROME = 63;
let columns = 1, tops = [0], canvasWidth = 0;
const mounted = new Map();

function rowOf(y) {
  let lo = 0, hi = tops.length - 2;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (tops[mid] <= y) lo = mid; else hi = mid - 1;
  }
  return Math.max(0, lo);
}

// الحجم الموحد: ارتفاع الصف يتبع أطول خط فيه. التلاؤم التلقائي: ارتفاع ثابت
function rowHeight(start) {
  let ratio = 2.1;
  if (!settings.fit) {
    ratio = 1.7;
    for (let i = start; i < start + columns && i < items.length; i++) ratio = Math.max(ratio, (items[i].face.info?.vratio || 0) * 1.15);
    ratio = Math.min(ratio, 4);
  }
  const preview = Math.round(settings.size * ratio);
  return (settings.fit ? Math.max(preview, 100) : preview) + CHROME + GAP + (settings.fit ? 0 : 12);
}

// المسافة التي تجاوزها المستخدم داخل قائمة البطاقات
const scrolledInto = () => $('dock').offsetHeight - $('canvas').getBoundingClientRect().top;
function toResults() {
  const y = scrolledInto();
  if (y > 0) scrollBy({ top: -y - 8, behavior: 'instant' });
}

function layout() {
  const y = scrolledInto();
  const anchor = y > 0 ? rowOf(y) * columns : 0, offset = y > 0 ? y - (tops[rowOf(y)] || 0) : 0;
  const width = canvasWidth = $('canvas').clientWidth;
  const min = Math.min(width, Math.max(300, settings.size * 7));
  columns = settings.view === 'list' || comparing ? 1 : +settings.cols || Math.max(1, Math.floor((width + GAP) / (min + GAP)));
  if (width < 560) columns = 1;
  tops = [0];
  for (let i = 0; i < items.length; i += columns) tops.push(tops[tops.length - 1] + rowHeight(i));
  $('canvas').style.height = `${tops[tops.length - 1]}px`;
  mounted.forEach((n) => n.remove());
  mounted.clear();
  if (y > 0 && items.length) {
    const target = (tops[Math.floor(anchor / columns)] || 0) + offset;
    scrollBy({ top: target - scrolledInto(), behavior: 'instant' });
  }
  draw();
}

function draw() {
  closeDetails();
  const top = -$('canvas').getBoundingClientRect().top;
  const first = Math.max(0, rowOf(top) - 1) * columns;
  const last = Math.min(items.length, (rowOf(top + innerHeight) + 2) * columns);
  mounted.forEach((node, i) => { if (i < first || i >= last) { node.remove(); mounted.delete(i); } });
  let order = 0;
  for (let i = first; i < last; i++) {
    if (mounted.has(i)) continue;
    const node = card(items[i]);
    const col = i % columns, row = Math.floor(i / columns);
    Object.assign(node.style, {
      top: `${tops[row]}px`,
      insetInlineStart: `calc(${col} * (100% + ${GAP}px) / ${columns})`,
      width: `calc((100% - ${(columns - 1) * GAP}px) / ${columns})`,
      height: `${tops[row + 1] - tops[row] - GAP}px`,
    });
    if (revealing && !still.matches) {
      node.classList.add('reveal');
      node.style.setProperty('--i', Math.min(order++, 9));
      node.addEventListener('animationend', () => node.classList.remove('reveal'), { once: true });
    }
    mounted.set(i, node);
    $('canvas').append(node);
  }
  if (mounted.size) revealing = false;
}

function traits(f) {
  return [f.arabic && t('fArabic'), f.arabicPartial && t('fPartial'), f.latin && t('fLatin'), f.info?.symbol && t('fSymbol'),
    f.harakat && t('fHarakat'), f.arDigits && t('fDigits'), f.arabic && !f.info.arabShaping && t('fShaping'),
    f.source === 'imported' && t('fImported'), f.fallbackName && t('fFallback'), f.info?.match === 'استنتاج' && t('fGuess'), f.method === 'local' && t('fLocal'), f.info?.note && t('fVar')].filter(Boolean);
}

function card(item) {
  const f = item.face, key = keyOf(f);
  const label = settings.split ? f.fullName : f.family;
  const node = el('article', { className: `card${selected.has(key) ? ' selected' : ''}` });
  const button = (cls, name, tip) => {
    const b = el('button', { className: `act ${cls}`, title: tip, type: 'button' }, icon(name));
    b.setAttribute('aria-label', tip);
    return b;
  };
  const copy = button('', 'copy', t('copy'));
  copy.onclick = async () => {
    try {
      await navigator.clipboard.writeText(label);
      copy.replaceChildren(icon('check')); copy.classList.add('on', 'pop-in');
      toast(`${t('copied')}: ${label}`);
    } catch { toast(t('copyFail')); }
    setTimeout(() => { copy.replaceChildren(icon('copy')); copy.classList.remove('on', 'pop-in'); }, 1100);
  };
  const name = el('span', { className: 'name', title: label }, el('bdi', { textContent: label }));
  const info = button('quiet', 'info', t('info'));
  info.onclick = (e) => { e.stopPropagation(); showDetails(info, item.face); };
  const pick = button(`quiet${selected.has(key) ? ' on' : ''}`, 'compare', t('pick'));
  pick.setAttribute('aria-pressed', selected.has(key));
  pick.onclick = () => {
    selected.has(key) ? selected.delete(key) : selected.add(key);
    const on = selected.has(key);
    pick.classList.toggle('on', on); node.classList.toggle('selected', on); pick.setAttribute('aria-pressed', on);
    updateCompare();
    if (comparing) refresh(true);
  };
  let weights;
  if (item.list.length > 1) {
    weights = el('select', { title: t('weights'), dir: 'ltr' });
    const repeated = new Set(item.list.map((x) => x.style).filter((s, i, a) => a.indexOf(s) !== i));
    for (const x of item.list) weights.append(new Option(repeated.has(x.style) ? `${x.style} ${x.weight}` : x.style, x.id, false, x === f));
    weights.onchange = () => { chosen.set(f.group, +weights.value); item.face = item.list.find((x) => x.id === +weights.value); node.replaceWith(replace(node, item)); };
  } else weights = el('span', { className: 'style', textContent: f.style, dir: 'ltr' });
  const heart = button(`heart${favorites.has(key) ? ' on' : ''}`, 'heart', t('fav'));
  heart.setAttribute('aria-pressed', favorites.has(key));
  heart.onclick = () => {
    favorites.has(key) ? favorites.delete(key) : favorites.add(key);
    store.set('harf.favorites', [...favorites]);
    const on = favorites.has(key);
    heart.classList.toggle('on', on); heart.classList.toggle('pop-in', on); heart.setAttribute('aria-pressed', on);
    updateCompare();
    if (favOnly) refresh(true);
  };
  const meta = el('div', { className: 'meta' }, copy, name, info, pick, weights, heart);
  if (item.list.some(x=>recent(x))) {
    const names = item.list.filter(x=>recent(x)).map(x=>x.style).join(', ');
    name.after(el('span',{className:'newMark',textContent:'NEW',dir:'ltr',title:t('recentHint')+' · '+names}));
  }
  node.append(meta, el('div', { className: 'preview' }, el('div', { className: 'sample' })), el('div', { className: 'note' }));
  paint(node, item);
  return node;
}

function replace(old, item) {
  const fresh = card(item);
  fresh.style.cssText = old.style.cssText;
  for (const [i, n] of mounted) if (n === old) mounted.set(i, fresh);
  return fresh;
}

// لا يظهر النص إلا بعد تحميل الخط الحقيقي
function choosePreview(f, text, missing) {
  if (!missing.size) return {value:text};
  const supports = s => !f.info.symbol && s && !missingChars(f,s).size;
  if (supports(f.family)) return {value:f.family,note:'معاينة باسم الخط'};
  for (const s of ['حروف عربية','حرف','Aa Bb Cc','Aa']) {
    if (supports(s)) return {value:s,note:'عيّنة بديلة'};
  }
  return {value:'',note:'معاينة غير متاحة'};
}
function paint(node, item) {
  const ticket = node.paintTicket = Symbol();
  const f = item.face;
  const sample = node.querySelector('.sample'), note = node.querySelector('.note');
  const text = settings.text.normalize() || DEFAULTS.text;
  const missing = missingChars(f, text);
  const choice = choosePreview(f, text, missing);
  note.textContent = choice.note && f.info && f.status !== 'failed' ? t(NOTES[choice.note]) : f.source === 'imported' ? t('fImported') : f.info?.note ? t('fVar') : '';
  note.title = note.textContent;

  const showError = () => {
    if (node.paintTicket !== ticket) return;
    sample.className = 'sample err'; sample.style.cssText = '';
    sample.textContent = `${t('failed')}: ${f.error}`;
  };
  if (f.status === 'failed') return showError();
  if (!f.info) { sample.className = 'sample err'; sample.textContent = t('pending'); return; }

  if (!choice.value) {
    sample.className = 'sample unsupported';
    sample.style.cssText = '';
    sample.dir = settings.ui === 'ar' ? 'rtl' : 'ltr';
    sample.parentNode.style.overflow = 'hidden';
    sample.textContent = t('noText');
    return;
  }
  load(f).then((alias) => {
    if (!node.isConnected || node.paintTicket !== ticket) return;
    sample.className = 'sample';
    const dir = /^[^\p{L}]*[\p{Script=Arabic}\p{Script=Hebrew}]/u.test(choice.value) ? 'rtl' : 'ltr';
    sample.dir = dir; sample.parentNode.dir = dir;
    sample.style.cssText = 'font-family:"' + alias + '";font-size:' + settings.size + 'px';
    if (f.info.variation) sample.style.fontVariationSettings = f.info.variation;
    sample.textContent = Array.from(choice.value, ch => mapChar(f,ch)).join('');
    fit(node, sample, alias, sample.textContent);
  }).catch(showError);
}
const NOTES = { 'معاينة باسم الخط': 'nName', 'عيّنة بديلة': 'nAlt', 'معاينة غير متاحة': 'nNone' };

const ruler = document.createElement('canvas').getContext('2d');

// أكبر حجم يتسع في سطرين. ارتفاع السطر من حدود الرسم الفعلية لا من مقاييس الملف
function fit(node, sample, alias, text) {
  const box = sample.parentNode;
  if (!node.isConnected) return;
  node.querySelector('.fitted')?.remove();
  // القياس دون أشرطة تمرير، وإلا تغيّر العرض المتاح أثناء البحث عن الحجم
  box.style.overflow = 'hidden';
  const width = box.clientWidth - 28, height = box.clientHeight;
  sample.style.whiteSpace = settings.fit ? 'pre-wrap' : 'pre';
  sample.style.width = settings.fit ? '100%' : 'max-content';
  let line = 0;
  const apply = (px) => {
    ruler.font = `${px}px "${alias}"`;
    const m = ruler.measureText(text);
    const ink = m.actualBoundingBoxAscent + m.actualBoundingBoxDescent;
    line = Math.ceil(Math.max(ink * 1.12, px * 1.2));
    // توسيط الرسم نفسه داخل السطر
    const shift = (m.fontBoundingBoxDescent - m.fontBoundingBoxAscent + m.actualBoundingBoxAscent - m.actualBoundingBoxDescent) / 2;
    Object.assign(sample.style, { fontSize: `${px}px`, lineHeight: `${line}px`, padding: `0 ${Math.ceil(px * 0.12)}px`, top: `${Math.round(shift)}px` });
  };
  const tooWide = () => sample.scrollWidth > sample.clientWidth + 1;
  const fits = () => sample.offsetHeight <= Math.min(height, line * 2 + 1) && !tooWide();

  let px = settings.size;
  apply(px);
  if (!settings.fit) {
    if (sample.offsetHeight > height || sample.offsetWidth > width) box.style.overflow = 'auto';
    return;
  }
  if (fits()) return;
  const floor = Math.min(24, settings.size);
  apply(floor);
  px = floor;
  if (fits()) {
    let hi = settings.size - 1;
    while (px < hi) {
      const mid = Math.ceil((px + hi) / 2);
      apply(mid);
      if (fits()) px = mid; else hi = mid - 1;
    }
    apply(px);
  } else if (sample.offsetHeight > height || tooWide()) box.style.overflow = 'auto';
  if (px < settings.size) node.querySelector('.note').prepend(el('b', { className: 'fitted', textContent: `${t('fitted')} ${px}px` }));
}

/* ---------- التقرير ---------- */
const installed = () => faces.filter((f) => f.source === 'system');

function summary() {
  const list = installed();
  const count = (fn) => list.filter(fn).length;
  return {
    [t('reused')]: count(f=>f.reused),
    'خطوط (أوجه) أرجعها المتصفح': list.length,
    'عائلات': new Set(list.map((f) => f.family)).size,
    'قيم أوزان مختلفة': new Set(list.map((f) => f.weight)).size,
    'أوجه تدعم العربية (الحروف الأساسية كاملة)': count((f) => f.arabic),
    'عائلات تدعم العربية': new Set(list.filter((f) => f.arabic).map((f) => f.family)).size,
    'أوجه نجح تحميلها في الاختبار': count((f) => f.status === 'ok'),
    'أوجه فشلت': count((f) => f.status === 'failed'),
    'أوجه متغيرة': count((f) => f.info?.variable),
    'أوجه متغيرة بوزن مستنتج': count((f) => f.info?.match === 'استنتاج'),
    'أوجه متغيرة لم تُطابَق': count((f) => f.info?.note),
    'أوجه بلا اسم عائلة (استُخدم بديل)': count((f) => f.fallbackName),
    'أوجه مستوردة من مجلد (خارج الأرقام أعلاه)': faces.length - list.length,
    'زمن الفحص الكامل': stats ? `${(stats.totalMs / 1000).toFixed(2)} ثانية` : '—',
  };
}

$('report').onclick = () => {
  const rows = (list) => el('table', {}, ...list.map((cells) => el('tr', {}, ...cells.map((c) => el('td', { textContent: c, dir: 'auto' })))));
  const section = (title, list) => (list.length ? [el('h3', { textContent: `${title} (${list.length})` }), rows(list)] : []);
  $('reportBody').replaceChildren(rows(Object.entries(summary())),
    ...section('متغيرة لم تُطابَق', faces.filter((f) => f.info?.note).map((f) => [f.fullName, f.postscriptName, `النسخ في الملف: ${f.info.instances.join('، ') || 'لا توجد'}`])),
    ...section('متغيرة بوزن مستنتج', faces.filter((f) => f.info?.match === 'استنتاج').map((f) => [f.fullName, f.info.variation])),
    ...section('فشل تحميلها', faces.filter((f) => f.status === 'failed').map((f) => [f.fullName, f.error])),
    ...section('ملفات مستوردة تم تخطيها', skipped),
    el('p', { textContent: 'هذه أرقام ما أتاحه المتصفح، وليست دليلًا على شمول كل خطوط النظام. يمكنك استيراد ملفات الخطوط التي لم تظهر.' }));
  $('dlg').showModal();
};
$('close').onclick = () => $('dlg').close();
$('export').onclick = () => {
  const data = {
    app: 'harf', date: new Date().toISOString(), userAgent: navigator.userAgent, summary: summary(),
    faces: installed().map((f) => ({ debug: f.info?.debug, fp: f.info?.fp || null, variable: !!f.info?.variable, match: f.info?.match || null, variation: f.info?.variation || null, unmatched: !!f.info?.note, family: f.family, fullName: f.fullName, postscriptName: f.postscriptName, style: f.style, weight: f.weight, arabic: !!f.arabic, status: f.status, error: f.error })),
  };
  const a = el('a', { href: URL.createObjectURL(new Blob([JSON.stringify(data, null, 1)], { type: 'application/json' })), download: 'harf-report.json' });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};

/* ---------- النوافذ الصغيرة والتنبيه ---------- */
let toastTimer;
function toast(text, duration=1600) {
  $('toast').textContent = text;
  $('toast').classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('toast').classList.remove('show'), duration);
}
function closeDetails() { $('details').hidden = true; }
function closePops() { $('options').hidden = true; $('optBtn').setAttribute('aria-expanded', 'false'); closeDetails(); }
function showDetails(anchor, f) {
  const box = $('details');
  const missing = [...missingChars(f, settings.text.normalize() || DEFAULTS.text)].slice(0, 24).join(' ');
  const rows = [['family', f.family], ['fullName', f.fullName], ['PostScript', f.postscriptName], ['weight', `${f.weight} ${f.style}`], ['supports', traits(f).join(' · ')], ['missing', missing]];
  box.replaceChildren(el('dl', {}, ...rows.filter(([, v]) => v).flatMap(([k, v]) => [el('dt', { textContent: t(k) }), el('dd', {}, el('bdi', { textContent: v }))])));
  box.hidden = false;
  const r = anchor.getBoundingClientRect();
  box.style.left = `${Math.max(8, Math.min(innerWidth - box.offsetWidth - 8, r.left - box.offsetWidth / 2))}px`;
  box.style.top = `${r.bottom + box.offsetHeight + 12 < innerHeight ? r.bottom + 6 : Math.max(8, r.top - box.offsetHeight - 6)}px`;
}

/* ---------- أدوات التحكم ---------- */
function applyColors() {
  const c = $('canvas').style;
  settings.fg ? c.setProperty('--pfg', settings.fg) : c.removeProperty('--pfg');
  settings.bg ? c.setProperty('--pbg', settings.bg) : c.removeProperty('--pbg');
}
function sliderFill() {
  $('size').style.setProperty('--p', `${((settings.size - 12) / 188) * 100}%`);
  $('size').style.setProperty('--dir', settings.ui === 'ar' ? 'left' : 'right');
}
function moveInk() {
  const on = document.querySelector('.tabs .on');
  $('ink').style.width = `${on.offsetWidth}px`;
  $('ink').style.transform = `translateX(${on.offsetLeft}px)`;
}
function translate() {
  const root = document.documentElement;
  root.lang = settings.ui;
  root.dir = settings.ui === 'ar' ? 'rtl' : 'ltr';
  document.title = settings.ui === 'ar' ? 'حرفنة | معاينة الخطوط العربية ومقارنتها على جهازك' : 'HARFANA — preview the fonts on your device';
  $$('[data-i18n]').forEach((n) => { n.textContent = t(n.dataset.i18n); });
  $$('[data-i18n-ph]').forEach((n) => { n.placeholder = t(n.dataset.i18nPh); });
  $$('[data-i18n-label]').forEach((n) => { n.setAttribute('aria-label', t(n.dataset.i18nLabel)); n.title = t(n.dataset.i18nLabel); });
  const imp = t(canFolder ? 'importFolder' : 'importFiles');
  $('import').querySelector('span').textContent = imp;
  $('import').title = imp;
  $('uiLang').textContent = settings.ui === 'ar' ? 'EN' : 'ع';
  $('uiLang').setAttribute('aria-label', settings.ui === 'ar' ? 'English' : 'العربية');
}
function syncControls() {
  document.documentElement.dataset.theme = settings.theme;
  $('theme').replaceChildren(icon(settings.theme === 'dark' ? 'sun' : 'moon'));
  for (const k of ['text', 'size', 'cols', 'sort']) $(k).value = settings[k];
  $('filter').value = source === 'imported' ? 'imported' : settings.lang;
  $('source').value = source;
  $('sizeNum').value = settings.size;
  $('fullOnly').checked = fullFilter();
  $('split').checked = settings.split;
  $('fit').checked = settings.fit;
  $$('[data-view]').forEach((b) => { b.classList.toggle('on', b.dataset.view === settings.view); b.setAttribute('aria-pressed', b.dataset.view === settings.view); });
  $('fg').value = settings.fg || (settings.theme === 'dark' ? '#f6ead8' : '#211b16');
  $('bg').value = settings.bg || (settings.theme === 'dark' ? '#151413' : '#fffdfa');
  applyColors();
  sliderFill();
}
const save = () => store.set('harf.settings', settings);
function updateCompare() {
  $('cmpCount').textContent = selected.size || '';
  $('favCount').textContent = favorites.size || '';
  $('clearSel').hidden = !selected.size;
  moveInk();
}
function setTab(tab) {
  recentOnly = tab === 'recent';
  $('fullOnly').checked = fullFilter();
  favOnly = tab === 'fav';
  comparing = tab === 'compare';
  $$('[data-tab]').forEach((b) => { b.classList.toggle('on', b.dataset.tab === tab); b.setAttribute('aria-current', b.dataset.tab === tab); });
  moveInk();
}
const debounce = (fn, ms) => { let id; return () => { clearTimeout(id); id = setTimeout(fn, ms); }; };
const refilter = debounce(() => refresh(true), 200);
let frame = 0;

$$('[data-tab]').forEach((b) => { b.onclick = () => { setTab(b.dataset.tab); refresh(); if (comparing && !selected.size) message('noCmp'); }; });
$('text').oninput = () => {
  settings.text = $('text').value; save();
  cancelAnimationFrame(frame);
  // تحديث فوري للبطاقات الظاهرة، ثم إعادة الفلترة إن لزم
  frame = requestAnimationFrame(() => mounted.forEach((node, i) => paint(node, items[i])));
  if (fullFilter()) refilter();
};
const setSize = (v) => {
  settings.size = Math.min(200, Math.max(12, Math.round(+v) || DEFAULTS.size));
  $('size').value = $('sizeNum').value = settings.size;
  sliderFill(); save(); layout();
};
let sizing = 0;
$('size').oninput = () => { cancelAnimationFrame(sizing); sizing = requestAnimationFrame(() => setSize($('size').value)); };
$('sizeNum').onchange = () => setSize($('sizeNum').value);
for (const k of ['fg', 'bg']) $(k).oninput = () => { settings[k] = $(k).value; save(); applyColors(); };
for (const k of ['cols', 'sort']) $(k).onchange = () => { settings[k] = $(k).value; save(); refresh(); };
$$('[data-view]').forEach((b) => { b.onclick = () => { settings.view = b.dataset.view; save(); syncControls(); refresh(true); }; });
$('filter').onchange = () => {
  const v = $('filter').value;
  source = v === 'imported' ? 'imported' : 'all';
  settings.lang = v === 'imported' ? 'all' : v;
  $('source').value = source; save(); refresh();
};
$('source').onchange = () => { source = $('source').value; $('filter').value = source === 'imported' ? 'imported' : settings.lang; refresh(); };
$('fullOnly').onchange = () => { if (recentOnly) recentFull = $('fullOnly').checked;
  else { settings.fullOnly = $('fullOnly').checked; save(); }
  refresh(); };
$('split').onchange = () => { settings.split = $('split').checked; save(); selected.clear(); setTab(recentOnly ? 'recent' : favOnly ? 'fav' : 'all'); updateCompare(); refresh(); };
$('fit').onchange = () => { settings.fit = $('fit').checked; save(); layout(); };
$('search').oninput = debounce(() => { query = $('search').value.trim().toLowerCase(); refresh(); }, 80);
$('clearSel').onclick = () => { selected.clear(); updateCompare(); refresh(true); };
$('reset').onclick = () => {
  recentFull = false;
  for (const k of ['lang', 'fullOnly', 'view', 'cols', 'sort', 'split', 'fit']) settings[k] = DEFAULTS[k];
  source = 'all'; query = ''; $('search').value = ''; selected.clear(); chosen.clear();
  save(); syncControls(); setTab('all'); updateCompare(); closePops(); refresh();
};
$('resetText').onclick = () => {
  for (const k of ['text', 'size', 'fg', 'bg']) settings[k] = DEFAULTS[k];
  save(); syncControls(); layout();
  if (fullFilter()) refresh(true);
};
$('theme').onclick = () => {
  const apply = () => { settings.theme = settings.theme === 'dark' ? 'light' : 'dark'; save(); syncControls(); };
  document.startViewTransition && !still.matches ? document.startViewTransition(apply) : apply();
};
$('uiLang').onclick = () => {
  settings.ui = settings.ui === 'ar' ? 'en' : 'ar'; save();
  translate(); syncControls(); updateCompare(); showStats();
  if (state) message(state);
  layout();
};
$('optBtn').onclick = (e) => {
  e.stopPropagation();
  const open = $('options').hidden;
  closePops();
  $('options').hidden = !open;
  $('optBtn').setAttribute('aria-expanded', String(open));
};
addEventListener('click', (e) => { if (!e.target.closest('.pop')) closePops(); });
addEventListener('keydown', (e) => { if (e.key === 'Escape') closePops(); });
$('scan').onclick = startScan;
function setBusy(on) {
  busy = on;
  if (!on && retryOnReturn) { retryOnReturn = false; queueMicrotask(recheck); }
  $('scan').disabled = on; $('import').disabled = on;
}
function pickFiles() { if (!busy) $(canFolder ? 'folder' : 'files').click(); }
$('import').onclick = pickFiles;
async function onFiles(input) {
  const files = [...input.files];
  input.value = '';
  if (!files.length) return;
  setBusy(true);
  const bar = $('progress');
  bar.hidden = false; bar.max = files.length; bar.value = 0;
  const result = await importFiles(files, (n) => { bar.value = n; });
  skipped = result.skipped;
  // استيراد الملف نفسه مرتين لا يكرره
  const have = new Set(faces.filter((f) => f.source === 'imported').map((f) => f.postscriptName));
  const added = result.faces.filter((f) => !have.has(f.postscriptName));
  const stamp=Date.now();
  for (const f of added) f.addedAt = stamp;
  faces.push(...added);
  group(); refresh();
  await analyse(added, new AbortController().signal, 'analysingImp');
  setBusy(false);
  updateImported();
  group(); refresh(true);
  if (!added.length) toast(t('noImport')); else announceNew(added.length);
}
$('folder').onchange = () => onFiles($('folder'));
$('files').onchange = () => onFiles($('files'));
function updateImported() {
  const any = faces.some((f) => f.source === 'imported');
  $('sourceRow').hidden = $('unimport').hidden = !any;
  $('report').disabled = !faces.length;
}
$('unimport').onclick = () => {
  clearCache();
  faces = faces.filter((f) => f.source !== 'imported');
  source = 'all'; skipped = []; chosen.clear();
  syncControls(); updateImported(); group(); refresh(); closePops();
  if (!faces.length) message(canScan ? 'welcome' : 'unsupported');
};

/* ---------- التمرير والحركة ---------- */
let scrolling = 0, faded = -1;
const hero = document.querySelector('.hero');
function onScroll() {
  scrolling = 0;
  const fade = Math.min(1, scrollY / (hero.offsetHeight * 0.8));
  if (fade !== faded) hero.style.setProperty('--fade', (faded = fade).toFixed(3));
  if (items.length) draw();
}
addEventListener('scroll', () => { scrolling ||= requestAnimationFrame(onScroll); }, { passive: true });
new IntersectionObserver(([e]) => hero.classList.toggle('paused', !e.isIntersecting)).observe(hero);
new IntersectionObserver(([e]) => $('dock').classList.toggle('stuck', !e.isIntersecting && e.boundingClientRect.top < 0)).observe($('sentinel'));
new ResizeObserver(debounce(() => { if ($('canvas').clientWidth !== canvasWidth) layout(); else draw(); moveInk(); }, 100)).observe($('canvas'));
addEventListener('resize', debounce(() => { draw(); moveInk(); }, 120));
if (matchMedia('(hover: hover)').matches) {
  let move = 0;
  hero.addEventListener('pointermove', (e) => {
    if (still.matches) return;
    move ||= requestAnimationFrame(() => {
      move = 0;
      const x = e.clientX / innerWidth - 0.5, y = e.clientY / innerHeight - 0.5;
      hero.style.setProperty('--px', `${(x * -14).toFixed(1)}px`);
      hero.style.setProperty('--py', `${(y * -10).toFixed(1)}px`);
    });
  });
}

/* ---------- البدء ---------- */
let introTimer;
const splash = $('intro');
function finishIntro(skip = false) {
  clearTimeout(introTimer);
  splash.hidden = true;
  if (skip) {
    for (const el of $$('.title,.hero p,.dock>.wrap')) {
      for (const anim of el.getAnimations()) {
        if (['write','rise','risep'].includes(anim.animationName)) anim.finish();
      }
    }
  }
}
function intro() {
  finishIntro();
  if (still.matches) return;
  rootMotion.classList.add('rewind');
  rootMotion.style.setProperty('--d', '1.3s');
  void splash.offsetWidth;
  rootMotion.classList.remove('rewind');
  splash.hidden = false;
  introTimer = setTimeout(finishIntro, 1650);
}
splash.onclick = () => finishIntro(true);
addEventListener('keydown', e => {
  if (!splash.hidden && ['Escape','Enter',' ','Tab'].includes(e.key)) {
    if (e.key !== 'Tab') e.preventDefault();
    finishIntro(true);
  }
});
function applyMotion() {
  rootMotion.dataset.motion = still.matches ? 'off' : 'on';
  $('motionMode').value = motionMode;
  $('replayIntro').disabled = still.matches;
  if (still.matches) {
    finishIntro();
    hero.style.removeProperty('--px');
    hero.style.removeProperty('--py');
    $$('.card.reveal').forEach(card => card.classList.remove('reveal'));
  }
}
$('motionMode').onchange = e => {
  motionMode = e.target.value;
  if (location.hash === '#play-motion') history.replaceState(null,'',location.pathname+location.search);
  store.set('harf.motion', motionMode);
  applyMotion();
  if (!still.matches) $('replayIntro').click();
};
$('replayIntro').onclick = () => {
  closePops();
  $('optBtn').focus({preventScroll:true});
  scrollTo({top:0,behavior:'instant'});
  intro();
};
motionQuery.addEventListener('change', applyMotion);
applyMotion();
translate();
syncControls();
updateCompare();
intro();
rootMotion.classList.remove('boot');
$('year').textContent = new Date().getFullYear();
document.fonts.ready.then(moveInk);
message(canScan ? 'welcome' : 'unsupported');
// إن كان الإذن ممنوحًا سابقًا نفحص مباشرة
navigator.permissions?.query({ name: 'local-fonts' }).then((p) => { if (p.state === 'granted') startScan(); }).catch(() => {});

const recheck = debounce(async () => {
  if (!canScan || document.hidden) return;
  if (busy) { retryOnReturn = true; return; }
  if (!installed().length) return;
  try {
    const permission = await navigator.permissions.query({name:'local-fonts'});
    if (permission.state === 'granted' && !document.hidden && !busy) await startScan('return');
  } catch { /* A manual scan remains available. */ }
},650);
addEventListener('focus',recheck);
document.addEventListener('visibilitychange',()=>{ if (!document.hidden) recheck(); });

