import { $, api, esc, hasBackend, sleep, tg } from './common.js';

let kind = 'video';

const VIDEO_Q = [['360', '360p'], ['480', '480p'], ['720', '720p (рекомендуется)'], ['1080', '1080p'], ['best', 'Максимум']];
const AUDIO_Q = [['mp3', 'MP3'], ['m4a', 'M4A (AAC)']];

function fillQuality() {
  const list = kind === 'video' ? VIDEO_Q : AUDIO_Q;
  $('#dlQuality').innerHTML = list.map(([v, t]) => `<option value="${v}" ${v === '720' || v === 'mp3' ? 'selected' : ''}>${t}</option>`).join('');
}

function setStatus(html, cls = '') {
  const el = $('#dlStatus');
  el.hidden = !html;
  el.className = 'status ' + cls;
  el.innerHTML = html || '';
}

const label = (j) => ({
  queued: 'В очереди…',
  downloading: `Скачиваю…${j.progress ? ' ' + j.progress + '%' : ''}`,
  sending: 'Отправляю в чат…',
}[j.status] || 'Работаю…');

async function poll(id) {
  for (let i = 0; i < 900; i++) { // ~30 минут
    const j = await api('/api/job/' + id);
    if (j.status === 'error') throw new Error(j.error || 'Не удалось скачать');
    if (j.status === 'done') return j;
    setStatus(`<div><span class="spin"></span>${esc(label(j))}</div>`);
    await sleep(2000);
  }
  throw new Error('Слишком долго. Проверьте чат с ботом — файл мог прийти.');
}

async function go() {
  const url = $('#dlUrl').value.trim();
  if (!/^https?:\/\/\S+$/i.test(url)) return setStatus('Вставьте ссылку, которая начинается с https://', 'err');
  if (!hasBackend) return setStatus('Сервер загрузок не подключён (переменная BACKEND_URL, см. README).', 'err');
  $('#dlGo').disabled = true;
  setStatus('<div><span class="spin"></span>Отправляю задачу…</div>');
  try {
    const q = $('#dlQuality').value;
    const body = kind === 'video' ? { url, kind, quality: q } : { url, kind, audio_format: q };
    const { job_id } = await api('/api/download', { method: 'POST', json: body });
    const done = await poll(job_id);
    if (done.link) {
      setStatus('<div>📦 Файл больше лимита Telegram. Ссылка действует 1 час:</div><button class="btn small" id="dlOpen">Открыть ссылку</button>', 'ok');
      $('#dlOpen').onclick = () => (tg && tg.openLink ? tg.openLink(done.link) : window.open(done.link, '_blank'));
    } else {
      setStatus('<div>✅ Готово — файл в чате с ботом.</div><button class="btn small" id="dlClose">Закрыть и открыть чат</button>', 'ok');
      $('#dlClose').onclick = () => (tg ? tg.close() : null);
    }
  } catch (e) {
    setStatus('⚠ ' + esc(e.message), 'err');
  } finally {
    $('#dlGo').disabled = false;
  }
}

export function initDownloader() {
  fillQuality();
  $('#dlKind').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-k]');
    if (!b) return;
    kind = b.dataset.k;
    document.querySelectorAll('#dlKind button').forEach((x) => x.classList.toggle('on', x === b));
    fillQuality();
  });
  $('#dlPaste').onclick = async () => {
    try { $('#dlUrl').value = (await navigator.clipboard.readText()).trim(); }
    catch { $('#dlUrl').focus(); }
  };
  $('#dlGo').onclick = go;
  $('#dlUrl').addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
}
