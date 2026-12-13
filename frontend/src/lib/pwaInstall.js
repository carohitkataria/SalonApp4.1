/**
 * "Install SalonHub" support (desktop shortcut / home-screen app).
 *
 * Chrome and Edge (Windows, Mac, Linux, Android) fire `beforeinstallprompt`
 * once the page is installable; we keep that event so a button can open the
 * browser's install dialog later. Safari on iPhone/iPad has no such event:
 * users add the app from the Share menu, so we show instructions instead.
 */
import { registerNotificationServiceWorker } from '@/utils/browserNotifications';

let deferred = null;
const listeners = new Set();
const emit = () => listeners.forEach((fn) => { try { fn(); } catch { /* ignore */ } });

export const isInstalled = () =>
  typeof window !== 'undefined' && (
    window.matchMedia?.('(display-mode: standalone)').matches
    || window.matchMedia?.('(display-mode: window-controls-overlay)').matches
    || window.navigator.standalone === true);

export const isIOS = () => typeof navigator !== 'undefined'
  && (/iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1));

export const canPrompt = () => !!deferred;

/** 'installed' | 'prompt' (one-click install) | 'ios' (Share → Add to Home Screen) | 'manual' (browser menu) */
export const installMode = () => {
  if (isInstalled()) return 'installed';
  if (deferred) return 'prompt';
  if (isIOS()) return 'ios';
  return 'manual';
};

export async function promptInstall() {
  if (!deferred) return 'unavailable';
  const ev = deferred;
  deferred = null;
  ev.prompt();
  const choice = await ev.userChoice.catch(() => ({ outcome: 'dismissed' }));
  emit();
  return choice?.outcome || 'dismissed';
}

export function onInstallChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Call once at start-up (index.js), before React renders. */
export function setupPwa() {
  if (typeof window === 'undefined') return;
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault(); // keep the browser's mini-bar quiet; our button opens the dialog
    deferred = e;
    emit();
  });
  window.addEventListener('appinstalled', () => { deferred = null; emit(); });
  const reg = () => registerNotificationServiceWorker();
  if (document.readyState === 'complete') reg(); else window.addEventListener('load', reg, { once: true });
}
