// 資料層：雲端模式與單機模式提供相同的方法；離線佇列也在這裡
import { AppError, buildRoster, index, normalizeUid, randomId, toCsv } from './core.js';
const API = String(window.APP_CONFIG?.API_BASE || '').replace(/\/+$/, '');
const PREFIX = 'nfc26:' + (API ? 'cloud:' : 'local:');
const load = (k, d) => { try { return JSON.parse(localStorage.getItem(PREFIX + k)) ?? d; } catch { return d; } };
const save = (k, v) => localStorage.setItem(PREFIX + k, JSON.stringify(v));
const EMPTY = { version: 0, teams: [], members: [], persons: [], bands: [], checkins: [] };
const now = () => new Date().toISOString();

export const store = {
  cloud: !!API, online: navigator.onLine, session: load('session', null),
  settings: { station: '', format: 'auto', sound: true, ...load('settings', {}) },
  snap: load('snap', EMPTY), lastSync: load('lastSync', null), onchange: () => {},
  saveSettings(patch) { Object.assign(this.settings, patch); save('settings', this.settings); },
  get queue() { return load('queue', []); }, set queue(v) { save('queue', v); },
  get failed() { return load('failed', []); }, set failed(v) { save('failed', v); },
  get role() { return this.session?.role; },
  // 畫面看到的狀態 = 伺服器快照 + 尚未上傳的報到
  get state() {
    if (!API) return this.snap;
    const have = new Set(this.snap.checkins.map((c) => c.person_id));
    const extra = this.queue.filter((q) => !have.has(q.personId)).map((q) => ({ person_id: q.personId, checked_at: q.body.clientTime,
      station: q.body.station, channel: q.channel, operator: this.session?.name, pending: true }));
    return extra.length ? { ...this.snap, checkins: [...extra, ...this.snap.checkins] } : this.snap;
  },
  setSnap(s) { this.snap = s; save('snap', s); },
};

async function api(method, path, body, { raw = false, timeout = 6000 } = {}) {
  let res;
  try {
    res = await fetch(API + path, { method, signal: AbortSignal.timeout(timeout), cache: 'no-store',
      headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(store.session ? { Authorization: 'Bearer ' + store.session.token } : {}) },
      body: body ? JSON.stringify(body) : undefined });
  } catch { setOnline(false); throw new AppError('NETWORK', '連不上伺服器'); }
  setOnline(true);
  if (res.ok) try { return raw ? await res.blob() : await res.json(); } catch { throw new AppError('NETWORK', '連線中斷'); }
  const e = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== '/api/login') { store.expired = true; store.onchange(); }
  throw new AppError(e.error || 'HTTP_' + res.status, e.message || '伺服器錯誤', res.status);
}
function setOnline(v) { if (store.online !== v) { store.online = v; store.onchange(); } }
// 這類錯誤代表「之後再試可能成功」，不可丟掉佇列
const retryable = (e) => e.code === 'NETWORK' || e.status === 401 || e.status === 429 || e.status >= 500;

/* ================= 雲端 ================= */
const cloud = {
  async login(code) {
    const s = await api('POST', '/api/login', { code, station: store.settings.station });
    store.session = s; store.expired = false; save('session', s);
    store.setSnap(EMPTY); // 換人登入時重抓，裁判不沿用他人快取
    await this.refresh(true);
  },
  async refresh(force) {
    if (!store.session || store.expired) return;
    const s = await api('GET', '/api/status' + (force ? '' : '?v=' + store.snap.version));
    store.lastSync = now(); save('lastSync', store.lastSync);
    if (!s.unchanged) { store.setSnap(s); store.onchange(); }
  },
  async flush() {
    if (this.flushing || !store.session || store.expired) return;
    this.flushing = true;
    let sent = 0;
    try {
      while (store.queue.length) {
        const item = store.queue[0];
        try { await api('POST', item.path, item.body); } catch (e) {
          if (retryable(e)) break;
          store.failed = [...store.failed, { ...item, error: e.message, at: now() }];
        }
        store.queue = store.queue.filter((q) => q.body.idempotencyKey !== item.body.idempotencyKey);
        sent++;
      }
      if (sent) { await this.refresh(true).catch(() => {}); store.onchange(); }
    } finally { this.flushing = false; }
  },
  async send(path, body, channel, personId) {
    const full = { ...body, station: store.settings.station, clientTime: now(), idempotencyKey: crypto.randomUUID?.() || randomId(24) };
    if (!store.expired && navigator.onLine) try {
      const r = await api('POST', path, full, { timeout: 4000 });
      const s = store.snap;
      if (!s.checkins.some((c) => c.person_id === r.personId)) store.setSnap({ ...s, checkins: [r.checkin, ...s.checkins] });
      this.refresh().catch(() => {});
      return r;
    } catch (e) { if (!retryable(e)) throw e; } else setOnline(false);
    // 離線：依本機名單判斷，先存佇列。沿用同一個 key，就算剛才其實有送達也不會重複
    if (!personId) throw new AppError('UNBOUND_OFFLINE', '離線名單中找不到，可能是連線前才綁定的。請改用人工報到');
    const had = index(store.state).checkin.get(personId);
    if (had) return { result: 'already', personId, checkin: had };
    store.queue = [...store.queue, { path, body: { ...full, offline: true }, channel, personId }];
    store.onchange();
    return { result: 'ok', pending: true, personId, checkin: index(store.state).checkin.get(personId) };
  },
  tap(uid, channel) { return this.send('/api/checkin', { uid, channel }, channel, index(store.snap).uid.get(uid)); },
  qr(qr) { return this.send('/api/checkin', { qr }, 'qr', index(store.snap).qr.get(qr)); },
  manual(memberId) { return this.send('/api/checkin/manual', { memberId }, 'manual', index(store.snap).byCode.get(memberId)); },
  async mutate(...a) { const r = await api(...a); await this.refresh(true).catch(() => {}); return r; },
  bind(uid, memberId, replace, reason) { return this.mutate('POST', '/api/bind', { uid, memberId, replace, reason }); },
  unbind(memberId, reason) { return this.mutate('POST', '/api/unbind', { memberId, reason }); },
  cancel(c, reason) {
    if (!c.id) throw new AppError('PENDING', '這筆還沒上傳，請連線同步後再取消');
    return this.mutate('DELETE', '/api/checkin/' + c.id, { reason });
  },
  importRoster(json) { return this.mutate('POST', '/api/import', json); },
  exportCsv: () => api('GET', '/api/export.csv', null, { raw: true }),
  audit: async () => (await api('GET', '/api/audit')).audit,
  operators: async () => (await api('GET', '/api/operators')).operators,
  addOperator: (name, role) => api('POST', '/api/operators', { name, role }),
  disableOperator: (id) => api('DELETE', '/api/operators/' + id, {}),
  logout() {
    if (store.queue.length) throw new AppError('PENDING', `還有 ${store.queue.length} 筆待同步，請連線上傳後再登出`);
    if (store.failed.length) throw new AppError('PENDING', '還有同步失敗的紀錄未處理，請先到設定頁處理');
    store.session = null; store.expired = false;
    for (const k of ['session', 'snap', 'lastSync', 'failed', 'queue']) localStorage.removeItem(PREFIX + k); // 不把姓名留在裝置上
    store.snap = EMPTY;
  },
};

/* ================= 單機 ================= */
const log = (action, target, reason = '') => save('audit', [{ action, target, reason, operator: store.session.name, created_at: now() }, ...load('audit', [])].slice(0, 2000));
const local = {
  async login(name) { store.session = { name: name.trim() || '現場人員', role: 'admin' }; save('session', store.session); },
  async refresh() { store.snap = load('snap', EMPTY); }, async flush() {},
  person(memberId) {
    const ix = index(store.snap), p = ix.person.get(ix.byCode.get(memberId));
    if (!p) throw new AppError('MEMBER_NOT_FOUND', '查無此選手');
    return p;
  },
  put(patch) { store.setSnap({ ...store.snap, ...patch, version: store.snap.version + 1 }); store.onchange(); },
  record(personId, channel, uid = null) {
    const s = store.snap, had = index(s).checkin.get(personId);
    if (had) return { result: 'already', personId, checkin: had };
    const t = now(), c = { id: Date.now(), person_id: personId, uid, checked_at: t, client_time: t, station: store.settings.station, channel, operator: store.session.name, synced: 0 };
    this.put({ checkins: [c, ...s.checkins] });
    log('checkin', index(s).person.get(personId).name, channel);
    return { result: 'ok', personId, checkin: c };
  },
  async tap(uid, channel) {
    const id = index(store.snap).uid.get(uid);
    if (id) return this.record(id, channel, uid);
    const old = load('ended', []).find((b) => b.uid === uid);
    if (old) throw new AppError('BAND_REPLACED', `這條手環已停用（原持有人 ${old.name}）`);
    throw new AppError('UNBOUND', '這條手環尚未綁定選手');
  },
  async qr(qr) { const id = index(store.snap).qr.get(qr); if (!id) throw new AppError('QR_UNKNOWN', '這個 QR Code 不在名單內'); return this.record(id, 'qr'); },
  async manual(memberId) { return this.record(this.person(memberId).id, 'manual'); },
  async bind(raw, memberId, replace, reason) {
    const uid = normalizeUid(raw), p = this.person(memberId), s = store.snap, ix = index(s), holder = ix.uid.get(uid), old = ix.band.get(p.id);
    if (!uid) throw new AppError('BAD_UID', '手環 UID 格式不正確');
    if (holder === p.id) return { result: 'same', personId: p.id };
    if (holder) throw new AppError('UID_IN_USE', `這條手環已綁給 ${ix.person.get(holder).name}`);
    if (old && !replace) throw new AppError('PERSON_HAS_BAND', `${p.name} 已有手環，請改用換發`);
    if (old && !reason) throw new AppError('REASON_REQUIRED', '請填寫原因');
    if (old) save('ended', [{ uid: old, name: p.name }, ...load('ended', [])]);
    this.put({ bands: [...s.bands.filter((b) => b.person_id !== p.id), { uid, person_id: p.id }] });
    log(old ? 'replace' : 'bind', p.name + ' ' + (old ? old + ' → ' : '') + uid, reason);
    return { result: old ? 'replaced' : 'bound', personId: p.id };
  },
  async unbind(memberId, reason) {
    const p = this.person(memberId), uid = index(store.snap).band.get(p.id);
    if (!reason) throw new AppError('REASON_REQUIRED', '請填寫原因');
    save('ended', [{ uid, name: p.name }, ...load('ended', [])]);
    this.put({ bands: store.snap.bands.filter((b) => b.person_id !== p.id) });
    log('unbind', p.name + ' ' + uid, reason);
  },
  async cancel(c, reason) {
    if (!reason) throw new AppError('REASON_REQUIRED', '請填寫原因');
    this.put({ checkins: store.snap.checkins.filter((x) => x.id !== c.id) });
    log('cancel', index(store.snap).person.get(c.person_id).name, reason);
  },
  async importRoster(json) {
    const r = buildRoster(json), s = store.snap, next = new Map(r.persons.map((p) => [p.id, p.name])), ix = index(s);
    const clash = s.persons.filter((p) => (ix.band.has(p.id) || ix.checkin.has(p.id)) && next.get(p.id) !== p.name);
    if (clash.length) throw new AppError('ROSTER_CONFLICT', `${clash.map((p) => p.name).join('、')} 已綁定或已報到，新名單卻改掉或移動了他們。新增選手請加在該隊最後面`);
    const persons = r.persons.map((p) => ({ ...p, qr: s.persons.find((o) => o.id === p.id)?.qr || randomId(16) }));
    this.put({ teams: r.teams, members: r.members, persons });
    log('import', `${r.teams.length} 隊 ${persons.length} 人`);
    return { teams: r.teams.length, members: r.members.length, persons: persons.length };
  },
  async exportCsv() { log('export', store.snap.members.length + ' 列'); return new Blob([toCsv(store.snap)], { type: 'text/csv;charset=utf-8' }); },
  async audit() { return load('audit', []).slice(0, 200); },
  logout() { store.session = null; localStorage.removeItem(PREFIX + 'session'); },
  reset() { for (const k of ['snap', 'ended', 'audit']) localStorage.removeItem(PREFIX + k); store.snap = EMPTY; },
};
export const backend = API ? cloud : local;

window.addEventListener('online', () => { setOnline(true); backend.flush().catch(() => {}); });
window.addEventListener('offline', () => setOnline(false));
let ticking = false;
setInterval(async () => {
  if (!API || ticking || document.hidden) return;
  ticking = true;
  try { await backend.flush(); await backend.refresh(); } catch { /* 下一輪再試 */ } finally { ticking = false; }
}, 5000);
