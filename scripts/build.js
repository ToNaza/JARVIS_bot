// Запускается Vercel при деплое: копирует ffmpeg.wasm в public/vendor и пишет config.js
const fs = require('fs');
const path = require('path');

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const f of fs.readdirSync(src)) {
    const s = path.join(src, f);
    if (fs.statSync(s).isFile()) fs.copyFileSync(s, path.join(dst, f));
  }
}

copyDir('node_modules/@ffmpeg/ffmpeg/dist/umd', 'public/vendor/ffmpeg');
copyDir('node_modules/@ffmpeg/core/dist/umd', 'public/vendor/core');

const cfg = { BACKEND_URL: (process.env.BACKEND_URL || '').replace(/\/$/, '') };
fs.writeFileSync('public/config.js', `window.APP_CONFIG = ${JSON.stringify(cfg)};\n`);
console.log('build ok, backend:', cfg.BACKEND_URL || '(not set)');
