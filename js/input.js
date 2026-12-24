// 輸入通道：USB 讀卡機（鍵盤模擬）、Android Web NFC、相機 QR、聲音
import { normalizeUid } from './core.js';

/* USB：全頁監聽，不需要點輸入框。用 e.code 讀實體按鍵，中文輸入法開著也不受影響 */
export function listenReader(onRaw) {
  let buf = '', last = 0, timer;
  const done = () => { clearTimeout(timer); const s = buf; buf = ''; if (s.replace(/[:\-]/g, '').length >= 8) { onRaw(s); return true; } return false; };
  addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey || e.target.closest?.('input:not([type=checkbox]),textarea,select')) return;
    const t = performance.now();
    if (t - last > 120) buf = ''; // 人手打字比讀卡機慢，間隔過長就重來
    if (e.key === 'Enter' || e.key === 'Tab') { if (buf && done()) { e.preventDefault(); e.stopPropagation(); } return; }
    const m = /^(?:Digit|Numpad)(\d)$|^Key([A-F])$/.exec(e.code);
    const ch = m ? m[1] || m[2] : e.code === 'Minus' ? '-' : e.code === 'Semicolon' ? ':' : /^[0-9a-fA-F]$/.test(e.key) ? e.key.toUpperCase() : '';
    if (!ch) return;
    buf += ch; last = t;
    clearTimeout(timer); timer = setTimeout(done, 180); // 有些讀卡機不送 Enter
  }, true);
}

/* Android Chrome Web NFC */
export const nfcSupported = 'NDEFReader' in window;
let nfcAbort;
export async function startNfc(onUid, onError) {
  stopNfc();
  const ctl = nfcAbort = new AbortController();
  const reader = new window.NDEFReader();
  reader.onreading = (e) => { const uid = normalizeUid(e.serialNumber); uid ? onUid(uid) : onError('讀不到這條手環的 UID，請改用 USB 讀卡機或人工報到'); };
  reader.onreadingerror = () => onError('手環讀取失敗，請貼近手機背面再試一次');
  await reader.scan({ signal: ctl.signal });
}
export function stopNfc() { nfcAbort?.abort(); nfcAbort = null; }

/* 相機 QR */
let stream, scanning = false;
function loadScript(src) {
  return new Promise((ok, no) => { const s = document.createElement('script'); s.src = src; s.onload = ok; s.onerror = no; document.head.append(s); });
}
export async function startQr(video, onText) {
  if (!window.jsQR) await loadScript('vendor/jsQR.js');
  stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
  if (!video.isConnected) return stopQr();
  video.srcObject = stream; await video.play(); scanning = true;
  const cv = document.createElement('canvas'), cx = cv.getContext('2d', { willReadFrequently: true });
  const tick = () => {
    if (!scanning) return;
    if (video.videoWidth) {
      const k = Math.min(1, 640 / video.videoWidth);
      cv.width = video.videoWidth * k; cv.height = video.videoHeight * k;
      cx.drawImage(video, 0, 0, cv.width, cv.height);
      const r = window.jsQR(cx.getImageData(0, 0, cv.width, cv.height).data, cv.width, cv.height);
      if (r?.data) onText(r.data);
    }
    setTimeout(tick, 150);
  };
  tick();
}
export function stopQr() { scanning = false; stream?.getTracks().forEach((t) => t.stop()); stream = null; }
export async function makeQr(text) {
  if (!window.qrcode) await loadScript('vendor/qrcode.js');
  const q = window.qrcode(0, 'M'); q.addData(text); q.make();
  return q.createSvgTag({ cellSize: 4, margin: 4, scalable: true });
}

/* 三種可分辨的聲音 */
let ac;
export function unlockSound() { ac ||= new (window.AudioContext || window.webkitAudioContext)(); ac.resume(); }
export function beep(kind) {
  if (!ac) return;
  const notes = { ok: [[880, 0, .12], [1320, .13, .22]], already: [[600, 0, .16], [600, .24, .16]], error: [[190, 0, .5]] }[kind];
  for (const [f, at, len] of notes) {
    const o = ac.createOscillator(), g = ac.createGain(), t = ac.currentTime + at;
    o.type = kind === 'error' ? 'square' : 'sine'; o.frequency.value = f;
    g.gain.setValueAtTime(.3, t); g.gain.exponentialRampToValueAtTime(.001, t + len);
    o.connect(g).connect(ac.destination); o.start(t); o.stop(t + len);
  }
  navigator.vibrate?.({ ok: 80, already: [60, 60, 60], error: 400 }[kind]);
}
