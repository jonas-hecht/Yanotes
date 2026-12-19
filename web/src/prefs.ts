/** Per-device preferences in localStorage: theme and device name. */

export type ThemePref = 'system' | 'light' | 'dark';

const THEME_KEY = 'yanotes.theme';
const DEVICE_KEY = 'yanotes.device';
const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // private mode / storage full
  }
}

export function themePref(): ThemePref {
  const t = read(THEME_KEY);
  return t === 'light' || t === 'dark' ? t : 'system';
}

export function effectiveTheme(): 'light' | 'dark' {
  const p = themePref();
  return p === 'system' ? (darkQuery.matches ? 'dark' : 'light') : p;
}

/** index.html applies the stored theme before the first paint; this keeps it up to date. */
export function setTheme(pref: ThemePref): void {
  write(THEME_KEY, pref === 'system' ? null : pref);
  applyTheme();
}

export function applyTheme(): void {
  const p = themePref();
  if (p === 'system') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = p;
  const color = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
  document.querySelectorAll('meta[name="theme-color"]').forEach((m) => m.setAttribute('content', color));
  window.dispatchEvent(new Event('yn-theme'));
}

darkQuery.addEventListener('change', () => applyTheme());

export function defaultDeviceName(): string {
  const ua = navigator.userAgent;
  const os = /iPhone/.test(ua)
    ? 'iPhone'
    : /iPad/.test(ua)
      ? 'iPad'
      : /Android/.test(ua)
        ? /Mobile/.test(ua)
          ? 'Android phone'
          : 'Android tablet'
        : /Windows/.test(ua)
          ? 'Windows PC'
          : /Mac OS X/.test(ua)
            ? 'Mac'
            : /CrOS/.test(ua)
              ? 'Chromebook'
              : /Linux/.test(ua)
                ? 'Linux PC'
                : 'Unknown device';
  const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : '';
  return browser ? `${os} · ${browser}` : os;
}

export function deviceName(): string {
  return read(DEVICE_KEY)?.trim() || defaultDeviceName();
}

export function setDeviceName(name: string): void {
  write(DEVICE_KEY, name.trim() || null);
}
