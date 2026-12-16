import { $, api, esc, fmtSize, hasBackend, inTelegram, tg, toast } from './common.js';

const AUDIO_EXT = ['mp3', 'wav', 'ogg', 'oga', 'flac', 'm4a', 'aac', 'opus', 'wma', 'aiff', 'aif', 'amr', 'mka'];
const VIDEO_EXT = ['mp4', 'mov', 'mkv', 'avi', 'webm', 'flv', 'wmv', 'm4v', 'mpg', 'mpeg', '3gp', 'ts', 'mts', 'ogv'];
const IMAGE_EXT = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'tif', 'tiff', 'ico', 'avif', 'svg'];

const TARGETS = {
  image: ['png', 'jpg', 'webp', 'gif', 'bmp', 'tiff'],
  audio: ['mp3', 'wav', 'ogg', 'flac', 'm4a', 'aac', 'opus'],
  video: ['mp4', 'webm', 'mkv', 'mov', 'avi', 'gif', 'mp3', 'm4a', 'wav', 'ogg'],
};
const AUDIO_ONLY = new Set(['mp3', 'm4a', 'wav', 'ogg', 'flac', 'aac', 'opus']);
const OUT_EXT = { jpg: 'jpg', tiff: 'tiff', opus: 'opus' };
const MIME = {
  png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', bmp: 'image/bmp', tiff: 'image/tiff',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', flac: 'audio/flac', m4a: 'audio/mp4', aac: 'audio/aac', opus: 'audio/ogg',
  mp4: 'video/mp4', webm: 'video/webm', mkv: 'video/x-matroska', mov: 'video/quicktime', avi: 'video/x-msvideo',
};
const CANVAS_OUT = new Set(['png', 'jpg', 'webp']);
const PRESETS = { fast: { preset: 'ultrafast', crf: 30 }, balanced: { preset: 'veryfast', crf: 26 }, quality: { preset: 'fast', crf: 21 } };
const ICON = { image: '🖼', audio: '🎵', video: '🎬' };
const MAX_SEND = 49 * 1024 * 1024;

let items = [];
let nextId = 1;
let running = false;
let current = null;
let ffPromise = null;

/* ---------- определение типа файла ---------- */
function extOf(name) { const m = /\.([^.]+)$/.exec(name || ''); return m ? m[1].toLowerCase() : ''; }
function normExt(e) { return e === 'jpeg' ? 'jpg' : e === 'tif' ? 'tiff' : e; }
function kindOf(file) {
  const e = extOf(file.name);
  if (file.type.startsWith('image/') || IMAGE_EXT.includes(e)) return 'image';
  if (file.type.startsWith('audio/') || AUDIO_EXT.includes(e)) return 'audio';
  if (file.type.startsWith('video/') || VIDEO_EXT.includes(e)) return 'video';
  return null;
}
function defaultTarget(kind, ext) {
  const list = TARGETS[kind].filter((t) => t !== normExt(ext));
  if (kind === 'image') return ext === 'png' ? 'jpg' : 'png';
  return list[0];
}

/* ---------- добавление файлов ---------- */
function addFiles(files) {
  let skipped = 0;
  for (const file of files) {
    const kind = kindOf(file);
    if (!kind) { skipped++; continue; }
    const ext = normExt(extOf(file.name) || (file.type.split('/')[1] || '').split('+')[0]);
    items.push({ id: nextId++, file, kind, ext, target: defaultTarget(kind, ext), status: 'idle', progress: 0 });
  }
  if (skipped) toast(`Не поддерживается файлов: ${skipped}`);
  render();
}

/* ---------- ffmpeg.wasm (грузится только при первой конвертации) ---------- */
function loadScript(src) {
  return new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = src; s.onload = res; s.onerror = () => rej(new Error('Не удалось загрузить ' + src));
    document.head.append(s);
  });
}
function getFF() {
  if (!ffPromise) {
    ffPromise = (async () => {
      if (!window.FFmpegWASM) await loadScript('/vendor/ffmpeg/ffmpeg.js');
      const ff = new window.FFmpegWASM.FFmpeg();
      ff.on('progress', ({ progress }) => {
        if (current) { current.progress = Math.max(0, Math.min(1, progress)); paintBar(current); }
      });
      await ff.load({ coreURL: '/vendor/core/ffmpeg-core.js', wasmURL: '/vendor/core/ffmpeg-core.wasm' });
      return ff;
    })().catch((e) => { ffPromise = null; throw e; });
  }
  return ffPromise;
}

function ffArgs(it, presetName) {
  const p = PRESETS[presetName] || PRESETS.balanced;
  const x264 = ['-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', '-c:v', 'libx264', '-preset', p.preset, '-crf', String(p.crf), '-pix_fmt', 'yuv420p'];
  switch (it.target) {
    case 'mp4': case 'mov': return [...x264, '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart'];
    case 'mkv': return [...x264, '-c:a', 'aac', '-b:a', '160k'];
    case 'webm': return ['-c:v', 'libvpx', '-b:v', '1500k', '-deadline', 'realtime', '-cpu-used', '8', '-c:a', 'libvorbis'];
    case 'avi': return ['-c:v', 'mpeg4', '-q:v', '5', '-c:a', 'libmp3lame', '-q:a', '4'];
    case 'gif': return it.kind === 'video' ? ['-vf', 'fps=12,scale=480:-1:flags=lanczos', '-loop', '0'] : [];
    case 'jpg': return ['-q:v', '2'];
    case 'webp': return ['-c:v', 'libwebp', '-quality', '90'];
    case 'mp3': return ['-vn', '-c:a', 'libmp3lame', '-q:a', '2'];
    case 'wav': return ['-vn', '-c:a', 'pcm_s16le'];
    case 'ogg': return ['-vn', '-c:a', 'libvorbis', '-q:a', '5'];
    case 'flac': return ['-vn', '-c:a', 'flac'];
    case 'm4a': case 'aac': return ['-vn', '-c:a', 'aac', '-b:a', '192k'];
    case 'opus': return ['-vn', '-c:a', 'libopus', '-b:a', '128k'];
    default: return [];
  }
}

async function viaFfmpeg(it, presetName) {
  const ff = await getFF();
  const inName = 'in.' + (it.ext || 'bin');
  const outName = 'out.' + (OUT_EXT[it.target] || it.target);
  current = it;
  try {
    await ff.writeFile(inName, new Uint8Array(await it.file.arrayBuffer()));
    const code = await ff.exec(['-y', '-i', inName, ...ffArgs(it, presetName), outName]);
    if (code !== 0) throw new Error('ffmpeg вернул код ' + code);
    const data = await ff.readFile(outName);
    return new Blob([data], { type: MIME[it.target] || 'application/octet-stream' });
  } catch (e) {
    try { ff.terminate(); } catch { /* ignore */ }
    ffPromise = null; // следующий файл заново загрузит ffmpeg
    throw e;
  } finally {
    for (const n of [inName, outName]) { try { await ff.deleteFile(n); } catch { /* ignore */ } }
  }
}

async function viaCanvas(it) {
  const bmp = await createImageBitmap(it.file);
  const c = document.createElement('canvas');
  c.width = bmp.width; c.height = bmp.height;
  const ctx = c.getContext('2d');
  if (it.target === 'jpg') { ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height); }
  ctx.drawImage(bmp, 0, 0);
  const blob = await new Promise((r) => c.toBlob(r, MIME[it.target], 0.92));
  return blob && blob.type === MIME[it.target] ? blob : null; // Safari может молча отдать PNG вместо WEBP
}

/* ---------- очередь конвертации ---------- */
async function convertAll() {
  if (running) return;
  running = true;
  const preset = $('#preset').value;
  for (const it of items) {
    if (it.status !== 'idle' && it.status !== 'err') continue;
    it.status = 'run'; it.progress = 0; it.error = null; render();
    try {
      let blob = null;
      if (it.kind === 'image' && CANVAS_OUT.has(it.target)) { try { blob = await viaCanvas(it); } catch { blob = null; } }
      if (!blob) {
        if (it.file.size > 400 * 1024 * 1024) toast('Файл очень большой — браузеру может не хватить памяти');
        blob = await viaFfmpeg(it, preset);
      }
      it.blob = blob;
      it.outName = it.file.name.replace(/\.[^.]*$/, '') + '.' + (OUT_EXT[it.target] || it.target);
      it.status = 'done';
    } catch (e) {
      it.status = 'err';
      it.error = (e && e.message) || 'Не удалось сконвертировать';
    }
    render();
  }
  running = false;
}

/* ---------- сохранение / отправка результата ---------- */
function saveBlob(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.append(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 4000);
}
// В Telegram прямое скачивание blob не работает, поэтому: файл -> сервер -> временная ссылка -> нативный диалог загрузки
async function saveFile(it, btn) {
  const canNative = inTelegram && hasBackend && tg && typeof tg.downloadFile === 'function'
    && tg.isVersionAtLeast && tg.isVersionAtLeast('8.0') && it.blob.size <= 200 * 1024 * 1024;
  if (!canNative) return saveBlob(it.blob, it.outName);
  btn.disabled = true;
  toast('Готовлю файл…');
  try {
    const fd = new FormData();
    fd.append('file', it.blob, it.outName);
    const { url } = await api('/api/stash', { method: 'POST', form: fd });
    tg.downloadFile({ url, file_name: it.outName });
  } catch (e) { toast(e.message); }
  btn.disabled = false;
}
async function shareBlob(it) {
  const f = new File([it.blob], it.outName, { type: it.blob.type });
  if (navigator.canShare && navigator.canShare({ files: [f] })) {
    try { await navigator.share({ files: [f] }); } catch { /* cancelled */ }
  } else toast('Поделиться не поддерживается — используйте «В чат»');
}
async function sendToChat(it, btn) {
  if (it.blob.size > MAX_SEND) return toast('Больше 49 МБ — Telegram не примет. Нажмите «Сохранить».');
  btn.disabled = true;
  try {
    const fd = new FormData();
    fd.append('file', it.blob, it.outName);
    await api('/api/upload', { method: 'POST', form: fd });
    toast('Отправлено в чат с ботом ✅');
  } catch (e) { toast(e.message); }
  btn.disabled = false;
}

/* ---------- отрисовка ---------- */
function paintBar(it) {
  const li = $(`.file[data-id="${it.id}"] .bar`);
  if (!li) return;
  li.classList.remove('indet');
  li.firstElementChild.style.width = Math.round(it.progress * 100) + '%';
}

function render() {
  const ul = $('#files');
  ul.innerHTML = items.map((it) => {
    const opts = TARGETS[it.kind].map((t) => {
      const label = t.toUpperCase() + (it.kind === 'video' && AUDIO_ONLY.has(t) ? ' (звук)' : '');
      return `<option value="${t}" ${t === it.target ? 'selected' : ''}>${label}</option>`;
    }).join('');
    let extra = '';
    if (it.status === 'run') extra = `<div class="bar ${it.progress ? '' : 'indet'}"><i style="width:${Math.round(it.progress * 100)}%"></i></div>`;
    if (it.status === 'done') {
      extra = `<div class="res"><span class="ok">✔ ${fmtSize(it.blob.size)}</span>
        <button class="btn small" data-act="save">Сохранить</button>
        ${navigator.canShare ? '<button class="btn small" data-act="share">Поделиться</button>' : ''}
        ${hasBackend && inTelegram ? '<button class="btn small" data-act="chat">В чат</button>' : ''}</div>`;
    }
    if (it.status === 'err') extra = `<div class="res err">⚠ ${esc(it.error)}</div>`;
    return `<li class="file" data-id="${it.id}">
      <div><div class="fname">${esc(it.file.name)}</div>
      <div class="fmeta">${ICON[it.kind]} ${fmtSize(it.file.size)} · ${esc((it.ext || '?').toUpperCase())} →</div></div>
      <select class="fmt" ${it.status === 'run' ? 'disabled' : ''}>${opts}</select>
      <button class="x" data-act="del" aria-label="Убрать" ${it.status === 'run' ? 'disabled' : ''}>✕</button>
      ${extra}</li>`;
  }).join('');
  $('#convActions').hidden = items.length === 0;
  $('#convertAll').disabled = running;
}

/* ---------- инициализация ---------- */
export function initConverter() {
  const drop = $('#drop');
  const input = $('#file');

  $('#pick').onclick = () => input.click();
  input.onchange = () => { addFiles([...input.files]); input.value = ''; };
  $('#clear').onclick = () => { if (!running) { items = []; render(); } };
  $('#convertAll').onclick = convertAll;

  // перетаскивание
  ['dragenter', 'dragover'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('over'); }));
  drop.addEventListener('drop', (e) => addFiles([...e.dataTransfer.files]));
  // чтобы случайный дроп мимо зоны не открывал файл вместо приложения
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => { if (!drop.contains(e.target)) e.preventDefault(); });

  // Ctrl+V / «Вставить» в контекстном меню
  document.addEventListener('paste', (e) => {
    if (e.target.closest && e.target.closest('input, textarea')) return;
    const files = [...(e.clipboardData ? e.clipboardData.files : [])];
    if (files.length) { e.preventDefault(); addFiles(files); }
  });

  // кнопка «Вставить из буфера» (Clipboard API)
  $('#paste').onclick = async () => {
    try {
      const found = [];
      for (const ci of await navigator.clipboard.read()) {
        for (const type of ci.types) {
          if (/^(image|audio|video)\//.test(type)) {
            const b = await ci.getType(type);
            found.push(new File([b], 'clipboard.' + type.split('/')[1].split('+')[0], { type }));
          }
        }
      }
      found.length ? addFiles(found) : toast('В буфере нет файлов. Скопируйте картинку или нажмите Ctrl+V.');
    } catch { toast('Доступ к буферу закрыт — используйте Ctrl+V.'); }
  };

  // список: смена формата, удаление, сохранение
  $('#files').addEventListener('change', (e) => {
    if (!e.target.classList.contains('fmt')) return;
    const it = items.find((x) => x.id === +e.target.closest('.file').dataset.id);
    if (it) { it.target = e.target.value; it.status = 'idle'; it.blob = null; render(); }
  });
  $('#files').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const it = items.find((x) => x.id === +btn.closest('.file').dataset.id);
    if (!it) return;
    const act = btn.dataset.act;
    if (act === 'del') { items = items.filter((x) => x !== it); render(); }
    if (act === 'save') saveFile(it, btn);
    if (act === 'share') shareBlob(it);
    if (act === 'chat') sendToChat(it, btn);
  });
  render();
}
