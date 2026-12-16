import { $, store } from './common.js';

const MAIN = ['USD', 'EUR', 'UAH', 'RUB', 'BYN'];
const FLAG = { USD: '🇺🇸', EUR: '🇪🇺', UAH: '🇺🇦', RUB: '🇷🇺', BYN: '🇧🇾' };
const AUTO_MS = 5 * 60 * 1000; // автообновление, пока приложение открыто

let data = null;
let ready = false;
let loading = false;
let last = 'from'; // какое поле редактировали последним

const parseNum = (s) => parseFloat(String(s).replace(/\s/g, '').replace(',', '.'));
function fmtAmount(n) {
  if (!isFinite(n)) return '';
  const abs = Math.abs(n);
  const opts = abs >= 1 || abs === 0 ? { maximumFractionDigits: 2, useGrouping: false } : { maximumSignificantDigits: 4, useGrouping: false };
  return n.toLocaleString('ru-RU', opts);
}
function fmtRate(n) {
  const abs = Math.abs(n);
  const opts = abs >= 100 ? { minimumFractionDigits: 2, maximumFractionDigits: 2 }
    : abs >= 1 ? { minimumFractionDigits: 2, maximumFractionDigits: 4 } : { maximumSignificantDigits: 4 };
  return n.toLocaleString('ru-RU', opts);
}
const hhmm = (ts) => new Date(ts).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });

function buildOptions(select, selected) {
  let names;
  try { names = new Intl.DisplayNames(['ru'], { type: 'currency' }); } catch { names = null; }
  const supported = Intl.supportedValuesOf ? new Set(Intl.supportedValuesOf('currency')) : null;
  const label = (c) => {
    let n = '';
    try { n = names ? names.of(c) : ''; } catch { n = ''; }
    n = n ? n.charAt(0).toUpperCase() + n.slice(1) : '';
    return `${FLAG[c] || ''} ${c}${n ? ' · ' + n : ''}`.trim();
  };
  const all = Object.keys(data.rates).filter((c) => !supported || supported.has(c)).sort();
  const main = MAIN.filter((c) => data.rates[c]);
  const rest = all.filter((c) => !main.includes(c));
  const group = (title, list) => `<optgroup label="${title}">${list.map((c) => `<option value="${c}">${label(c)}</option>`).join('')}</optgroup>`;
  select.innerHTML = group('Основные', main) + group('Все валюты', rest);
  select.value = selected;
}

function rate(from, to) { return data.rates[to] / data.rates[from]; }

function recalc() {
  if (!data) return;
  const from = $('#fromCur').value;
  const to = $('#toCur').value;
  const r = rate(from, to);
  if (last === 'from') {
    const v = parseNum($('#fromVal').value);
    $('#toVal').value = isNaN(v) ? '' : fmtAmount(v * r);
  } else {
    const v = parseNum($('#toVal').value);
    $('#fromVal').value = isNaN(v) ? '' : fmtAmount(v / r);
  }
  $('#rate').textContent = `1 ${from} = ${fmtRate(r)} ${to}`;
  const src = data.live ? 'UAH и EUR — Monobank (середина покупки/продажи), остальные — суточные' : 'курсы обновляются раз в сутки';
  $('#rateInfo').textContent = `1 ${to} = ${fmtRate(1 / r)} ${from} · обновлено ${hhmm(data.fetchedAt)} · ${src}`;
  store('from', from); store('to', to);
}

async function load(fresh) {
  if (loading) return;
  loading = true;
  const btn = $('#refresh');
  btn.disabled = true;
  btn.textContent = '⏳ Обновляю…';
  try {
    const r = await fetch('/api/rates' + (fresh ? '?fresh=1&_=' + Date.now() : ''), { cache: 'no-store' });
    if (!r.ok) throw new Error();
    const d = await r.json();
    d.fetchedAt = Date.now();
    data = d;
    if (!ready) {
      buildOptions($('#fromCur'), data.rates[store('from')] ? store('from') : 'USD');
      buildOptions($('#toCur'), data.rates[store('to')] ? store('to') : 'UAH');
      ready = true;
    }
    recalc();
  } catch {
    if (!data) {
      $('#rate').textContent = 'Не удалось загрузить курсы';
      $('#rateInfo').textContent = 'Нажмите «Обновить» или проверьте интернет.';
    } else {
      $('#rateInfo').textContent = 'Не удалось обновить — показаны прежние курсы (' + hhmm(data.fetchedAt) + ').';
    }
  } finally {
    loading = false;
    btn.disabled = false;
    btn.textContent = '🔄 Обновить';
  }
}

export function initCurrency() {
  $('#fromVal').addEventListener('input', () => { last = 'from'; recalc(); });
  $('#toVal').addEventListener('input', () => { last = 'to'; recalc(); });
  $('#fromCur').addEventListener('change', recalc);
  $('#toCur').addEventListener('change', recalc);
  $('#swap').addEventListener('click', () => {
    const a = $('#fromCur').value; $('#fromCur').value = $('#toCur').value; $('#toCur').value = a;
    last = 'from'; recalc();
  });
  $('#refresh').addEventListener('click', () => load(true));

  // автообновление: по таймеру и при возврате в приложение
  setInterval(() => { if (!document.hidden) load(false); }, AUTO_MS);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && data && Date.now() - data.fetchedAt > 2 * 60 * 1000) load(false);
  });

  load(false);
}
