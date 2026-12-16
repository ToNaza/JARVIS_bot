// Общая логика валют: курсы, разбор текста "100 usd uah", форматирование.
let cache = null;
const TTL = 60 * 60 * 1000;
const MAIN = ['USD', 'EUR', 'UAH', 'RUB', 'BYN'];

async function fromErApi() {
  const r = await fetch('https://open.er-api.com/v6/latest/USD', { signal: AbortSignal.timeout(8000) });
  const j = await r.json();
  if (j.result !== 'success') throw new Error('er-api');
  return { base: 'USD', rates: j.rates, updated: (j.time_last_update_utc || '').slice(0, 16) };
}

async function fromFawaz() {
  const r = await fetch('https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/usd.json', { signal: AbortSignal.timeout(8000) });
  const j = await r.json();
  const rates = {};
  for (const [k, v] of Object.entries(j.usd || {})) rates[k.toUpperCase()] = v;
  rates.USD = 1;
  return { base: 'USD', rates, updated: j.date || '' };
}

async function getRates() {
  if (cache && Date.now() - cache.t < TTL) return cache.v;
  let v = null;
  for (const src of [fromErApi, fromFawaz]) {
    try { v = await src(); if (v && v.rates && v.rates.UAH) break; } catch { v = null; }
  }
  if (!v) {
    if (cache) return cache.v; // отдаём устаревшие, лучше чем ничего
    throw new Error('rates unavailable');
  }
  cache = { t: Date.now(), v };
  return v;
}

const ALIAS = {
  '$': 'USD', usd: 'USD', доллар: 'USD', доллара: 'USD', долларов: 'USD', долл: 'USD', дол: 'USD', бакс: 'USD', баксов: 'USD',
  '€': 'EUR', eur: 'EUR', евро: 'EUR',
  '₴': 'UAH', uah: 'UAH', грн: 'UAH', гривна: 'UAH', гривны: 'UAH', гривен: 'UAH', гривня: 'UAH', гривні: 'UAH', гривень: 'UAH',
  '₽': 'RUB', rub: 'RUB', руб: 'RUB', рубль: 'RUB', рубля: 'RUB', рублей: 'RUB',
  byn: 'BYN', бр: 'BYN',
};

// "100 usd uah" | "100$ в грн" | "50 бел руб в евро" -> { amount, codes, hasAmount }
function parseConvert(text, rates) {
  let t = String(text || '').toLowerCase().replace(/бел(?:орусск\S*|\.)?\s*руб\S*/g, ' byn ');
  t = t.replace(/([$€₴₽])/g, ' $1 ');
  const m = t.match(/\d+(?:[.,]\d+)?/);
  let amount = 1;
  if (m) { amount = parseFloat(m[0].replace(',', '.')); t = t.replace(m[0], ' '); }
  const codes = [];
  for (const tok of t.split(/[\s,;/]+/)) {
    if (!tok) continue;
    const c = ALIAS[tok] || (/^[a-z]{3}$/.test(tok) ? tok.toUpperCase() : null);
    if (c && rates[c]) codes.push(c);
  }
  if (!codes.length) return null;
  return { amount, codes, hasAmount: !!m };
}

const convert = (amount, from, to, rates) => (amount * rates[to]) / rates[from];

function fmt(n) {
  const abs = Math.abs(n);
  const o = abs >= 1 || abs === 0 ? { minimumFractionDigits: 2, maximumFractionDigits: 2 } : { maximumSignificantDigits: 4 };
  return n.toLocaleString('ru-RU', o);
}
function fmtRate(n) {
  const abs = Math.abs(n);
  const o = abs >= 100 ? { minimumFractionDigits: 2, maximumFractionDigits: 2 }
    : abs >= 1 ? { minimumFractionDigits: 2, maximumFractionDigits: 4 } : { maximumSignificantDigits: 4 };
  return n.toLocaleString('ru-RU', o);
}

// Готовые строки-результаты для бота
function buildResults(text, rates) {
  const p = parseConvert(text, rates);
  if (!p) return null;
  const from = p.codes[0];
  let targets = p.codes.slice(1).filter((c) => c !== from);
  if (!targets.length) targets = MAIN.filter((c) => c !== from && rates[c]);
  const amountStr = p.amount.toLocaleString('ru-RU', { maximumFractionDigits: 6 });
  return targets.slice(0, 8).map((to) => {
    const r = convert(1, from, to, rates);
    const res = convert(p.amount, from, to, rates);
    return {
      title: `${amountStr} ${from} = ${fmt(res)} ${to}`,
      description: `1 ${from} = ${fmtRate(r)} ${to}`,
      text: `💱 ${amountStr} ${from} = ${fmt(res)} ${to}\n1 ${from} = ${fmtRate(r)} ${to}`,
    };
  });
}

module.exports = { getRates, parseConvert, buildResults, MAIN };
