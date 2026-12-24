import { AppError, CHANNEL, FORMATS, ROLE, detectFormat, hhmm, index, normalizeUid, parseReader, stamp } from './core.js';
import { backend, store } from './store.js';
import { beep, listenReader, makeQr, nfcSupported, startNfc, startQr, stopNfc, stopQr, unlockSound } from './input.js';

const $ = (s, el = document) => el.querySelector(s);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const photo = (t) => encodeURI(String(t.photo).normalize('NFC'));
const thumb = (t) => { const m = /\/(\d+)-/.exec(t.photo); return m ? `assets/thumb/${m[1]}.webp` : photo(t); };
const app = $('#app'), dlg = $('#dlg');
const isAdmin = () => store.role === 'admin', canWork = () => store.role !== 'judge';
let view = 'stage', bindTo = null, bindReason = '', nfcOn = false, result = null, resultTimer, listFilter = { q: '', event: '', st: 'todo' }, testRaw = null;

/* ---------- 小工具 ---------- */
let toastTimer;
function toast(msg, bad) {
  const t = $('#toast'); t.textContent = msg; t.className = 'on' + (bad ? ' bad' : '');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.className = ''), bad ? 6000 : 3000);
}
const guard = (fn) => async (...a) => { try { return await fn(...a); } catch (e) { toast(e.message || '發生錯誤', true); if (!(e instanceof AppError)) console.error(e); } };
function ask({ title, body = '', reason, ok = '確定', danger }) {
  return new Promise((done) => {
    dlg.innerHTML = `<form method="dialog"><h2>${esc(title)}</h2>${body ? `<p>${esc(body)}</p>` : ''}
      ${reason ? `<label>原因（必填）<input name="r" required maxlength="200" list="reasons" autocomplete="off"></label><datalist id="reasons">${reason.map((r) => `<option>${esc(r)}`).join('')}</datalist>` : ''}
      <div class="row end"><button value="" formnovalidate class="ghost">返回</button><button value="ok" class="${danger ? 'danger' : 'primary'}">${esc(ok)}</button></div></form>`;
    dlg.returnValue = '';
    dlg.onclose = () => done(dlg.returnValue === 'ok' ? (reason ? $('input', dlg).value.trim() || null : true) : null);
    dlg.showModal();
  });
}
function download(blob, name) {
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}
const pct = (a, b) => (b ? Math.round((a / b) * 100) : 0);
const bar = (a, b) => `<span class="bar"><i style="width:${pct(a, b)}%"></i></span>`;
function stats() {
  const s = store.state, ix = index(s);
  const done = s.persons.filter((p) => ix.checkin.has(p.id)).length;
  const teams = s.teams.map((t) => { const ps = ix.teamPeople.get(t.id); return { t, ps, total: ps.length, done: ps.filter((p) => ix.checkin.has(p.id)).length }; });
  const events = [...new Set(s.teams.map((t) => t.event_item))].map((name) => {
    const mine = teams.filter((x) => x.t.event_item === name), ids = new Set(mine.flatMap((x) => x.ps.map((p) => p.id)));
    return { name, total: ids.size, done: [...ids].filter((i) => ix.checkin.has(i)).length, teams: mine.length, full: mine.filter((x) => x.done === x.total).length };
  });
  return { s, ix, done, total: s.persons.length, teams, events };
}

/* ---------- 登入 ---------- */
function renderLogin() {
  stopNfc(); nfcOn = false; stopQr();
  app.innerHTML = `<main class="login"><form>
    <p class="event">${esc(window.APP_CONFIG.EVENT_NAME)}</p><h1>NFC 隊伍報到系統</h1>
    <label>站別<input name="station" required maxlength="30" placeholder="例如：入口 A" value="${esc(store.settings.station)}"></label>
    ${store.cloud ? '<label>登入碼<input name="who" type="password" required autocomplete="current-password"></label>'
      : '<label>操作員姓名<input name="who" required maxlength="30" autocomplete="off"></label>'}
    <button class="primary big">進入系統</button>
    ${store.cloud ? '' : '<p class="note">單機模式：資料只存在這台裝置，不會同步到其他站。正式比賽請先接上後端。</p>'}
    ${store.expired && store.queue.length ? `<p class="note">有 ${store.queue.length} 筆待同步，重新登入後會自動上傳。</p>` : ''}
    </form></main>`;
  $('form', app).onsubmit = guard(async (e) => {
    e.preventDefault(); unlockSound();
    const f = new FormData(e.target), b = $('button', e.target); b.disabled = true;
    try {
      store.saveSettings({ station: f.get('station').trim() });
      await backend.login(f.get('who').trim());
      if (!store.cloud && !store.snap.teams.length) await autoImport();
      view = store.role === 'judge' ? 'teams' : isAdmin() && !store.snap.teams.length ? 'settings' : 'stage';
      renderShell(); backend.flush().catch(() => {}); warmPhotos();
    } finally { b.disabled = false; }
  });
}
async function autoImport() { // repo 內的 teams.json 若含姓名就直接載入；公開版不含姓名則略過
  try { await backend.importRoster(await (await fetch('data/teams.json')).json()); } catch (e) { if (e.code !== 'NO_MEMBERS') console.warn(e); }
}
async function warmPhotos() { // 先把隊照抓進快取，斷網時也看得到
  for (const t of store.snap.teams) for (const u of [thumb(t), ...(navigator.connection?.saveData ? [] : [photo(t)])]) await fetch(u).then((r) => r.blob()).catch(() => {});
}

/* ---------- 外框 ---------- */
const TABS = [['stage', '報到', canWork], ['bind', '綁定', isAdmin], ['teams', '隊伍', () => true], ['list', '名單', () => true], ['settings', '設定', () => true]];
function renderShell() {
  app.innerHTML = `<header><b>${esc(window.APP_CONFIG.EVENT_NAME)}</b><nav>${TABS.filter((t) => t[2]()).map(([k, n]) => `<button data-v="${k}">${n}</button>`).join('')}</nav><div id="net"></div></header><main id="view"></main>`;
  $('nav').onclick = (e) => { const b = e.target.closest('button'); if (b) { go(b.dataset.v); b.blur(); } };
  go(view);
}
function go(v) {
  if (view === 'stage' && v !== 'stage') stopQr();
  view = v; bindTo = null; testRaw = null;
  document.querySelectorAll('nav button').forEach((b) => b.toggleAttribute('aria-current', b.dataset.v === v));
  $('#view').className = v; VIEWS[v](); net(); scrollTo(0, 0);
}
function net() {
  const el = $('#net'); if (!el) return;
  const q = store.cloud ? store.queue.length : 0, f = store.cloud ? store.failed.length : 0;
  el.innerHTML = `<span class="dot ${!store.cloud ? 'local' : store.online ? 'on' : 'off'}">${!store.cloud ? '單機' : store.online ? '已連線' : '離線'}</span>
    ${q ? `<span class="pill">待同步 ${q}</span>` : ''}${f ? `<span class="pill bad">同步失敗 ${f}</span>` : ''}<span class="st">${esc(store.settings.station)}</span>`;
}
store.onchange = () => {
  if (store.expired && !$('.login')) { toast('登入已失效，請重新登入', true); return renderLogin(); }
  if (!store.session || !$('#view')) return;
  net(); REFRESH[view]?.();
};
const empty = () => `<div class="empty"><h2>還沒有選手名單</h2><p>${isAdmin() ? '請到「設定」匯入完整名單檔（teams.full.json）。' : '請管理員先匯入名單。'}</p></div>`;

/* ---------- 報到 ---------- */
const VIEWS = {}, REFRESH = {};
VIEWS.stage = () => {
  $('#view').innerHTML = `<section id="stage"></section><aside id="side"></aside>`;
  paintStage(); REFRESH.stage();
};
const ARCS = '<svg viewBox="0 0 120 120" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="9" stroke-linecap="round"><path d="M30 46a28 28 0 0 1 0 28"/><path d="M50 34a48 48 0 0 1 0 52"/><path d="M70 22a70 70 0 0 1 0 76"/></g></svg>';
function paintStage() {
  const el = $('#stage'); if (!el) return;
  if (!store.snap.teams.length) return void (el.innerHTML = empty());
  if (result) {
    const r = result, p = r.person, t = p?.teams[0];
    el.className = 'res ' + r.kind;
    el.innerHTML = `${t ? `<div class="pic" style="background-image:url('${esc(thumb(t))}')"><img src="${esc(photo(t))}" alt="${esc(t.name)} 隊照"></div>` : ''}
      <div class="msg"><p class="word">${esc(r.word)}</p>
      ${p ? `<p class="name">${esc(p.name)}</p><p class="team">${p.teams.map((x) => esc(x.name)).join('　')}</p><p class="item">${esc(t.event_item)}${t.org ? '　' + esc(t.org) : ''}</p>` : ''}
      ${r.sub ? `<p class="sub">${esc(r.sub)}</p>` : ''}</div>`;
    return;
  }
  el.className = 'idle' + (nfcOn ? ' scanning' : '');
  el.innerHTML = `<div class="call">${ARCS}<h1>${nfcOn ? '手環貼近手機背面' : '請感應手環'}</h1><p>${nfcOn ? '手機 NFC 掃描中' : 'USB 讀卡機待命中，直接感應即可'}</p></div>
    <video id="cam" playsinline muted hidden></video>
    <div class="row acts">${nfcSupported ? `<button data-a="nfc" class="${nfcOn ? '' : 'primary'}">${nfcOn ? '停止手機 NFC' : '啟動手機 NFC'}</button>` : ''}
    <button data-a="qr">掃描 QR Code</button><button data-a="manual">人工報到</button></div>`;
  el.querySelector('.acts').onclick = guard(async (e) => {
    const b = e.target.closest('button'); if (!b) return; b.blur(); unlockSound();
    if (b.dataset.a === 'manual') { listFilter = { q: '', event: '', st: 'todo' }; return go('list'); }
    if (b.dataset.a === 'nfc') return toggleNfc();
    const v = $('#cam');
    if (!v.hidden) { stopQr(); v.hidden = true; b.textContent = '掃描 QR Code'; return; }
    v.hidden = false; b.textContent = '關閉相機';
    try { await startQr(v, (s) => { if (s.startsWith('NFC26:')) handle({ qr: s.slice(6) }); }); }
    catch { v.hidden = true; b.textContent = '掃描 QR Code'; throw new AppError('CAMERA', '無法開啟相機，請確認已允許使用相機'); }
  });
}
REFRESH.stage = () => {
  const el = $('#side'); if (!el) return;
  if (!store.snap.teams.length) return paintStage();
  const { s, ix, done, total, events } = stats();
  if (!result && $('#stage .empty')) paintStage();
  el.innerHTML = `<div class="total"><b>${done}</b><span>／${total} 人已報到</span>${bar(done, total)}</div>
    <ul class="ev">${events.map((e) => `<li><span>${esc(e.name)}</span><b>${e.done}/${e.total}</b>${bar(e.done, e.total)}</li>`).join('')}</ul>
    <h2>最近報到</h2><ol class="recent">${s.checkins.slice(0, 8).map((c) => { const p = ix.person.get(c.person_id); return p ? `<li><time>${hhmm(c.checked_at)}</time><b>${esc(p.name)}</b><span>${esc(p.teams[0].name)}${p.teams.length > 1 ? ` 等 ${p.teams.length} 隊` : ''}</span>${c.pending ? '<em>待同步</em>' : ''}</li>` : ''; }).join('') || '<li class="none">還沒有人報到</li>'}</ol>`;
};
const toggleNfc = guard(async () => {
  if (nfcOn) { stopNfc(); nfcOn = false; } else {
    try { await startNfc((uid) => handle({ uid, channel: 'android' }), (m) => { beep('error'); toast(m, true); }); nfcOn = true; navigator.wakeLock?.request('screen').catch(() => {}); }
    catch (e) { throw new AppError('NFC', e.name === 'NotAllowedError' ? '沒有 NFC 權限，請在瀏覽器允許後再試' : e.name === 'NotSupportedError' ? '這支手機沒有 NFC' : '無法啟動 NFC，請確認手機已開啟 NFC 功能'); }
  }
  if (view === 'stage') paintStage(); else VIEWS[view]();
});

function show(kind, word, person, sub) {
  if (view !== 'stage') go('stage');
  stopQr(); result = { kind, word, person, sub }; paintStage(); REFRESH.stage();
  if (store.settings.sound) beep(kind);
  clearTimeout(resultTimer); resultTimer = setTimeout(() => { result = null; paintStage(); }, kind === 'error' ? 10000 : 7000);
}
async function doCheckin(run) {
  try {
    const r = await run(), p = index(store.state).person.get(r.personId), c = r.checkin;
    if (r.result === 'already') show('already', `已報到 ${hhmm(c.checked_at)}`, p, `${c.station || ''} ${CHANNEL[c.channel] || ''}，不重複計數`);
    else show('ok', '報到成功', p, r.pending ? '目前離線，已存在本機，連線後自動上傳' : p?.teams.length > 1 ? `${p.teams.length} 隊同時完成` : '');
  } catch (e) {
    if (!(e instanceof AppError)) console.error(e);
    if (e.status === 401) return;
    show('error', { UNBOUND: '手環未綁定', UNBOUND_OFFLINE: '手環未綁定', BAND_REPLACED: '手環已停用', QR_UNKNOWN: '查無選手' }[e.code] || '報到失敗', null, e.message);
  }
}

/* ---------- 感應總入口 ---------- */
const recent = new Map();
async function handle(tap) {
  if (!store.session || store.expired || dlg.open) return;
  const key = tap.uid || tap.qr, t = Date.now();
  if (t - (recent.get(key) || 0) < 2500) return void recent.set(key, t); // 去抖：手環一直貼著也只算一次
  recent.set(key, t);
  if (tap.uid && view === 'settings') { if (tap.channel === 'android') { testRaw = { uid: tap.uid, channel: 'android' }; paintTest(); } return; }
  if (tap.uid && view === 'bind') return bindTo ? doBind(tap.uid) : whoIs(tap.uid);
  if (!canWork()) return toast('裁判檢錄帳號只能查詢', true);
  if (!store.snap.teams.length) return toast('請先匯入名單', true);
  await doCheckin(() => (tap.qr ? backend.qr(tap.qr) : backend.tap(tap.uid, tap.channel)));
}
listenReader((raw) => {
  if (!store.session) return;
  const uid = parseReader(raw, store.settings.format);
  if (view === 'settings') { testRaw = { raw, uid, channel: 'usb' }; return paintTest(); }
  if (!uid) { beep('error'); return toast(`讀卡機輸出「${raw}」不符格式，請到設定頁校正`, true); }
  handle({ uid, channel: 'usb' });
});

/* ---------- 綁定 ---------- */
VIEWS.bind = () => {
  if (!store.snap.teams.length) return void ($('#view').innerHTML = empty());
  $('#view').innerHTML = `<section class="pick"><input type="search" id="bq" placeholder="搜尋姓名或隊名" aria-label="搜尋選手"><div id="blist"></div></section><section id="bpanel"></section>`;
  $('#bq').oninput = REFRESH.bind;
  $('#blist').onclick = (e) => { const b = e.target.closest('[data-p]'); if (b) { bindTo = b.dataset.p; bindReason = ''; b.blur(); REFRESH.bind(); if (innerWidth < 800) $('#bpanel').scrollIntoView({ behavior: 'smooth' }); } };
  REFRESH.bind();
};
REFRESH.bind = () => {
  if (!$('#blist')) return VIEWS.bind();
  const { s, ix } = stats(), q = $('#bq').value.trim().toLowerCase();
  const ps = s.persons.map((p) => ix.person.get(p.id)).filter((p) => !q || (p.name + p.teams.map((t) => t.name).join()).toLowerCase().includes(q));
  $('#blist').innerHTML = `<p class="cnt">已綁定 ${s.bands.length}／${s.persons.length} 人</p>` + ps.map((p) => `<button data-p="${esc(p.id)}" class="${p.id === bindTo ? 'sel' : ''}"><b>${esc(p.name)}</b><span>${p.teams.map((t) => esc(t.name)).join('、')}</span><em class="${ix.band.has(p.id) ? 'yes' : ''}">${ix.band.has(p.id) ? '已綁定' : '未綁定'}</em></button>`).join('');
  const el = $('#bpanel'), p = ix.person.get(bindTo);
  if ($('#breason') && document.activeElement === $('#breason')) return; // 正在輸入原因，不要重畫
  if (!p) return void (el.innerHTML = `<div class="call">${ARCS}<h1>先選一位選手</h1><p>未選人時感應手環，可查這條手環是誰的</p></div>`);
  const band = ix.band.get(p.id);
  el.innerHTML = `<div class="call on">${ARCS}<p>${p.teams.map((t) => esc(t.name)).join('、')}</p><h1>${esc(p.name)}</h1>
    ${band ? `<p>目前手環 <code>${esc(band)}</code></p><label>換發原因（必填）<input id="breason" maxlength="200" list="br" value="${esc(bindReason)}" autocomplete="off"><datalist id="br"><option>遺失<option>損壞<option>發錯手環</datalist></label><p id="bhint"></p>
      <button id="unb" class="danger">只停用手環，不補發</button>` : '<p class="go">請感應要發給他的手環</p>'}
    ${nfcSupported && !nfcOn ? '<button id="bnfc">啟動手機 NFC</button>' : ''}</div>`;
  const hint = () => { if ($('#bhint')) { $('#bhint').textContent = bindReason ? '點一下空白處，再感應新手環' : '先填原因，再感應新手環'; $('#bhint').className = bindReason ? 'go' : ''; } };
  hint();
  if (band) {
    $('#breason').oninput = (e) => { bindReason = e.target.value.trim(); hint(); };
    // 讀卡機在輸入框內打字時，Enter 只離開輸入框
    $('#breason').onkeydown = (e) => { if (e.key === 'Enter' && !e.isComposing) e.target.blur(); };
    $('#unb').onclick = guard(async () => { const r = await ask({ title: `停用 ${p.name} 的手環？`, body: '停用後感應會顯示「手環已停用」。', reason: ['遺失', '退賽', '綁錯人'], ok: '停用', danger: true }); if (r) { await backend.unbind(p.codes[0], r); toast('手環已停用'); } });
  }
  if ($('#bnfc')) $('#bnfc').onclick = toggleNfc;
};
const doBind = async (uid) => {
  const ix = index(store.state), p = ix.person.get(bindTo);
  try {
    if (ix.band.has(p.id) && !bindReason && ix.band.get(p.id) !== uid) throw new AppError('REASON_REQUIRED', `${p.name} 已有手環，換發請先填原因`);
    const r = await backend.bind(uid, p.codes[0], ix.band.has(p.id), bindReason);
    beep(r.result === 'same' ? 'already' : 'ok');
    toast(r.result === 'same' ? `這條就是 ${p.name} 的手環` : `${p.name} ${r.result === 'replaced' ? '已換發新手環，舊手環失效' : '綁定完成'}`);
    if (r.result === 'bound') { // 自動跳到下一位未綁定
      const s = store.state, n = index(s), i = s.persons.findIndex((x) => x.id === p.id);
      bindTo = [...s.persons.slice(i + 1), ...s.persons.slice(0, i)].find((x) => !n.band.has(x.id))?.id || null;
    } else bindTo = null;
    bindReason = ''; REFRESH.bind(); $('#blist .sel')?.scrollIntoView({ block: 'nearest' });
  } catch (e) { beep('error'); toast(e.message, true); }
};
function whoIs(uid) {
  const ix = index(store.state), p = ix.person.get(ix.uid.get(uid));
  beep(p ? 'ok' : 'error'); toast(p ? `這條手環屬於 ${p.name}（${p.teams.map((t) => t.name).join('、')}）` : `手環 ${uid} 尚未綁定`, !p);
}

/* ---------- 隊伍牆 ---------- */
VIEWS.teams = REFRESH.teams = () => {
  if (!store.snap.teams.length) return void ($('#view').innerHTML = empty());
  const { ix, teams, events } = stats();
  $('#view').innerHTML = events.map((e) => `<section><h2>${esc(e.name)}<small>${e.full}／${e.teams} 隊到齊</small></h2><div class="wall">${teams.filter((x) => x.t.event_item === e.name).map(({ t, ps, total, done }) => `
    <article class="${done === total ? 'full' : ''}"><img src="${esc(thumb(t))}" alt="" loading="lazy" width="720" height="405"><div><h3>${esc(t.name)}<b>${done === total ? '到齊' : `${done}/${total}`}</b></h3>${bar(done, total)}
    <p>${ps.map((p) => `<span class="${ix.checkin.has(p.id) ? 'in' : ''}">${esc(p.name)}</span>`).join('')}</p></div></article>`).join('')}</div></section>`).join('');
};

/* ---------- 名單 ---------- */
VIEWS.list = () => {
  if (!store.snap.teams.length) return void ($('#view').innerHTML = empty());
  const evs = [...new Set(store.snap.teams.map((t) => t.event_item))];
  $('#view').innerHTML = `<div id="lsum"></div><div class="filters"><input type="search" id="lq" placeholder="搜尋姓名、隊名、單位" aria-label="搜尋" value="${esc(listFilter.q)}">
    <select id="le" aria-label="項目"><option value="">全部項目</option>${evs.map((e) => `<option ${e === listFilter.event ? 'selected' : ''}>${esc(e)}</option>`).join('')}</select>
    <div class="seg" role="group" aria-label="狀態">${[['todo', '未報到'], ['done', '已報到'], ['', '全部']].map(([k, n]) => `<button data-s="${k}">${n}</button>`).join('')}</div></div><div id="rows"></div>`;
  $('#lq').oninput = (e) => { listFilter.q = e.target.value; REFRESH.list(); };
  $('#le').onchange = (e) => { listFilter.event = e.target.value; e.target.blur(); REFRESH.list(); };
  $('.seg').onclick = (e) => { const b = e.target.closest('button'); if (b) { listFilter.st = b.dataset.s; b.blur(); REFRESH.list(); } };
  $('#rows').onclick = guard(async (e) => {
    const b = e.target.closest('button'); if (!b) return; b.blur();
    const ix = index(store.state), p = ix.person.get(b.dataset.p), c = ix.checkin.get(p.id);
    if (b.dataset.a === 'in') { if (await ask({ title: `${p.name} 人工報到？`, body: p.teams.map((t) => t.name).join('、') + '。請先核對本人身分。', ok: '確認報到' })) await doCheckin(() => backend.manual(p.codes[0])); }
    else { const r = await ask({ title: `取消 ${p.name} 的報到？`, body: `${hhmm(c.checked_at)} 於 ${c.station} 報到。取消會留下稽核紀錄。`, reason: ['誤刷', '本人未到場', '測試資料'], ok: '取消報到', danger: true }); if (r) { await backend.cancel(c, r); toast(`已取消 ${p.name} 的報到`); } }
  });
  REFRESH.list();
};
REFRESH.list = () => {
  if (!$('#rows')) return VIEWS.list();
  const { s, ix, done, total, events, teams } = stats(), f = listFilter, q = f.q.trim().toLowerCase();
  $('#lsum').innerHTML = `<div class="total"><b>${pct(done, total)}%</b><span>總報到率，${done}／${total} 人，${teams.filter((x) => x.done === x.total).length}／${teams.length} 隊到齊</span>${bar(done, total)}</div>
    <ul class="ev">${events.map((e) => `<li><span>${esc(e.name)}</span><b>${e.done}/${e.total}</b>${bar(e.done, e.total)}</li>`).join('')}</ul>`;
  document.querySelectorAll('.seg button').forEach((b) => b.setAttribute('aria-pressed', b.dataset.s === f.st));
  const ps = s.persons.map((p) => ix.person.get(p.id)).filter((p) => (!q || (p.name + p.teams.map((t) => t.name + t.org).join()).toLowerCase().includes(q))
    && (!f.event || p.teams.some((t) => t.event_item === f.event)) && (!f.st || (f.st === 'done') === ix.checkin.has(p.id)));
  $('#rows').innerHTML = `<p class="cnt">${ps.length} 人</p>` + (ps.map((p) => {
    const c = ix.checkin.get(p.id), t = p.teams[0];
    return `<div class="r"><img src="${esc(thumb(t))}" alt="" loading="lazy"><div><b>${esc(p.name)}</b><span>${p.teams.map((x) => esc(x.name)).join('、')}</span><small>${esc(t.event_item)}</small></div>
    <div class="s ${c ? 'in' : ''}">${c ? `${hhmm(c.checked_at)} 已報到<small>${esc(CHANNEL[c.channel])}　${esc(c.station)}${c.pending ? '　待同步' : ''}</small>` : '未報到'}</div>
    ${!c && canWork() ? `<button data-a="in" data-p="${esc(p.id)}">人工報到</button>` : c && isAdmin() ? `<button data-a="out" data-p="${esc(p.id)}" class="ghost">取消報到</button>` : ''}</div>`;
  }).join('') || `<p class="none">${f.st === 'todo' && !q ? '全員到齊' : '沒有符合的選手'}</p>`);
};

/* ---------- 設定 ---------- */
VIEWS.settings = () => {
  const s = store.settings, adm = isAdmin();
  $('#view').innerHTML = `
  <section class="card"><h2>這一站</h2><p>${esc(store.session.name)}（${ROLE[store.role]}）${store.lastSync && store.cloud ? `，最後同步 ${hhmm(store.lastSync)}` : ''}</p>
    <label>站別名稱<input id="sst" maxlength="30" value="${esc(s.station)}"></label>
    <label class="chk"><input type="checkbox" id="snd" ${s.sound ? 'checked' : ''}>報到時播放聲音</label>
    <div class="row"><button data-a="beep">試聽三種聲音</button><button data-a="logout" class="ghost">登出</button></div></section>
  ${canWork() ? `<section class="card"><h2>讀卡測試與校正</h2><p>在這一頁感應手環只會測試，不會報到。</p>
    <label>USB 讀卡機格式<select id="fmt">${Object.entries(FORMATS).map(([k, n]) => `<option value="${k}" ${k === s.format ? 'selected' : ''}>${n}</option>`).join('')}</select></label>
    <div id="test"></div>
    <label>基準 UID（同一條手環在 Android 手機讀到的值）<input id="truth" placeholder="例如 04A2B3C4D5E680" autocomplete="off"></label>
    <div class="row">${nfcSupported ? `<button data-a="nfc">${nfcOn ? '停止手機 NFC' : '啟動手機 NFC'}</button>` : ''}<button data-a="calib">比對並自動設定</button></div></section>` : ''}
  ${store.cloud && store.failed.length ? `<section class="card"><h2>同步失敗，請人工處理</h2><p>伺服器拒收下列離線報到。確認本人到場後可改用人工報到。</p><ul class="log">${store.failed.map((f) => `<li>${esc(index(store.snap).person.get(f.personId)?.name || f.personId)}　${stamp(f.body.clientTime)}<br>${esc(f.error)}</li>`).join('')}</ul><button data-a="clearfail" class="danger">都處理好了，清除</button></section>` : ''}
  ${adm ? `<section class="card"><h2>名單與匯出</h2><p>${store.snap.teams.length ? `目前 ${store.snap.teams.length} 隊、${store.snap.persons.length} 人、${store.snap.members.length} 個參賽名額` : '尚未匯入名單'}</p>
    <div class="row"><label class="btn ${store.snap.teams.length ? '' : 'primary'}">匯入名單<input type="file" id="file" accept=".json,application/json" hidden></label>
    ${store.snap.teams.length ? '<button data-a="csv">匯出 CSV</button><button data-a="qr">列印 QR 備援卡</button>' : ''}</div></section>
  ${store.cloud ? `<section class="card"><h2>操作員</h2><div id="ops"></div><form id="addop" class="row"><input name="name" required maxlength="30" placeholder="姓名或崗位" aria-label="姓名或崗位"><select name="role" aria-label="角色"><option value="staff">報到人員</option><option value="judge">裁判檢錄</option><option value="admin">管理員</option></select><button>新增</button></form></section>` : ''}
  <section class="card"><h2>稽核紀錄</h2><div id="audit"><button data-a="audit">顯示最近 200 筆</button></div></section>
  ${store.cloud ? '' : '<section class="card"><h2>清除本機資料</h2><p>刪除這台裝置上的名單、綁定與報到紀錄，無法復原。</p><button data-a="reset" class="danger">清除全部</button></section>'}` : ''}`;
  $('#sst').onchange = (e) => { if (e.target.value.trim()) { store.saveSettings({ station: e.target.value.trim() }); net(); toast('站別已更新'); } };
  $('#snd').onchange = (e) => { store.saveSettings({ sound: e.target.checked }); e.target.blur(); };
  if ($('#fmt')) { $('#fmt').onchange = (e) => { store.saveSettings({ format: e.target.value }); e.target.blur(); if (testRaw?.raw) testRaw.uid = parseReader(testRaw.raw, e.target.value); paintTest(); }; paintTest(); }
  if ($('#file')) $('#file').onchange = guard(async (e) => {
    const f = e.target.files[0]; e.target.value = ''; if (!f) return;
    let json; try { json = JSON.parse(await f.text()); } catch { throw new AppError('BAD', '這不是有效的 JSON 檔'); }
    const r = await backend.importRoster(json); toast(`已匯入 ${r.teams} 隊、${r.persons} 人`); VIEWS.settings(); warmPhotos();
  });
  if ($('#ops')) {
    paintOps();
    $('#addop').onsubmit = guard(async (e) => {
      e.preventDefault(); const f = new FormData(e.target), r = await backend.addOperator(f.get('name'), f.get('role')); e.target.reset(); paintOps();
      dlg.innerHTML = `<form method="dialog"><h2>${esc(r.name)} 的登入碼</h2><p class="code">${esc(r.code)}</p><p>只會顯示這一次，請現在抄下或截圖交給本人。</p><div class="row end"><button class="primary">我記下了</button></div></form>`; dlg.onclose = null; dlg.showModal();
    });
  }
  $('#view').onclick = guard(async (e) => {
    const b = e.target.closest('[data-a]'); if (!b || view !== 'settings') return; b.blur(); await ACT[b.dataset.a](b);
  });
};
REFRESH.settings = null; // 避免輸入到一半被重畫
const ACT = {
  beep() { unlockSound(); ['ok', 'already', 'error'].forEach((k, i) => setTimeout(() => beep(k), i * 900)); },
  logout() { backend.logout(); renderLogin(); },
  nfc: () => toggleNfc(),
  calib() {
    if (!testRaw?.raw) throw new AppError('X', '請先用 USB 讀卡機感應同一條手環');
    const r = detectFormat(testRaw.raw, $('#truth').value); if (r.ok) store.saveSettings({ format: r.format });
    if (r.ok) { $('#fmt').value = r.format; testRaw.uid = parseReader(testRaw.raw, r.format); paintTest(); } toast(r.message, !r.ok);
  },
  async clearfail() { if (await ask({ title: '清除同步失敗紀錄？', body: '請確認都已人工處理。', ok: '清除', danger: true })) { store.failed = []; net(); VIEWS.settings(); } },
  async csv() { const d = stamp(new Date().toISOString()).replace(/[-: ]/g, '').slice(0, 12); download(await backend.exportCsv(), `checkin_${d}.csv`); },
  async qr() {
    const s = store.snap, ix = index(s), cards = [];
    for (const { id } of s.persons) { const p = ix.person.get(id); cards.push(`<div>${await makeQr('NFC26:' + p.qr)}<b>${esc(p.name)}</b><span>${p.teams.map((t) => esc(t.name)).join('、')}</span></div>`); }
    const el = document.createElement('div'); el.id = 'print'; el.innerHTML = cards.join(''); document.body.append(el);
    addEventListener('afterprint', () => el.remove(), { once: true }); print();
  },
  async audit() {
    const N = { login: '登入', import: '匯入名單', bind: '綁定', replace: '換發', unbind: '停用手環', checkin: '報到', cancel: '取消報到', export: '匯出', operator_add: '新增操作員', operator_disable: '停用操作員' };
    const a = await backend.audit();
    $('#audit').innerHTML = `<ul class="log">${a.map((x) => `<li><time>${stamp(x.created_at)}</time> <b>${N[x.action] || esc(x.action)}</b> ${esc(x.target)}<br>${esc(x.operator)}${x.reason ? '，' + esc(x.reason) : ''}</li>`).join('') || '<li>沒有紀錄</li>'}</ul>`;
  },
  async opoff(b) { if (await ask({ title: `停用 ${b.dataset.n}？`, body: '停用後該登入碼立即失效。', ok: '停用', danger: true })) { await backend.disableOperator(b.dataset.id); paintOps(); } },
  async reset() { if (await ask({ title: '清除這台裝置的全部資料？', body: '名單、綁定、報到紀錄都會刪除，無法復原。建議先匯出 CSV。', ok: '全部清除', danger: true })) { backend.reset(); VIEWS.settings(); toast('已清除'); } },
};
const paintOps = guard(async () => { const o = await backend.operators(); if ($('#ops')) $('#ops').innerHTML = o.filter((x) => x.active).map((x) => `<p class="op"><b>${esc(x.name)}</b><span>${ROLE[x.role]}</span><button class="ghost" data-a="opoff" data-id="${x.id}" data-n="${esc(x.name)}">停用</button></p>`).join('') || '<p>還沒有其他操作員</p>'; });
function paintTest() {
  const el = $('#test'); if (!el) return;
  if (!testRaw) return void (el.innerHTML = '<p class="tbox">等待感應</p>');
  const { raw, uid, channel } = testRaw; beep(uid ? 'ok' : 'error');
  if (channel === 'android' && $('#truth')) $('#truth').value = uid;
  el.innerHTML = `<p class="tbox ${uid ? 'ok' : 'bad'}">${CHANNEL[channel]}${raw ? `<br>原始輸出 <code>${esc(raw)}</code>` : ''}<br>${uid ? `UID <code>${uid}</code>（${uid.length / 2} bytes）` : '不符合所選格式'}</p>`;
}

/* ---------- 啟動 ---------- */
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
addEventListener('pointerdown', () => { if (store.session) unlockSound(); }, { once: true });
if (store.session) { if (store.role === 'judge') view = 'teams'; renderShell(); backend.refresh(true).catch(() => {}); backend.flush().catch(() => {}); } else renderLogin();
