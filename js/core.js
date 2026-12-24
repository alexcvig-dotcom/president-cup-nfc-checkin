// 純邏輯：不碰畫面與網路
export const CHANNEL = { usb: 'USB 讀卡機', android: 'Android NFC', manual: '人工', qr: 'QR Code' };
export const ROLE = { admin: '管理員', staff: '報到人員', judge: '裁判檢錄' };
export class AppError extends Error { constructor(code, message, status = 0) { super(message); this.code = code; this.status = status; } }

/* ---- UID ---- */
export const FORMATS = { auto: '自動判斷', hex: '十六進位', hexrev: '十六進位（位元組反序）', dec: '十進位', decrev: '十進位（位元組反序）' };
export function normalizeUid(raw) {
  const s = String(raw || '').replace(/[\s:.\-]/g, '').toUpperCase();
  return /^([0-9A-F]{8}|[0-9A-F]{14}|[0-9A-F]{20})$/.test(s) ? s : null;
}
const reverse = (h) => h.match(/../g).reverse().join('');
function decToHex(s) {
  if (!/^\d{1,25}$/.test(s)) return null;
  const h = BigInt(s).toString(16).toUpperCase();
  const len = [8, 14, 20].find((n) => h.length <= n);
  return len ? h.padStart(len, '0') : null;
}
export function parseReader(raw, format = 'auto') {
  const s = String(raw).replace(/[\s:.\-]/g, '').toUpperCase();
  if (format === 'auto') format = /^\d+$/.test(s) && ![8, 14, 20].includes(s.length) ? 'dec' : 'hex';
  const h = format.startsWith('dec') ? decToHex(s) : normalizeUid(s);
  return h && format.endsWith('rev') ? reverse(h) : h;
}
// 拿同一條手環的正確 UID 與讀卡機輸出，反推格式
export function detectFormat(raw, trueUid) {
  const t = normalizeUid(trueUid);
  if (!t) return { ok: false, message: '基準 UID 格式不正確' };
  for (const f of ['hex', 'hexrev', 'dec', 'decrev']) if (parseReader(raw, f) === t) return { ok: true, format: f, message: `格式相符：${FORMATS[f]}，已自動設定` };
  for (const f of ['hex', 'hexrev', 'dec', 'decrev']) {
    const p = parseReader(raw, f);
    if (p && p.length < t.length && (t.includes(p) || t.includes(reverse(p))))
      return { ok: false, message: '讀卡機只輸出部分 UID（被截短）。它和 Android 手機讀到的不同，兩種通道不能混用，請換成輸出完整 7 bytes 的讀卡機' };
  }
  return { ok: false, message: '兩者對不起來，請確認是同一條手環' };
}

/* ---- 名單 ---- */
const clean = (v) => String(v ?? '').trim();
export function buildRoster(json) { // 規則與 worker/src/index.js 相同
  const bad = (m, c = 'BAD_ROSTER') => { throw new AppError(c, m); };
  if (!Array.isArray(json?.teams) || !json.teams.length) bad('檔案格式不對，找不到 teams');
  const teams = [], members = [], persons = [], seen = new Map(), ids = new Set();
  for (const t of json.teams) {
    const id = Number(t.id);
    if (!Number.isInteger(id) || id < 1 || ids.has(id) || !clean(t.team)) bad(`隊伍編號或隊名有誤：${clean(t.team) || t.id}`);
    if (!Array.isArray(t.members) || !t.members.length) bad('這份檔案沒有選手姓名，請匯入完整名單', 'NO_MEMBERS');
    ids.add(id);
    const team = { id, event_item: clean(t.event_item), category: clean(t.category), name: clean(t.team), org: clean(t.org), photo: clean(t.photo) };
    teams.push(team);
    const inTeam = new Set();
    t.members.forEach((raw, i) => {
      const name = clean(raw);
      if (!name || inTeam.has(name)) bad(`${team.name} 有空白或重複的姓名`);
      inTeam.add(name);
      const code = `${id}-${i + 1}`;
      const key = json.mergeSameName === false ? code : [name, team.org, team.category, team.event_item].join('|');
      if (!seen.has(key)) { seen.set(key, 'P' + code); persons.push({ id: 'P' + code, name }); }
      members.push({ code, team_id: id, person_id: seen.get(key) });
    });
  }
  return { teams, members, persons };
}

/* ---- 查詢索引 ---- */
export function index(s) {
  const team = new Map(s.teams.map((t) => [t.id, t])), person = new Map(s.persons.map((p) => [p.id, { ...p, codes: [], teams: [] }]));
  for (const m of s.members) { const p = person.get(m.person_id); p.codes.push(m.code); p.teams.push(team.get(m.team_id)); }
  const checkin = new Map(s.checkins.map((c) => [c.person_id, c]));
  const uid = new Map(s.bands.filter((b) => b.uid).map((b) => [b.uid, b.person_id]));
  const band = new Map(s.bands.map((b) => [b.person_id, b.uid || '']));
  const qr = new Map(s.persons.filter((p) => p.qr).map((p) => [p.qr, p.id]));
  const byCode = new Map(s.members.map((m) => [m.code, m.person_id]));
  const teamPeople = new Map(s.teams.map((t) => [t.id, s.members.filter((m) => m.team_id === t.id).map((m) => person.get(m.person_id))]));
  return { team, person, checkin, uid, band, qr, byCode, teamPeople };
}

/* ---- 時間與 CSV ---- */
export const hhmm = (iso) => new Date(iso).toLocaleTimeString('zh-TW', { timeZone: 'Asia/Taipei', hour: '2-digit', minute: '2-digit', hour12: false });
export const stamp = (iso) => iso ? new Date(iso).toLocaleString('sv-SE', { timeZone: 'Asia/Taipei' }) : '';
const cell = (v) => { let s = String(v ?? ''); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
export function toCsv(s) {
  const ix = index(s);
  const rows = s.members.map((m) => {
    const t = ix.team.get(m.team_id), c = ix.checkin.get(m.person_id);
    return [t.id, t.event_item, t.category, t.name, t.org, m.code, ix.person.get(m.person_id).name, c ? '已報到' : '未報到',
      stamp(c?.checked_at), stamp(c?.client_time), CHANNEL[c?.channel] || '', c?.station, c?.operator, c?.synced ? '是' : ''];
  });
  const head = ['隊伍編號', '項目', '組別', '隊名', '單位', '選手代碼', '姓名', '狀態', '報到時間', '裝置時間', '通道', '站別', '操作員', '離線補傳'];
  return '\uFEFF' + [head, ...rows].map((r) => r.map(cell).join(',')).join('\r\n');
}
export const randomId = (n = 16) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'[b % 31]).join('');
