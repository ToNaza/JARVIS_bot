// Одноразовая настройка: открыть в браузере  https://ВАШ-ДОМЕН/api/setup?key=SETUP_KEY
// Регистрирует вебхук, команды и кнопку меню (Web App).
const TOKEN = process.env.BOT_TOKEN;
const tg = (method, body) =>
  fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }).then((r) => r.json());

module.exports = async (req, res) => {
  if (!process.env.SETUP_KEY || req.query.key !== process.env.SETUP_KEY) return res.status(403).send('forbidden');
  if (!TOKEN) return res.status(500).json({ error: 'BOT_TOKEN не задан в переменных окружения Vercel' });

  const base = (process.env.WEBAPP_URL || `https://${req.headers.host}`).replace(/\/$/, '');
  const out = {};
  out.webhook = await tg('setWebhook', {
    url: `${base}/api/webhook`,
    secret_token: process.env.WEBHOOK_SECRET || undefined,
    allowed_updates: ['message', 'callback_query', 'inline_query', 'chosen_inline_result'],
    drop_pending_updates: true,
  });
  out.commands = await tg('setMyCommands', {
    commands: [
      { command: 'app', description: 'Открыть помощника' },
      { command: 'rate', description: 'Курс валют: /rate 100 usd uah' },
      { command: 'dl', description: 'Скачать видео по ссылке' },
      { command: 'mp3', description: 'Скачать аудио по ссылке' },
      { command: 'help', description: 'Помощь' },
    ],
  });
  out.menu = await tg('setChatMenuButton', { menu_button: { type: 'web_app', text: 'Помощник', web_app: { url: base } } });
  out.webhookInfo = await tg('getWebhookInfo', {});
  res.status(200).json({ base, ...out });
};
