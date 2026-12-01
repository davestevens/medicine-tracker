// Medicine tracker API: one Durable Object per tracker.
//
//   POST /api/trackers            create a tracker, returns { id, state }
//   GET  /api/trackers/:id        current state, or 404
//   GET  /api/trackers/:id/ws     WebSocket for live updates and edits
//
// The tracker ID is a long random string that only appears in the share link,
// so knowing it is the permission to view and edit. There is no way to list
// trackers.

import { DurableObject } from 'cloudflare:workers';

const ID_RE = /^[A-Za-z0-9]{20,40}$/;
const KEEP_MS = 90 * 24 * 3600e3;
const MAX_MEDS = 20;
const MAX_DOSES = 5000;
const MAX_MSG = 256 * 1024;

const DEFAULT_MEDS = [
  { id: 'calpol', name: 'Calpol', dose: '', max: 4, gap: 4, c: '#c0336f' },
  { id: 'ibu', name: 'Ibuprofen', dose: '', max: 3, gap: 6, c: '#d4691c' }
];

// ---------- validation ----------
const str = (v, n) => (typeof v === 'string' ? v : v == null ? '' : String(v)).trim().slice(0, n);
const key = v => str(v, 40).replace(/[^A-Za-z0-9_-]/g, '');
const num = (v, lo, hi, d) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };

function cleanMed(m) {
  if (!m || typeof m !== 'object') return null;
  const id = key(m.id);
  if (!id) return null;
  return {
    id,
    name: str(m.name, 40) || 'Medicine',
    dose: str(m.dose, 40),
    max: Math.round(num(m.max, 1, 24, 4)),
    gap: Math.round(num(m.gap, 0.5, 48, 4) * 2) / 2,
    c: /^#[0-9a-fA-F]{6}$/.test(m.c) ? m.c : '#2f6fd0'
  };
}
function cleanMeds(list) {
  if (!Array.isArray(list)) return null;
  const seen = new Set(), out = [];
  for (const m of list.map(cleanMed)) if (m && !seen.has(m.id) && out.length < MAX_MEDS) { seen.add(m.id); out.push(m); }
  return out;
}
function cleanDose(d) {
  if (!d || typeof d !== 'object') return null;
  const id = key(d.id), m = key(d.m), t = Number(d.t);
  if (!id || !m || !Number.isFinite(t)) return null;
  if (t < Date.now() - KEEP_MS || t > Date.now() + 5 * 60e3) return null;
  return { id, m, t: Math.round(t), by: str(d.by, 40) };
}

function randomId() {
  const abc = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  while (out.length < 24) for (const b of crypto.getRandomValues(new Uint8Array(32))) if (b < 248 && out.length < 24) out += abc[b % 62];
  return out;
}

// ---------- worker (routing + CORS) ----------
function allowedOrigin(req, env) {
  const origin = req.headers.get('Origin');
  if (!origin) return null;
  const list = (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
  return list.includes(origin) ? origin : null;
}
function withCors(res, origin) {
  if (!origin) return res;
  const r = new Response(res.body, res);
  r.headers.set('Access-Control-Allow-Origin', origin);
  r.headers.set('Vary', 'Origin');
  return r;
}
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const origin = allowedOrigin(req, env);

    if (req.method === 'OPTIONS') {
      if (!origin) return new Response(null, { status: 403 });
      return new Response(null, { status: 204, headers: {
        'Access-Control-Allow-Origin': origin,
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Max-Age': '86400',
        'Vary': 'Origin'
      } });
    }
    // Browsers always send Origin on cross-site fetches and WebSockets; refuse other sites.
    if (req.headers.get('Origin') && !origin) return json({ error: 'origin not allowed' }, 403);

    if (url.pathname === '/api/trackers' && req.method === 'POST') {
      let body = {};
      try { body = await req.json(); } catch {}
      const id = randomId();
      const stub = env.TRACKER.get(env.TRACKER.idFromName(id));
      const state = await stub.init(str(body.name, 80) || 'Medicine tracker', cleanMeds(body.meds) || DEFAULT_MEDS);
      return withCors(json({ id, state }, 201), origin);
    }

    const m = url.pathname.match(/^\/api\/trackers\/([^/]+)(\/ws)?$/);
    if (m) {
      if (!ID_RE.test(m[1])) return withCors(json({ error: 'not found' }, 404), origin);
      const stub = env.TRACKER.get(env.TRACKER.idFromName(m[1]));
      if (m[2]) {
        if (req.headers.get('Upgrade') !== 'websocket') return json({ error: 'expected websocket' }, 426);
        return stub.fetch(req);
      }
      if (req.method === 'GET') {
        const state = await stub.getState();
        return withCors(state ? json(state) : json({ error: 'not found' }, 404), origin);
      }
    }

    if (url.pathname === '/') return new Response('Medicine tracker API', { headers: { 'Content-Type': 'text/plain' } });
    return withCors(json({ error: 'not found' }, 404), origin);
  }
};

// ---------- Durable Object: one per tracker ----------
export class Tracker extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS doses (id TEXT PRIMARY KEY, m TEXT NOT NULL, t INTEGER NOT NULL, who TEXT NOT NULL DEFAULT '')`);
    // Lets clients keep the connection alive without waking a hibernating object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  meta(k) { const r = this.sql.exec(`SELECT v FROM meta WHERE k = ?`, k).toArray()[0]; return r ? JSON.parse(r.v) : undefined; }
  setMeta(k, v) { this.sql.exec(`INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`, k, JSON.stringify(v)); }

  async init(name, meds) {
    if (this.meta('created') === undefined) {
      this.setMeta('created', Date.now());
      this.setMeta('name', name);
      this.setMeta('meds', meds);
      this.setMeta('rev', 1);
    }
    return this.state();
  }

  async getState() { return this.meta('created') === undefined ? null : this.state(); }

  state() {
    this.sql.exec(`DELETE FROM doses WHERE t < ?`, Date.now() - KEEP_MS);
    const doses = this.sql.exec(`SELECT id, m, t, who FROM doses ORDER BY t`).toArray()
      .map(r => ({ id: r.id, m: r.m, t: r.t, ...(r.who ? { by: r.who } : {}) }));
    return { name: this.meta('name'), meds: this.meta('meds'), doses, rev: this.meta('rev') };
  }

  putDose(d) {
    this.sql.exec(`INSERT INTO doses (id, m, t, who) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET m = excluded.m, t = excluded.t, who = excluded.who`, d.id, d.m, d.t, d.by);
  }
  doseCount() { return this.sql.exec(`SELECT COUNT(*) AS n FROM doses`).one().n; }

  async fetch(req) {
    if (this.meta('created') === undefined) return new Response('not found', { status: 404 });
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    pair[1].send(JSON.stringify({ type: 'state', state: this.state() }));
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  // Applies one edit. Every op is idempotent so a client can safely resend
  // edits it made while offline.
  apply(msg) {
    switch (msg.op) {
      case 'addDose': {
        const d = cleanDose(msg.dose);
        if (!d) return 'That dose time isn’t valid.';
        if (this.doseCount() >= MAX_DOSES) return 'This tracker is full.';
        this.putDose(d); return null;
      }
      case 'delDose': this.sql.exec(`DELETE FROM doses WHERE id = ?`, key(msg.id)); return null;
      case 'setMeds': {
        const meds = cleanMeds(msg.meds);
        if (!meds) return 'Medicines weren’t valid.';
        this.setMeta('meds', meds); return null;
      }
      case 'setName': {
        const n = str(msg.name, 80);
        if (!n) return 'Name can’t be empty.';
        this.setMeta('name', n); return null;
      }
      case 'import': {
        const meds = this.meta('meds');
        const have = new Set(meds.map(m => m.id));
        for (const m of cleanMeds(msg.meds) || []) if (!have.has(m.id) && meds.length < MAX_MEDS) { meds.push(m); have.add(m.id); }
        this.setMeta('meds', meds);
        let room = MAX_DOSES - this.doseCount();
        for (const raw of Array.isArray(msg.doses) ? msg.doses : []) {
          const d = cleanDose(raw);
          if (d && room-- > 0) this.putDose(d);
        }
        return null;
      }
      default: return 'Unknown change.';
    }
  }

  async webSocketMessage(ws, raw) {
    if (typeof raw !== 'string' || raw.length > MAX_MSG) return;
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    const opId = key(msg.opId);
    const err = this.apply(msg);
    if (err) { ws.send(JSON.stringify({ type: 'error', opId, error: err })); return; }
    this.setMeta('rev', (this.meta('rev') || 0) + 1);
    ws.send(JSON.stringify({ type: 'ack', opId }));
    const out = JSON.stringify({ type: 'state', state: this.state() });
    for (const peer of this.ctx.getWebSockets()) { try { peer.send(out); } catch {} }
  }

  async webSocketClose(ws, code) { try { ws.close(code === 1005 ? 1000 : code, 'bye'); } catch {} }
  async webSocketError(ws) { try { ws.close(1011, 'error'); } catch {} }
}
