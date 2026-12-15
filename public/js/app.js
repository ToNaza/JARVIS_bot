import { tg, $, inTelegram } from './common.js';
import { initConverter } from './converter.js';
import { initCurrency } from './currency.js';
import { initDownloader } from './downloader.js';

if (tg) {
  tg.ready();
  tg.expand();
  try { tg.setHeaderColor('#0e1013'); tg.setBackgroundColor('#0e1013'); } catch { /* old client */ }
  try { tg.disableVerticalSwipes(); } catch { /* old client */ }
}
if (!inTelegram) $('#outside').hidden = false;

initConverter();
initCurrency();
initDownloader();
