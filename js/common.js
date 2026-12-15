export const tg = window.Telegram && window.Telegram.WebApp;
export const $ = (sel, root = document) => root.querySelector(sel);
export const BACKEND = ((window.APP_CONFIG && window.APP_CONFIG.BACKEND_URL) || '').replace(/\/$/, '');
export const hasBackend = !!BACKEND;
export const inTelegram = !!(tg && tg.initData);

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function store(key, val) {
  try {
    if (val === undefined) return localStorage.getItem('tgh_' + key);
    localStorage.setItem('tgh_' + key, val);
  } catch { /* storage may be blocked */ }
  return null;
}

let toastTimer;
export function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), 3500);
}

export function fmtSize(b) {
  if (b < 1024) return b + ' Б';
  if (b < 1024 ** 2) return (b / 1024).toFixed(0) + ' КБ';
  if (b < 1024 ** 3) return (b / 1024 ** 2).toFixed(1) + ' МБ';
  return (b / 1024 ** 3).toFixed(2) + ' ГБ';
}

// Запрос к серверу-загрузчику (Python). initData подтверждает, что запрос пришёл из Telegram.
export async function api(path, { method = 'GET', json, form } = {}) {
  if (!hasBackend) throw new Error('Сервер загрузок не настроен (BACKEND_URL, см. README).');
  const headers = { 'X-Telegram-Init-Data': (tg && tg.initData) || '' };
  let body;
  if (json) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
  if (form) body = form;
  let r;
  try { r = await fetch(BACKEND + path, { method, headers, body }); }
  catch { throw new Error('Сервер не отвечает. Если он на бесплатном хостинге — подождите минуту и повторите.'); }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(typeof data.detail === 'string' ? data.detail : 'Ошибка ' + r.status);
  return data;
}
