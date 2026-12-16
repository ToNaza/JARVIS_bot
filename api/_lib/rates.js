// Курсы валют.
//  • База (все валюты): open.er-api.com, запасной jsdelivr currency-api. Обновляются раз в сутки.
//  • UAH (и EUR относительно UAH): Monobank, почти живой курс (у них кэш до 5 минут).
//    Берём середину между «покупка» и «продажа». Если Monobank недоступен — остаются суточные данные.
const MAIN = ['USD', 'EUR', 'UAH', 'RUB', 'BYN'];

const BASE_TTL = 30 * 60 * 1000;   // суточный источник не дёргаем чаще
const BASE_TTL_FRESH = 10 * 60 * 1000;
const MONO_TTL = 60 * 1000;        // лимит Monobank: 1 запрос в минуту
const MONO_TTL_FRESH = 30 * 1000;  // кнопка «Обновить» / команды бота
const MONO_KEEP = 6 * 60 * 60 * 1000; // сколько хранить последнее удачное значение Monobank

let base = null;      // { v: { rates, updated }, t }
let mono = null;      // { usdUah, eurUah, t }
let baseTry = 0;
let monoTry = 0;
let baseJob = null;
let monoJob = null;

async function fetchJson(url, ms = 4000) {
  const r = await fetch(url, { signal: AbortSignal.timeout(ms), headers: { accept: 'application/json' } });
  if (!r.ok) throw new Error(`${url} -> ${r.status}`);
  return r.json();
}

async function fromErApi() {
  const j = await fetchJson('https://open.er-api.com/v6/latest/USD');
  if (j.result !== 'success') throw new Error('er-api');
  return { rates: j.rates, updated: (j.time_last_update_utc || '').slice(0, 16) };
}

async function fromFawaz() {
  const j = await fetchJson('https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/usd.json');
  const rates = { USD: 1 };
  for (const [k, v] of Object.entries(j.usd || {})) rates[k.toUpperCase()] = v;
  return { rates, updated: j.date || '' };
}

function parseMono(arr) {
  if (!Array.isArray(arr)) throw new Error('monobank: unexpected format');
  const pick = (code) => {
    const x = arr.find((i) => i.currencyCodeA === code && i.currencyCodeB === 980);
    if (!x) return null;
    const v = x.rateBuy && x.rateSell ? (x.rateBuy + x.rateSell) / 2 : x.rateCross;
    return v > 0 ? v : null;
  };
  const usdUah = pick(840);
  if (!usdUah) throw new Error('monobank: no USD/UAH');
  return { usdUah, eurUah: pick(978) };
}

function refreshBase() {
  if (baseJob) return baseJob;
  baseTry = Date.now();
  baseJob = (async () => {
    for (const src of [fromErApi, fromFawaz]) {
      try {
        const v = await src();
        if (v.rates && v.rates.UAH) { base = { v, t: Date.now() }; return; }
      } catch { /* следующий источник */ }
    }
  })().finally(() => { baseJob = null; });
  return baseJob;
}

function refreshMono() {
  if (monoJob) return monoJob;
  monoTry = Date.now();
  monoJob = (async () => {
    try {
      const m = parseMono(await fetchJson('https://api.monobank.ua/bank/currency'));
      mono = { ...m, t: Date.now() };
    } catch { /* оставляем прошлое значение */ }
  })().finally(() => { monoJob = null; });
  return monoJob;
}

function compose() {
  const rates = { ...base.v.rates };
  let live = false;
  let ts = base.t;
  if (mono && Date.now() - mono.t < MONO_KEEP) {
    const refUah = rates.UAH;
    // защита от мусорных данных: Monobank не должен отличаться от базы больше чем на 15%
    if (!refUah || Math.abs(mono.usdUah / refUah - 1) < 0.15) {
      rates.UAH = mono.usdUah;
      if (mono.eurUah) {
        const eur = mono.usdUah / mono.eurUah; // EUR за 1 USD
        if (!rates.EUR || Math.abs(eur / rates.EUR - 1) < 0.1) rates.EUR = eur;
      }
      live = true;
      ts = mono.t;
    }
  }
  return { base: 'USD', rates, ts, live, updated: base.v.updated };
}

// fresh = true: пользователь явно просит обновить (кнопка / команда бота)
async function getRates({ fresh = false } = {}) {
  const now = Date.now();
  const jobs = [];
  if (!base || now - baseTry > (fresh ? BASE_TTL_FRESH : BASE_TTL)) jobs.push(refreshBase());
  if (!mono || now - monoTry > (fresh ? MONO_TTL_FRESH : MONO_TTL)) jobs.push(refreshMono());
  if (jobs.length) await Promise.all(jobs);
  if (!base) throw new Error('rates unavailable');
  return compose();
}

/* ---------- разбор текста "100 usd uah" ---------- */
const ALIAS = {
  '$': 'USD', usd: 'USD', доллар: 'USD', доллара: 'USD', долларов: 'USD', долл: 'USD', дол: 'USD', бакс: 'USD', баксов: 'USD',
  '€': 'EUR', eur: 'EUR', евро: 'EUR',
  '₴': 'UAH', uah: 'UAH', грн: 'UAH', гривна: 'UAH', гривны: 'UAH', гривен: 'UAH', гривня: 'UAH', гривні: 'UAH', гривень: 'UAH',
  '₽': 'RUB', rub: 'RUB', руб: 'RUB', рубль: 'RUB', рубля: 'RUB', рублей: 'RUB',
  byn: 'BYN', бр: 'BYN',
};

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

// Подпись под ответом бота: время и откуда курс
function stamp(data) {
  let time = '';
  for (const tz of ['Europe/Kyiv', 'Europe/Kiev']) {
    try { time = new Date(data.ts).toLocaleTimeString('uk-UA', { hour: '2-digit', minute: '2-digit', timeZone: tz }); break; } catch { /* другой вариант названия */ }
  }
  return `🕒 ${time}${time ? ' (Киев)' : ''} · ${data.live ? 'UAH и EUR по Monobank, остальные суточные' : 'курсы обновляются раз в сутки'}`;
}

module.exports = { getRates, parseConvert, buildResults, stamp, MAIN };
