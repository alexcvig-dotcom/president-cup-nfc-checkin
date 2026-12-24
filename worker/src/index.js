// 2026 總統盃 NFC 報到 API（Cloudflare Workers + D1，無外部套件）
const SESSION_HOURS = 14;
const enc = new TextEncoder();
const now = () => new Date().toISOString();

class ApiError extends Error {
  constructor(status, code, message, extra = {}) { super(message); Object.assign(this, { status, code, extra }); }
}
const fail = (...a) => { throw new ApiError(...a); };

/* ---------- 密碼學 ---------- */
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const hmacKey = (secret) => crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
const hmac = async (secret, text) => b64u(await crypto.subtle.sign('HMAC', await hmacKey(secret), enc.encode(text)));
const codeHash = (env, code) => hmac(env.SESSION_SECRET, 'code:' + code);
function randomCode(groups = 4) {
  const abc = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // 不含易混淆的 0 O 1 I L
  const out = [];
  while (out.length < groups * 4) for (const b of crypto.getRandomValues(new Uint8Array(32))) if (b < 248 && out.length < groups * 4) out.push(abc[b % 31]);
  return out.join('').match(/.{4}/g).join('-');
}
const cleanCode = (s) => String(s || '').trim();

async function issueToken(env, op) {
  const body = b64u(enc.encode(JSON.stringify({ o: op.id, e: Date.now() + SESSION_HOURS * 3600e3 })));
  return body + '.' + await hmac(env.SESSION_SECRET, 'session:' + body);
}
async function currentOperator(req, env) {
  const [body, sig] = (req.headers.get('Authorization') || '').replace(/^Bearer /, '').split('.');
  const no = () => fail(401, 'UNAUTHORIZED', '登入已失效，請重新登入');
  if (!body || !sig) no();
  let data;
  try {
    const good = await crypto.subtle.verify('HMAC', await hmacKey(env.SESSION_SECRET), unb64u(sig), enc.encode('session:' + body));
    if (!good) no();
    data = JSON.parse(new TextDecoder().decode(unb64u(body)));
  } catch { no(); }
  if (!(data.e > Date.now())) no();
  if (data.o === 0) return { id: 0, name: '主管理員', role: 'admin' };
  // 每次都查，停用操作員後立即失效
  return await env.DB.prepare('SELECT id,name,role FROM operators WHERE id=? AND active=1').bind(data.o).first() || no();
}

/* ---------- 共用 ---------- */
function normalizeUid(raw) {
  const s = String(raw || '').replace(/[\s:.\-]/g, '').toUpperCase();
  return /^([0-9A-F]{8}|[0-9A-F]{14}|[0-9A-F]{20})$/.test(s) ? s : null;
}
const text = (v, max = 60) => String(v ?? '').trim().slice(0, max);
function clientTime(v) { // 不接受未來時間
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(Math.min(t, Date.now())).toISOString() : null;
}
const isUnique = (e) => /UNIQUE constraint/i.test(String(e?.message) + String(e?.cause?.message));
const bump = (db) => db.prepare("UPDATE meta SET value=value+1 WHERE key='version'");
const audit = (db, op, action, target, reason = '') =>
  db.prepare('INSERT INTO audit_log(action,target,operator,reason,created_at) VALUES(?,?,?,?,?)').bind(action, target, op.name, reason, now());
async function personByMember(db, memberId) {
  return await db.prepare('SELECT p.id,p.name FROM members m JOIN persons p ON p.id=m.person_id WHERE m.code=?').bind(text(memberId)).first()
    || fail(404, 'MEMBER_NOT_FOUND', '查無此選手');
}
const needReason = (r) => text(r, 200) || fail(400, 'REASON_REQUIRED', '請填寫原因');
const CHECKIN_COLS = 'id,person_id,checked_at,client_time,station,channel,operator,synced';

/* ---------- 路由 ---------- */
const ALL = ['admin', 'staff', 'judge'], WORK = ['admin', 'staff'], ADMIN = ['admin'];
const routes = [
  ['POST', /^\/api\/login$/, null, login],
  ['GET', /^\/api\/teams$/, ALL, async ({ env }) => ({ teams: await rosterTeams(env.DB) })],
  ['GET', /^\/api\/status$/, ALL, status],
  ['POST', /^\/api\/import$/, ADMIN, importRoster],
  ['POST', /^\/api\/bind$/, ADMIN, bind],
  ['POST', /^\/api\/unbind$/, ADMIN, unbind],
  ['POST', /^\/api\/checkin$/, WORK, checkin],
  ['POST', /^\/api\/checkin\/manual$/, WORK, manual],
  ['DELETE', /^\/api\/checkin\/(\d+)$/, ADMIN, cancel],
  ['GET', /^\/api\/export\.csv$/, ADMIN, exportCsv],
  ['GET', /^\/api\/audit$/, ADMIN, async ({ env }) => ({ audit: (await env.DB.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT 200').all()).results })],
  ['GET', /^\/api\/operators$/, ADMIN, async ({ env }) => ({ operators: (await env.DB.prepare('SELECT id,name,role,active FROM operators ORDER BY id').all()).results })],
  ['POST', /^\/api\/operators$/, ADMIN, addOperator],
  ['DELETE', /^\/api\/operators\/(\d+)$/, ADMIN, disableOperator],
];

async function login({ req, env, body }) {
  const ip = req.headers.get('CF-Connecting-IP') || 'local';
  const since = Date.now() - 10 * 60e3;
  const { n } = await env.DB.prepare('SELECT COUNT(*) n FROM login_fail WHERE ip=? AND at>?').bind(ip, since).first();
  if (n >= 20) fail(429, 'TOO_MANY_ATTEMPTS', '登入失敗次數過多，請 10 分鐘後再試');
  const code = cleanCode(body.code);
  const hash = await codeHash(env, code);
  let op = null;
  if (code && hash === await codeHash(env, env.ADMIN_CODE)) op = { id: 0, name: '主管理員', role: 'admin' };
  else if (code) op = await env.DB.prepare('SELECT id,name,role FROM operators WHERE token_hash=? AND active=1').bind(hash).first();
  if (!op) {
    await env.DB.batch([
      env.DB.prepare('DELETE FROM login_fail WHERE at<?').bind(since),
      env.DB.prepare('INSERT INTO login_fail VALUES(?,?)').bind(ip, Date.now())]);
    fail(401, 'BAD_CODE', '登入碼不正確');
  }
  await audit(env.DB, op, 'login', text(body.station)).run();
  return { token: await issueToken(env, op), name: op.name, role: op.role };
}

const rosterTeams = async (db) => (await db.prepare('SELECT * FROM teams ORDER BY id').all()).results;

async function status({ env, op, url }) {
  const { value: version } = await env.DB.prepare("SELECT value FROM meta WHERE key='version'").first();
  // 版本沒變就只回一行，省下 D1 讀取額度
  if (url.searchParams.get('v') === String(version)) return { unchanged: true, version, serverTime: now() };
  const full = op.role !== 'judge'; // 裁判拿不到手環 UID 與 QR
  const q = (sql) => env.DB.prepare(sql);
  const [teams, members, persons, checkins, bands] = (await env.DB.batch([
    q('SELECT * FROM teams ORDER BY id'),
    q('SELECT code,team_id,person_id FROM members ORDER BY team_id,position'),
    q(`SELECT id,name${full ? ',qr' : ''} FROM persons p JOIN (SELECT person_id,MIN(team_id*100+position) ord FROM members GROUP BY person_id) o ON o.person_id=p.id ORDER BY o.ord`),
    q(`SELECT ${CHECKIN_COLS} FROM checkins WHERE cancelled_at IS NULL ORDER BY checked_at DESC`),
    q(`SELECT ${full ? 'uid,' : ''}person_id FROM wristbands WHERE status='active'`),
  ])).map((r) => r.results);
  return { version, serverTime: now(), teams, members, persons, checkins, bands };
}

// 名單 → teams / persons / members。同名且同單位、組別、項目者視為同一人
function buildRoster(json) {
  const list = json?.teams;
  if (!Array.isArray(list) || !list.length) fail(400, 'BAD_ROSTER', '檔案格式不對，找不到 teams');
  const teams = [], members = [], persons = [], seen = new Map(), ids = new Set();
  for (const t of list) {
    const id = Number(t.id);
    if (!Number.isInteger(id) || id < 1 || ids.has(id) || !text(t.team)) fail(400, 'BAD_ROSTER', `隊伍編號或隊名有誤：${text(t.team) || t.id}`);
    if (!Array.isArray(t.members) || !t.members.length) fail(400, 'NO_MEMBERS', '這份檔案沒有選手姓名，請匯入完整名單');
    ids.add(id);
    const team = { id, event_item: text(t.event_item), category: text(t.category), name: text(t.team), org: text(t.org), photo: text(t.photo, 200) };
    teams.push(team);
    const inTeam = new Set();
    t.members.forEach((raw, i) => {
      const name = text(raw);
      if (!name || inTeam.has(name)) fail(400, 'BAD_ROSTER', `${team.name} 有空白或重複的姓名`);
      inTeam.add(name);
      const code = `${id}-${i + 1}`;
      const key = json.mergeSameName === false ? code : [name, team.org, team.category, team.event_item].join('|');
      if (!seen.has(key)) { seen.set(key, 'P' + code); persons.push({ id: 'P' + code, name }); }
      members.push({ code, team_id: id, person_id: seen.get(key), position: i + 1 });
    });
  }
  return { teams, members, persons };
}

async function importRoster({ env, op, body }) {
  const db = env.DB, r = buildRoster(body);
  // 已綁手環或已報到的選手，不可被改名或移除
  const { results: busy } = await db.prepare(`SELECT id,name FROM persons WHERE id IN (SELECT person_id FROM wristbands WHERE status='active')
    OR id IN (SELECT person_id FROM checkins WHERE cancelled_at IS NULL)`).all();
  const next = new Map(r.persons.map((p) => [p.id, p.name]));
  const clash = busy.filter((p) => next.get(p.id) !== p.name);
  if (clash.length) fail(409, 'ROSTER_CONFLICT', `${clash.map((p) => p.name).join('、')} 已綁定或已報到，新名單卻改掉或移動了他們。新增選手請加在該隊最後面`);
  const persons = JSON.stringify(r.persons.map((p) => ({ ...p, qr: randomCode(4).replace(/-/g, '') })));
  await db.batch([
    db.prepare('DELETE FROM members'), db.prepare('DELETE FROM teams'),
    db.prepare(`INSERT INTO persons(id,name,qr) SELECT value->>'id',value->>'name',value->>'qr' FROM json_each(?) WHERE true
      ON CONFLICT(id) DO UPDATE SET name=excluded.name`).bind(persons),
    db.prepare(`INSERT INTO teams(id,event_item,category,name,org,photo)
      SELECT value->>'id',value->>'event_item',value->>'category',value->>'name',value->>'org',value->>'photo' FROM json_each(?)`).bind(JSON.stringify(r.teams)),
    db.prepare(`INSERT INTO members(code,team_id,person_id,position)
      SELECT value->>'code',value->>'team_id',value->>'person_id',value->>'position' FROM json_each(?)`).bind(JSON.stringify(r.members)),
    audit(db, op, 'import', `${r.teams.length} 隊 ${r.persons.length} 人`), bump(db)]);
  return { teams: r.teams.length, members: r.members.length, persons: r.persons.length };
}

async function bind({ env, op, body }) {
  const db = env.DB;
  const uid = normalizeUid(body.uid) || fail(400, 'BAD_UID', '手環 UID 格式不正確');
  const p = await personByMember(db, body.memberId);
  const holder = await db.prepare("SELECT w.person_id,p.name FROM wristbands w JOIN persons p ON p.id=w.person_id WHERE w.uid=? AND w.status='active'").bind(uid).first();
  if (holder?.person_id === p.id) return { result: 'same', personId: p.id };
  if (holder) fail(409, 'UID_IN_USE', `這條手環已綁給 ${holder.name}`);
  const old = await db.prepare("SELECT id,uid FROM wristbands WHERE person_id=? AND status='active'").bind(p.id).first();
  if (old && !body.replace) fail(409, 'PERSON_HAS_BAND', `${p.name} 已有手環，請改用換發`);
  const at = now(), stmts = [];
  if (old) {
    const reason = needReason(body.reason);
    stmts.push(db.prepare("UPDATE wristbands SET status='replaced',ended_at=?,reason=? WHERE id=?").bind(at, reason, old.id));
    stmts.push(audit(db, op, 'replace', `${p.name} ${old.uid} → ${uid}`, reason));
  } else stmts.push(audit(db, op, 'bind', `${p.name} ${uid}`));
  stmts.push(db.prepare('INSERT INTO wristbands(uid,person_id,bound_at,bound_by) VALUES(?,?,?,?)').bind(uid, p.id, at, op.name), bump(db));
  try { await db.batch(stmts); } catch (e) {
    if (isUnique(e)) fail(409, 'BIND_CONFLICT', '另一站剛綁定了這條手環或這位選手，請重新整理');
    throw e;
  }
  return { result: old ? 'replaced' : 'bound', personId: p.id };
}

async function unbind({ env, op, body }) {
  const db = env.DB, p = await personByMember(db, body.memberId), reason = needReason(body.reason);
  const old = await db.prepare("SELECT id,uid FROM wristbands WHERE person_id=? AND status='active'").bind(p.id).first() || fail(404, 'NO_BAND', '這位選手沒有手環');
  await db.batch([
    db.prepare("UPDATE wristbands SET status='lost',ended_at=?,reason=? WHERE id=?").bind(now(), reason, old.id),
    audit(db, op, 'unbind', `${p.name} ${old.uid}`, reason), bump(db)]);
  return { result: 'unbound', personId: p.id };
}

async function checkin(ctx) {
  const { env: { DB: db }, body } = ctx;
  if (body.qr) {
    const p = await db.prepare('SELECT id,name FROM persons WHERE qr=? AND id IN (SELECT person_id FROM members)').bind(text(body.qr)).first()
      || fail(404, 'QR_UNKNOWN', '這個 QR Code 不在名單內');
    return record(ctx, p, 'qr', null);
  }
  const uid = normalizeUid(body.uid) || fail(400, 'BAD_UID', '手環 UID 格式不正確');
  const channel = ['usb', 'android'].includes(body.channel) ? body.channel : fail(400, 'BAD_REQUEST', 'channel 不正確');
  const { results } = await db.prepare(`SELECT w.status,w.bound_at,w.ended_at,p.id,p.name FROM wristbands w JOIN persons p ON p.id=w.person_id
    WHERE w.uid=? ORDER BY w.id DESC`).bind(uid).all();
  let band = results.find((b) => b.status === 'active');
  const ct = body.offline && clientTime(body.clientTime);
  // 離線補傳：以感應當下持有這條手環的人為準
  if (ct) band = results.find((b) => b.bound_at <= ct && (!b.ended_at || ct < b.ended_at)) || band;
  if (!band && results.length) fail(410, 'BAND_REPLACED', `這條手環已停用（原持有人 ${results[0].name}）`);
  if (!band) fail(404, 'UNBOUND', '這條手環尚未綁定選手');
  return record(ctx, band, channel, uid);
}
async function manual(ctx) {
  return record(ctx, await personByMember(ctx.env.DB, ctx.body.memberId), 'manual', null);
}

async function record({ env: { DB: db }, op, body }, p, channel, uid) {
  const key = text(body.idempotencyKey, 80);
  if (key.length < 8) fail(400, 'BAD_REQUEST', '缺少 idempotencyKey');
  const ct = clientTime(body.clientTime), offline = body.offline ? 1 : 0;
  const active = () => db.prepare(`SELECT ${CHECKIN_COLS} FROM checkins WHERE person_id=? AND cancelled_at IS NULL`).bind(p.id).first();
  // 同一個 key 重送：回原結果，不再寫入
  const replay = await db.prepare(`SELECT ${CHECKIN_COLS},cancelled_at FROM checkins WHERE idempotency_key=?`).bind(key).first();
  if (replay) {
    if (replay.cancelled_at) fail(409, 'CANCELLED', `${p.name} 的這筆報到已被取消`);
    return { result: 'ok', replay: true, personId: replay.person_id, checkin: replay };
  }
  const had = await active();
  if (had) return { result: 'already', personId: p.id, checkin: had };
  if (offline && ct) {
    const c = await db.prepare('SELECT MAX(cancelled_at) t FROM checkins WHERE person_id=?').bind(p.id).first();
    if (c.t && ct < c.t) fail(409, 'CANCELLED', `${p.name} 在這次感應之後已被取消報到`);
  }
  try {
    await db.batch([
      db.prepare(`INSERT INTO checkins(person_id,uid,checked_at,client_time,station,channel,operator,synced,idempotency_key) VALUES(?,?,?,?,?,?,?,?,?)`)
        .bind(p.id, uid, now(), ct, text(body.station), channel, op.name, offline, key),
      audit(db, op, 'checkin', p.name, channel + (offline ? '（離線補傳）' : '')), bump(db)]);
  } catch (e) { // 兩站同時感應：資料庫唯一約束擋下，回報已報到
    if (!isUnique(e)) throw e;
    return { result: 'already', personId: p.id, checkin: await active() };
  }
  return { result: 'ok', personId: p.id, checkin: await active() };
}

async function cancel({ env: { DB: db }, op, body, params }) {
  const reason = needReason(body.reason);
  const c = await db.prepare('SELECT c.id,p.name FROM checkins c JOIN persons p ON p.id=c.person_id WHERE c.id=? AND c.cancelled_at IS NULL').bind(+params[0]).first()
    || fail(404, 'CHECKIN_NOT_FOUND', '這筆報到不存在或已取消');
  await db.batch([
    db.prepare('UPDATE checkins SET cancelled_at=?,cancelled_by=?,cancel_reason=? WHERE id=?').bind(now(), op.name, reason, c.id),
    audit(db, op, 'cancel', c.name, reason), bump(db)]);
  return { result: 'cancelled' };
}

const CHANNEL = { usb: 'USB讀卡機', android: 'Android NFC', manual: '人工', qr: 'QR Code' };
const local = (iso) => iso ? new Date(Date.parse(iso) + 8 * 3600e3).toISOString().slice(0, 19).replace('T', ' ') : '';
const cell = (v) => { let s = String(v ?? ''); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
async function exportCsv({ env: { DB: db }, op }) {
  const { results } = await db.prepare(`SELECT t.id,t.event_item,t.category,t.name team,t.org,m.code,p.name,c.checked_at,c.client_time,c.channel,c.station,c.operator,c.synced
    FROM members m JOIN teams t ON t.id=m.team_id JOIN persons p ON p.id=m.person_id
    LEFT JOIN checkins c ON c.person_id=p.id AND c.cancelled_at IS NULL ORDER BY t.id,m.position`).all();
  await audit(db, op, 'export', `${results.length} 列`).run();
  const head = ['隊伍編號', '項目', '組別', '隊名', '單位', '選手代碼', '姓名', '狀態', '報到時間', '裝置時間', '通道', '站別', '操作員', '離線補傳'];
  const rows = results.map((r) => [r.id, r.event_item, r.category, r.team, r.org, r.code, r.name, r.checked_at ? '已報到' : '未報到',
    local(r.checked_at), local(r.client_time), CHANNEL[r.channel] || '', r.station, r.operator, r.synced ? '是' : '']);
  return new Response('\uFEFF' + [head, ...rows].map((r) => r.map(cell).join(',')).join('\r\n'),
    { headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="checkin.csv"' } });
}

async function addOperator({ env, op, body }) {
  const name = text(body.name, 30) || fail(400, 'BAD_REQUEST', '請填操作員名稱');
  if (!ALL.includes(body.role)) fail(400, 'BAD_REQUEST', '角色不正確');
  const code = randomCode(4); // 約 79 bits，只在此刻顯示一次，資料庫只存雜湊
  await env.DB.batch([
    env.DB.prepare('INSERT INTO operators(name,role,token_hash,created_at) VALUES(?,?,?,?)').bind(name, body.role, await codeHash(env, code), now()),
    audit(env.DB, op, 'operator_add', `${name}（${body.role}）`)]);
  return { name, role: body.role, code };
}
async function disableOperator({ env, op, params }) {
  const o = await env.DB.prepare('SELECT name FROM operators WHERE id=? AND active=1').bind(+params[0]).first() || fail(404, 'NOT_FOUND', '查無此操作員');
  await env.DB.batch([env.DB.prepare('UPDATE operators SET active=0 WHERE id=?').bind(+params[0]), audit(env.DB, op, 'operator_disable', o.name)]);
  return { result: 'disabled' };
}

/* ---------- 進入點 ---------- */
function corsHeaders(req, env) {
  const origin = req.headers.get('Origin');
  const ok = origin && String(env.ALLOWED_ORIGIN || '').split(',').map((s) => s.trim().replace(/\/$/, '')).includes(origin);
  return ok ? { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE', 'Access-Control-Max-Age': '86400', Vary: 'Origin' } : { Vary: 'Origin' };
}
async function handle(req, env) {
  if (!env.SESSION_SECRET || env.SESSION_SECRET.length < 16 || !env.ADMIN_CODE || env.ADMIN_CODE.length < 16)
    fail(500, 'NOT_CONFIGURED', '後端尚未設定 SESSION_SECRET 或 ADMIN_CODE（各至少 16 字）');
  const url = new URL(req.url);
  for (const [method, re, roles, fn] of routes) {
    const m = url.pathname.match(re);
    if (!m || method !== req.method) continue;
    let body = {};
    if (method !== 'GET') {
      const raw = await req.text();
      if (raw.length > 200000) fail(413, 'TOO_LARGE', '內容過大');
      try { body = raw ? JSON.parse(raw) : {}; } catch { fail(400, 'BAD_REQUEST', 'JSON 格式錯誤'); }
      if (!body || typeof body !== 'object') fail(400, 'BAD_REQUEST', 'JSON 格式錯誤');
    }
    const op = roles ? await currentOperator(req, env) : null;
    if (roles && !roles.includes(op.role)) fail(403, 'FORBIDDEN', '您的角色沒有這個權限');
    const out = await fn({ req, env, url, op, body, params: m.slice(1) });
    return out instanceof Response ? out : Response.json(out);
  }
  fail(404, 'NOT_FOUND', '沒有這個 API');
}
export default {
  async fetch(req, env) {
    let res;
    if (req.method === 'OPTIONS') res = new Response(null, { status: 204 });
    else try { res = await handle(req, env); } catch (e) {
      if (!(e instanceof ApiError)) console.error(e);
      res = e instanceof ApiError ? Response.json({ error: e.code, message: e.message, ...e.extra }, { status: e.status })
        : Response.json({ error: 'SERVER_ERROR', message: '伺服器發生錯誤，請稍後再試' }, { status: 500 });
    }
    const out = new Response(res.body, res);
    for (const [k, v] of Object.entries(corsHeaders(req, env))) out.headers.set(k, v);
    out.headers.set('Cache-Control', 'no-store');
    return out;
  },
};
