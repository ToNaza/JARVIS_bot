import { $, store } from './common.js';

const MAIN = ['USD', 'EUR', 'UAH', 'RUB', 'BYN'];
const FLAG = { USD: '🇺🇸', EUR: '🇪🇺', UAH: '🇺🇦', RUB: '🇷🇺', BYN: '🇧🇾' };

let data = null;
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
  $('#rateInfo').textContent = `1 ${to} = ${fmtRate(1 / r)} ${from} · Курс справочный${data.updated ? ', обновлён: ' + data.updated : ''}`;
  store('from', from); store('to', to);
}

export async function initCurrency() {
  try {
    const r = await fetch('/api/rates');
    if (!r.ok) throw new Error();
    data = await r.json();
  } catch {
    $('#rate').textContent = 'Не удалось загрузить курсы';
    $('#rateInfo').textContent = 'Проверьте интернет и откройте приложение заново.';
    return;
  }
  buildOptions($('#fromCur'), data.rates[store('from')] ? store('from') : 'USD');
  buildOptions($('#toCur'), data.rates[store('to')] ? store('to') : 'UAH');

  $('#fromVal').addEventListener('input', () => { last = 'from'; recalc(); });
  $('#toVal').addEventListener('input', () => { last = 'to'; recalc(); });
  $('#fromCur').addEventListener('change', recalc);
  $('#toCur').addEventListener('change', recalc);
  $('#swap').addEventListener('click', () => {
    const a = $('#fromCur').value; $('#fromCur').value = $('#toCur').value; $('#toCur').value = a;
    last = 'from'; recalc();
  });
  recalc();
}
