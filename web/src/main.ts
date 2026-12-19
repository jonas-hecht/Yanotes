import { applyTheme } from './prefs.ts';
import './components/app.ts';

applyTheme();

if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('./sw.js').catch(() => undefined);
}
