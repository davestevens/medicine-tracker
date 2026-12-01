import { firebaseConfig } from './config.js';

const SDK = 'https://www.gstatic.com/firebasejs/11.0.2/';
const H = 3600e3, DAY = 24 * H, KEEP = 90 * DAY;
const DEFAULT_MEDS = [
  { id: 'calpol', name: 'Calpol', dose: '', max: 4, gap: 4, c: '#c0336f' },
  { id: 'ibu', name: 'Ibuprofen', dose: '', max: 3, gap: 6, c: '#d4691c' }
];

const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pad = n => String(n).padStart(2, '0');
const hm = t => { const d = new Date(t); return pad(d.getHours()) + ':' + pad(d.getMinutes()); };
const dayLabel = t => { const d = new Date(t), n = new Date(); const a = new Date(d).setHours(0, 0, 0, 0), b = new Date(n).setHours(0, 0, 0, 0); const k = Math.round((a - b) / DAY); return k === 0 ? 'Today' : k === 1 ? 'Tomorrow' : k === -1 ? 'Yesterday' : d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' }); };
const dur = ms => { const m = Math.max(0, Math.round(ms / 60e3)); const h = Math.floor(m / 60); return h ? h + 'h ' + pad(m % 60) + 'm' : m + 'm'; };
const ago = ms => ms < 60e3 ? 'just now' : dur(ms) + ' ago';
const localISO = t => { const d = new Date(t); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} }
};

// 24 random chars from a 62-char alphabet ≈ 142 bits: unguessable.
function newTrackerId() {
  const abc = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const out = [];
  while (out.length < 24) {
    for (const b of crypto.getRandomValues(new Uint8Array(32))) {
      if (b < 248 && out.length < 24) out.push(abc[b % 62]);
    }
  }
  return out.join('');
}

function show(view) { for (const v of ['home', 'setup', 'status', 'tracker']) $(v).hidden = v !== view; }
function statusMsg(msg, home) { $('statusMsg').textContent = msg; $('statusHome').hidden = !home; show('status'); }

let undoFn = null, toastTimer = null;
function toast(msg, undo) {
  $('toastMsg').textContent = msg; undoFn = undo; $('undo').hidden = !undo;
  $('toast').classList.add('show'); clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('toast').classList.remove('show'), 6000);
}
$('undo').addEventListener('click', () => { if (undoFn) undoFn(); undoFn = null; $('toast').classList.remove('show'); });

const trackerIdFromUrl = () => { const m = location.hash.match(/^#([A-Za-z0-9]{20,40})$/); return m ? m[1] : null; };
const shareUrl = id => location.origin + location.pathname + '#' + id;

function remember(id, name) {
  const list = store.get('medtrack.recent', []).filter(r => r.id !== id);
  list.unshift({ id, name: name || 'Medicine tracker', seen: Date.now() });
  store.set('medtrack.recent', list.slice(0, 20));
}

// ---------- boot ----------
if (!firebaseConfig.projectId) {
  show('setup');
} else {
  const [{ initializeApp }, fs] = await Promise.all([
    import(SDK + 'firebase-app.js'),
    import(SDK + 'firebase-firestore.js')
  ]);
  const app = initializeApp(firebaseConfig);
  let db;
  try {
    db = fs.initializeFirestore(app, { localCache: fs.persistentLocalCache({ tabManager: fs.persistentMultipleTabManager() }) });
  } catch {
    db = fs.getFirestore(app);
  }
  // Local development: open http://localhost:PORT/?emulator to use the Firestore emulator.
  if (location.hostname === 'localhost' && new URLSearchParams(location.search).has('emulator')) {
    fs.connectFirestoreEmulator(db, 'localhost', 8080);
  }

  let unsubs = [];
  const route = () => {
    unsubs.forEach(u => u()); unsubs = [];
    const id = trackerIdFromUrl();
    if (id) openTracker(id); else openHome();
  };
  window.addEventListener('hashchange', route);
  route();

  // ---------- home ----------
  function openHome() {
    document.title = 'Medicine Tracker';
    const list = store.get('medtrack.recent', []);
    $('recentWrap').hidden = !list.length;
    $('recent').innerHTML = list.map(r => `<li><a href="#${esc(r.id)}"><span>${esc(r.name)}</span><span>${dayLabel(r.seen)}</span></a></li>`).join('');
    show('home');
  }

  $('create').addEventListener('click', async () => {
    const id = newTrackerId();
    const ref = fs.doc(db, 'trackers', id);
    // Don't await the server: the local cache shows it straight away and syncs when online.
    fs.setDoc(ref, { name: 'Medicine tracker', meds: DEFAULT_MEDS, created: fs.serverTimestamp(), updated: fs.serverTimestamp() })
      .catch(e => toast('Could not create tracker: ' + (e.code || e.message)));
    remember(id, 'Medicine tracker');
    sessionStorage.setItem('medtrack.justCreated', id);
    location.hash = id;
  });

  // ---------- tracker ----------
  let state = null; // { id, name, meds, doses }
  let ref = null, dosesCol = null;

  function openTracker(id) {
    ref = fs.doc(db, 'trackers', id);
    dosesCol = fs.collection(ref, 'doses');
    state = { id, name: '', meds: [], doses: [], loaded: false };
    statusMsg('Loading…');

    unsubs.push(fs.onSnapshot(ref, { includeMetadataChanges: true }, snap => {
      if (!snap.exists()) {
        if (snap.metadata.fromCache) return; // wait for the server to answer
        statusMsg('This tracker link doesn’t exist. Check the link you were sent, or start a new tracker.', true);
        return;
      }
      const d = snap.data();
      state.name = d.name || 'Medicine tracker';
      state.meds = Array.isArray(d.meds) ? d.meds : [];
      if (!state.loaded) {
        state.loaded = true;
        show('tracker');
        $('shareUrl').textContent = shareUrl(id);
        $('myName').value = store.get('medtrack.name', '');
        if (sessionStorage.getItem('medtrack.justCreated') === id) {
          sessionStorage.removeItem('medtrack.justCreated');
          $('sharing').open = true; $('settings').open = true;
        }
      }
      remember(id, state.name);
      document.title = state.name + ' · Medicine Tracker';
      $('title').textContent = state.name;
      if (document.activeElement !== $('trackerName')) $('trackerName').value = state.name;
      if (!$('meds').contains(document.activeElement)) meds();
      render();
    }, err => statusMsg('Could not open this tracker (' + (err.code || err.message) + ').', true)));

    unsubs.push(fs.onSnapshot(dosesCol, { includeMetadataChanges: true }, snap => {
      state.doses = snap.docs.map(d => ({ id: d.id, ...d.data() })).filter(d => typeof d.t === 'number');
      const pending = snap.metadata.hasPendingWrites, cached = snap.metadata.fromCache;
      $('sync').textContent = pending ? 'Saving…' : cached ? 'Offline, will sync' : 'Live';
      $('sync').classList.toggle('off', pending || cached);
      if (state.loaded) render();
      if (!cached) prune();
    }, err => toast('Live updates stopped (' + (err.code || err.message) + '). Reload the page.')));
  }

  let pruned = false;
  function prune() {
    if (pruned) return; pruned = true;
    const old = state.doses.filter(d => d.t < Date.now() - KEEP);
    if (!old.length) return;
    const b = fs.writeBatch(db);
    old.slice(0, 400).forEach(d => b.delete(fs.doc(dosesCol, d.id)));
    b.commit().catch(() => {});
  }

  const saveMeds = () => fs.updateDoc(ref, { meds: state.meds, updated: fs.serverTimestamp() }).catch(e => toast('Not saved: ' + (e.code || e.message)));
  const putDose = d => { const { id, ...rest } = d; return fs.setDoc(fs.doc(dosesCol, id), rest).catch(e => toast('Not saved: ' + (e.code || e.message))); };
  const delDose = id => fs.deleteDoc(fs.doc(dosesCol, id)).catch(e => toast('Not removed: ' + (e.code || e.message)));

  function addDose(mid, t) {
    const by = store.get('medtrack.name', '').trim();
    const d = { id: uid(), m: mid, t, ...(by ? { by } : {}) };
    putDose(d);
    const m = state.meds.find(x => x.id === mid);
    toast(`${m ? m.name : 'Dose'} logged at ${hm(t)}`, () => delDose(d.id));
  }

  // ---------- rendering ----------
  function calc(m, now) {
    const ds = state.doses.filter(d => d.m === m.id).map(d => d.t).sort((a, b) => a - b);
    const last = ds.length ? ds[ds.length - 1] : null;
    const win = ds.filter(t => t > now - DAY);
    let earliest = now, why = '';
    if (last !== null && last + m.gap * H > earliest) { earliest = last + m.gap * H; why = m.gap + ' h gap since last dose'; }
    if (win.length >= m.max) { const t = win[win.length - m.max] + DAY; if (t > earliest) { earliest = t; why = m.max + ' doses already in 24 h'; } }
    const spread = last === null ? earliest : Math.max(earliest, last + DAY / m.max);
    return { ds, last, win, earliest, spread, ready: earliest <= now, why };
  }

  function cards(now) {
    $('cards').innerHTML = state.meds.map(m => {
      const r = calc(m, now);
      const pips = Array.from({ length: m.max }, (_, i) => `<span class="pip${i < r.win.length ? ' on' : ''}"></span>`).join('');
      const big = r.ready ? 'Can give now' : hm(r.earliest);
      const sub = r.ready ? (r.last === null ? 'No doses logged yet' : 'Last dose ' + ago(now - r.last)) : `${dayLabel(r.earliest)} · in ${dur(r.earliest - now)} · ${esc(r.why)}`;
      const spreadTxt = r.spread > r.earliest + 60e3 ? `${dayLabel(r.spread)} ${hm(r.spread)}` : (r.ready ? 'Now' : 'Same as earliest');
      return `<article class="card" style="--c:${esc(m.c)}">
        <h3>${esc(m.name)} <small>${esc(m.dose)}</small></h3>
        <p class="rule">Up to ${m.max} in 24 h · at least ${m.gap} h apart</p>
        <div><div class="next${r.ready ? ' now' : ''}">${big}</div><div class="sub">${sub}</div></div>
        <dl class="facts"><dt>Evenly spaced</dt><dd>${spreadTxt}</dd>
        <dt>Last 24 h</dt><dd><span class="pips" aria-label="${r.win.length} of ${m.max}">${pips}</span></dd>
        <dt>Last given</dt><dd>${r.last === null ? '—' : dayLabel(r.last) + ' ' + hm(r.last)}</dd></dl>
        ${!r.ready ? `<div class="warn" hidden data-w="${esc(m.id)}">Too early: the rules say not before ${hm(r.earliest)}. Tap again to log anyway.</div>` : ''}
        <div class="row"><button class="give${r.ready ? '' : ' wait'}" data-give="${esc(m.id)}">${r.ready ? 'Given now' : 'Log a dose now'}</button>
        <button data-earlier="${esc(m.id)}">Earlier…</button></div>
        <div class="earlier" data-form="${esc(m.id)}"><input type="datetime-local" aria-label="Time given"><button data-save="${esc(m.id)}">Save</button></div>
      </article>`;
    }).join('') || '<p class="sub">No medicines set up yet. Open the settings below to add one.</p>';
  }

  function log() {
    const ms = Object.fromEntries(state.meds.map(m => [m.id, m]));
    const ds = [...state.doses].sort((a, b) => b.t - a.t).slice(0, 40);
    $('log').innerHTML = ds.map(d => {
      const m = ms[d.m] || { name: '(removed)', c: '#888' };
      return `<li><span class="dot" style="background:${esc(m.c)}"></span><span>${esc(m.name)}${d.by ? ` <span class="by">by ${esc(d.by)}</span>` : ''}</span><span class="t">${dayLabel(d.t)} ${hm(d.t)}</span><button data-del="${esc(d.id)}" aria-label="Remove this dose">Remove</button></li>`;
    }).join('') || '<li class="empty">Nothing logged yet.</li>';
  }

  function timeline(now) {
    const s = $('tl'), fig = $('fig'); const rows = state.meds.length || 1;
    fig.style.setProperty('--h', (40 + rows * 44) + 'px');
    const W = s.clientWidth, Hh = s.clientHeight; if (!W) return;
    const L = W < 520 ? 70 : 100, R = 16, x0 = now - 12 * H, x1 = now + 12 * H, X = t => L + (t - x0) / (x1 - x0) * (W - L - R);
    let g = '';
    const step = W < 520 ? 6 : 3;
    for (let k = -12; k <= 12; k += step) {
      const t = now + k * H, x = X(t);
      g += `<line x1="${x}" x2="${x}" y1="8" y2="${Hh - 24}" stroke="var(--line)"/><text x="${x}" y="${Hh - 8}" font-size="12" fill="var(--mute)" text-anchor="middle">${k === 0 ? 'now' : hm(t)}</text>`;
    }
    state.meds.forEach((m, i) => {
      const r = calc(m, now), y = 20 + i * 44 + 14, c = esc(m.c);
      const max = W < 520 ? 8 : 12;
      g += `<text x="8" y="${y + 5}" font-size="14" font-weight="700" fill="var(--ink)">${esc(m.name.length > max ? m.name.slice(0, max - 1) + '…' : m.name)}</text>`;
      g += `<line x1="${L}" x2="${W - R}" y1="${y}" y2="${y}" stroke="${c}" stroke-opacity=".25" stroke-width="10" stroke-linecap="round"/>`;
      if (!r.ready) g += `<rect x="${X(now)}" y="${y - 5}" width="${Math.max(0, Math.min(X(r.earliest), W - R) - X(now))}" height="10" fill="var(--mute)" opacity=".35"/>`;
      if (r.earliest < x1) g += `<line x1="${X(r.earliest)}" x2="${X(r.earliest)}" y1="${y - 12}" y2="${y + 12}" stroke="var(--ok)" stroke-width="3"/>`;
      if (r.spread > r.earliest + 60e3 && r.spread < x1) g += `<circle cx="${X(r.spread)}" cy="${y}" r="7" fill="var(--card)" stroke="${c}" stroke-width="2.5"/>`;
      r.ds.filter(t => t > x0 && t <= x1).forEach(t => g += `<circle cx="${X(t)}" cy="${y}" r="8" fill="${c}" stroke="var(--card)" stroke-width="2"/>`);
    });
    g += `<line x1="${X(now)}" x2="${X(now)}" y1="4" y2="${Hh - 24}" stroke="var(--ink)" stroke-width="2"/>`;
    s.innerHTML = g;
  }

  function meds() {
    $('meds').innerHTML = state.meds.map((m, i) => `<div class="med" data-i="${i}">
      <label>Colour<input type="color" data-k="c" value="${esc(m.c)}"></label>
      <label>Name<input data-k="name" value="${esc(m.name)}" maxlength="40"></label>
      <label>Max per 24 h<input type="number" min="1" max="24" data-k="max" value="${m.max}"></label>
      <label>Min hours apart<input type="number" min="0.5" max="48" step="0.5" data-k="gap" value="${m.gap}"></label>
      <label>Dose (optional)<input data-k="dose" value="${esc(m.dose)}" placeholder="e.g. 5 ml" maxlength="40"></label>
      <button data-rm="${i}" aria-label="Remove ${esc(m.name)}">Remove</button></div>`).join('');
  }

  function render() {
    if (!state || !state.loaded) return;
    const now = Date.now();
    $('clock').textContent = dayLabel(now) + ' ' + hm(now);
    // Don't wipe an "Earlier…" form someone is typing into.
    if (!$('cards').contains(document.activeElement) || document.activeElement.tagName === 'BUTTON') cards(now);
    log(); timeline(now);
  }

  // ---------- events ----------
  $('cards').addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.give) {
      const id = b.dataset.give, w = document.querySelector(`[data-w="${CSS.escape(id)}"]`);
      if (w && w.hidden) { w.hidden = false; b.textContent = 'Log anyway'; return; }
      addDose(id, Date.now());
    }
    if (b.dataset.earlier) {
      const f = document.querySelector(`[data-form="${CSS.escape(b.dataset.earlier)}"]`);
      f.classList.toggle('open'); const i = f.querySelector('input');
      i.value = localISO(Date.now()); i.max = localISO(Date.now()); i.focus();
    }
    if (b.dataset.save) {
      const i = b.previousElementSibling, t = new Date(i.value).getTime();
      if (!isNaN(t) && t <= Date.now() + 60e3) { addDose(b.dataset.save, t); b.blur(); }
    }
  });

  $('log').addEventListener('click', e => {
    const b = e.target.closest('[data-del]'); if (!b) return;
    const d = state.doses.find(x => x.id === b.dataset.del); if (!d) return;
    delDose(d.id);
    toast('Dose removed', () => putDose(d));
  });

  $('meds').addEventListener('change', e => {
    const inp = e.target, row = inp.closest('.med'); if (!row || !inp.dataset.k) return;
    const m = state.meds[+row.dataset.i], k = inp.dataset.k;
    if (k === 'max' || k === 'gap') { const v = parseFloat(inp.value); if (!(v > 0)) return (inp.value = m[k]); m[k] = k === 'max' ? Math.round(v) : v; }
    else m[k] = inp.value.trim() || (k === 'dose' ? '' : m[k]);
    saveMeds();
  });
  $('meds').addEventListener('click', e => {
    const b = e.target.closest('[data-rm]'); if (!b) return;
    const i = +b.dataset.rm, m = state.meds[i];
    state.meds.splice(i, 1); meds(); saveMeds();
    toast(`${m.name} removed`, () => { state.meds.splice(i, 0, m); meds(); saveMeds(); });
  });
  $('addMed').addEventListener('click', () => {
    if (state.meds.length >= 20) return toast('That’s the most medicines one tracker can hold.');
    const cs = ['#2f6fd0', '#2a8f6a', '#7a4fc4', '#b0452a'];
    state.meds.push({ id: uid(), name: 'New medicine', dose: '', max: 4, gap: 4, c: cs[state.meds.length % cs.length] });
    meds(); saveMeds();
  });

  $('trackerName').addEventListener('change', e => {
    const v = e.target.value.trim().slice(0, 80); if (!v) return;
    fs.updateDoc(ref, { name: v, updated: fs.serverTimestamp() }).catch(err => toast('Not saved: ' + (err.code || err.message)));
  });
  $('myName').addEventListener('change', e => store.set('medtrack.name', e.target.value.trim().slice(0, 40)));

  async function copyLink() {
    const url = shareUrl(state.id);
    try { await navigator.clipboard.writeText(url); toast('Link copied. Anyone with it can view and log doses.'); }
    catch { $('sharing').open = true; $('sharing').scrollIntoView({ behavior: 'smooth' }); }
  }
  $('copyLink').addEventListener('click', copyLink);
  $('share').addEventListener('click', async () => {
    const url = shareUrl(state.id);
    if (navigator.share) {
      try { await navigator.share({ title: state.name, text: 'Medicine tracker: log doses here', url }); return; }
      catch (e) { if (e.name === 'AbortError') return; }
    }
    copyLink();
  });

  $('export').addEventListener('click', () => {
    const data = { name: state.name, meds: state.meds, doses: state.doses.map(({ id, m, t, by }) => ({ id, m, t, ...(by ? { by } : {}) })) };
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
    a.download = 'medicine-tracker-' + new Date().toISOString().slice(0, 10) + '.json';
    a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  });
  $('import').addEventListener('click', async () => {
    let data;
    try { data = JSON.parse($('importText').value); } catch { return toast('That doesn’t look like exported data.'); }
    const inMeds = Array.isArray(data.meds) ? data.meds : [], inDoses = Array.isArray(data.doses) ? data.doses : [];
    const have = new Set(state.meds.map(m => m.id));
    for (const m of inMeds) {
      if (!m || !m.id || have.has(m.id) || state.meds.length >= 20) continue;
      state.meds.push({ id: String(m.id).slice(0, 40), name: String(m.name || 'Medicine').slice(0, 40), dose: String(m.dose || '').slice(0, 40), max: +m.max || 4, gap: +m.gap || 4, c: /^#[0-9a-f]{6}$/i.test(m.c) ? m.c : '#2f6fd0' });
    }
    const haveDose = new Set(state.doses.map(d => d.id));
    const cutoff = Date.now() - KEEP;
    const add = inDoses.filter(d => d && d.m && typeof d.t === 'number' && d.t > cutoff && !haveDose.has(String(d.id)));
    const b = fs.writeBatch(db);
    b.update(ref, { meds: state.meds, updated: fs.serverTimestamp() });
    add.slice(0, 450).forEach(d => b.set(fs.doc(dosesCol, String(d.id || uid()).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) || uid()), { m: String(d.m).slice(0, 40), t: d.t, ...(d.by ? { by: String(d.by).slice(0, 40) } : {}) }));
    b.commit().catch(e => toast('Import failed: ' + (e.code || e.message)));
    $('importText').value = '';
    meds();
    toast(`Imported ${add.length} dose${add.length === 1 ? '' : 's'}.`);
  });

  new ResizeObserver(() => state && state.loaded && timeline(Date.now())).observe($('fig'));
  setInterval(render, 30e3);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) render(); });
}
