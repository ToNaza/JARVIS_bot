// Вебхук бота (Vercel). Валюты считает сам, загрузки передаёт на Python-сервер.
const { getRates, buildResults, stamp } = require('./_lib/rates');

const TOKEN = process.env.BOT_TOKEN;
const URL_RE = /https?:\/\/[^\s<>"]+/i;

const tg = (method, body) =>
  fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }).then((r) => r.json()).catch(() => ({ ok: false }));

let me = null;
async function getMe() {
  if (!me) { const r = await tg('getMe', {}); me = r.result || { username: '' }; }
  return me;
}
const webAppUrl = () => (process.env.WEBAPP_URL || `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`).replace(/\/$/, '');

async function sendJob(job) {
  const base = (process.env.BACKEND_URL || '').replace(/\/$/, '');
  if (!base) return false;
  try {
    const r = await fetch(base + '/bot/job', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-backend-secret': process.env.BACKEND_SECRET || '' },
      body: JSON.stringify(job),
      signal: AbortSignal.timeout(25000),
    });
    return r.ok;
  } catch { return false; }
}

const HELP = [
  '👋 Я бот-помощник.',
  '',
  '💱 Валюты: /rate 100 usd uah  (или просто напишите «100 usd uah» в личке)',
  '⬇️ Видео: /dl ссылка   🎵 Аудио: /mp3 ссылка',
  '   (можно ответить командой на сообщение со ссылкой)',
  '',
  '🔎 В любом чате: @' + '{bot} 100 usd uah  или  @{bot} ссылка',
  '🚀 Конвертер файлов — в приложении (кнопка ниже).',
].join('\n');

async function reply(chatId, text, extra = {}) {
  return tg('sendMessage', { chat_id: chatId, text, link_preview_options: { is_disabled: true }, ...extra });
}

async function handleRate(chatId, replyTo, text) {
  let data;
  try { data = await getRates({ fresh: true }); } catch { return reply(chatId, '⚠️ Не удалось получить курсы, попробуйте позже.', { reply_to_message_id: replyTo }); }
  const res = buildResults(text, data.rates);
  if (!res) return reply(chatId, 'Пример: /rate 100 usd uah\nДоступны: usd, eur, uah, rub, byn и другие коды валют.', { reply_to_message_id: replyTo });
  return reply(chatId, res.map((r) => r.text).join('\n\n') + '\n\n' + stamp(data), { reply_to_message_id: replyTo });
}

async function handleMessage(msg) {
  const chat = msg.chat;
  const text = msg.text || msg.caption || '';
  const isPrivate = chat.type === 'private';
  const botName = (await getMe()).username || '';

  const m = text.match(/^\/(\w+)(?:@(\w+))?(?:\s+([\s\S]*))?$/);
  if (m) {
    const [, cmd, target, args = ''] = m;
    if (target && target.toLowerCase() !== botName.toLowerCase()) return; // команда для другого бота
    const c = cmd.toLowerCase();

    if (['start', 'help', 'app'].includes(c)) {
      const extra = isPrivate ? { reply_markup: { inline_keyboard: [[{ text: '🚀 Открыть помощника', web_app: { url: webAppUrl() } }]] } } : {};
      return reply(chat.id, HELP.replace(/\{bot\}/g, botName), extra);
    }
    if (['rate', 'rates', 'convert', 'c', 'cur'].includes(c)) return handleRate(chat.id, msg.message_id, args);

    if (['dl', 'download', 'video', 'mp3', 'audio', 'music'].includes(c)) {
      const kind = ['mp3', 'audio', 'music'].includes(c) ? 'audio' : 'video';
      const src = args + ' ' + ((msg.reply_to_message && (msg.reply_to_message.text || msg.reply_to_message.caption)) || '');
      const url = (src.match(URL_RE) || [])[0];
      if (!url) return reply(chat.id, 'Пришлите ссылку: /dl https://…  (или ответьте командой на сообщение со ссылкой)', { reply_to_message_id: msg.message_id });
      const ok = await sendJob({ url, kind, chat_id: chat.id, reply_to: msg.message_id, user_id: msg.from.id });
      if (!ok) return reply(chat.id, '⚠️ Сервер загрузок не ответил. Если он «спит» на бесплатном хостинге — повторите через минуту.', { reply_to_message_id: msg.message_id });
      return;
    }
    return;
  }

  if (!isPrivate) return; // в группах реагируем только на команды

  // В личке: ссылка -> кнопки «Видео / Аудио»
  const url = (text.match(URL_RE) || [])[0];
  if (url) {
    return reply(chat.id, 'Что скачать?', {
      reply_to_message_id: msg.message_id,
      reply_markup: { inline_keyboard: [[{ text: '🎬 Видео', callback_data: 'dl:video' }, { text: '🎵 Аудио (mp3)', callback_data: 'dl:audio' }]] },
    });
  }
  // В личке: "100 usd uah" без команды
  if (text.length <= 40 && /\d/.test(text)) {
    try {
      const data = await getRates({ fresh: true });
      const res = buildResults(text, data.rates);
      if (res) return reply(chat.id, res.map((r) => r.text).join('\n\n') + '\n\n' + stamp(data), { reply_to_message_id: msg.message_id });
    } catch { /* ignore */ }
  }
}

async function handleCallback(cq) {
  const m = cq.message;
  const orig = m && m.reply_to_message;
  const url = orig && ((orig.text || orig.caption || '').match(URL_RE) || [])[0];
  if (!url) return tg('answerCallbackQuery', { callback_query_id: cq.id, text: 'Не вижу ссылку — отправьте её ещё раз.', show_alert: true });
  const kind = cq.data === 'dl:audio' ? 'audio' : 'video';
  await tg('answerCallbackQuery', { callback_query_id: cq.id, text: 'Запускаю…' });
  await tg('deleteMessage', { chat_id: m.chat.id, message_id: m.message_id });
  const ok = await sendJob({ url, kind, chat_id: m.chat.id, reply_to: orig.message_id, user_id: cq.from.id });
  if (!ok) await reply(m.chat.id, '⚠️ Сервер загрузок не ответил, повторите через минуту.');
}

const hint = (id, title, description) => ({
  type: 'article', id: 'hint_' + id, title, description,
  input_message_content: { message_text: title },
});

async function handleInline(q) {
  const query = (q.query || '').trim();

  if (!query) {
    return tg('answerInlineQuery', {
      inline_query_id: q.id, cache_time: 5, is_personal: true,
      results: [
        hint('1', '💱 Курс: например 100 usd uah', 'Допишите сумму и валюты'),
        hint('2', '⬇️ Скачать: вставьте ссылку', 'YouTube, TikTok, X, SoundCloud…'),
      ],
    });
  }

  const url = (query.match(URL_RE) || [])[0];
  if (url) {
    const me2 = await getMe();
    const id = Date.now().toString(36);
    const kb = { inline_keyboard: [[{ text: '🤖 Открыть бота', url: `https://t.me/${me2.username}` }]] };
    const mk = (rid, title, what) => ({
      type: 'article', id: rid, title, description: url.slice(0, 90), reply_markup: kb,
      input_message_content: { message_text: `⏳ Скачиваю ${what}…\n${url}`, link_preview_options: { is_disabled: true } },
    });
    return tg('answerInlineQuery', {
      inline_query_id: q.id, cache_time: 0, is_personal: true,
      results: [mk('dlv_' + id, '🎬 Скачать видео', 'видео'), mk('dla_' + id, '🎵 Скачать аудио (mp3)', 'аудио')],
    });
  }

  let results = [];
  let cache = 20;
  try {
    const data = await getRates();
    const res = buildResults(query, data.rates) || [];
    results = res.map((r, i) => ({
      type: 'article', id: 'c' + i, title: r.title, description: r.description,
      input_message_content: { message_text: r.text + '\n\n' + stamp(data) },
    }));
    if (!results.length) { results = [hint('n', 'Не понял запрос', 'Пример: 100 usd uah  или  50 евро в грн')]; cache = 5; }
  } catch {
    results = [hint('e', 'Курсы временно недоступны', 'Попробуйте ещё раз через минуту')];
    cache = 0;
  }
  return tg('answerInlineQuery', { inline_query_id: q.id, results, cache_time: cache, is_personal: false });
}

async function handleChosen(r) {
  if (!/^dl[va]_/.test(r.result_id || '')) return;
  const url = ((r.query || '').match(URL_RE) || [])[0];
  if (!url || !r.inline_message_id) return;
  await sendJob({ url, kind: r.result_id[2] === 'a' ? 'audio' : 'video', inline_message_id: r.inline_message_id, user_id: r.from.id });
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(200).send('ok');
  if (process.env.WEBHOOK_SECRET && req.headers['x-telegram-bot-api-secret-token'] !== process.env.WEBHOOK_SECRET) {
    return res.status(401).send('unauthorized');
  }
  const u = req.body || {};
  try {
    if (u.message) await handleMessage(u.message);
    else if (u.callback_query) await handleCallback(u.callback_query);
    else if (u.inline_query) await handleInline(u.inline_query);
    else if (u.chosen_inline_result) await handleChosen(u.chosen_inline_result);
  } catch (e) {
    console.error('webhook error:', String(e && e.message).replace(TOKEN || '@@', '***'));
  }
  res.status(200).send('ok'); // всегда 200, иначе Telegram будет слать апдейт повторно
};
