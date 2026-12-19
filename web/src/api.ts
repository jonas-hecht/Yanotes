import type { ErrorBody, SessionInfo } from '../../shared/types.ts';
import { ApiError, type Transport } from './sync.ts';

/** All URLs are relative, so Yanotes also works below a sub-path of a reverse proxy. */
async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const json = body === undefined ? undefined : JSON.stringify(body);
  let res: Response;
  try {
    res = await fetch(`api/${path}`, {
      method,
      headers: json ? { 'Content-Type': 'application/json' } : undefined,
      body: json,
      credentials: 'same-origin',
      cache: 'no-store',
      // lets an upload started while the page is being hidden/closed finish (browsers allow up to 64 KB)
      keepalive: json !== undefined && json.length < 60_000,
    });
  } catch {
    throw new ApiError(0, 'Server not reachable');
  }
  // a reverse proxy answers 502–504 while Yanotes is down
  if (res.status >= 502 && res.status <= 504) throw new ApiError(0, 'Server not reachable');
  const data = res.status === 204 ? null : ((await res.json().catch(() => null)) as unknown);
  if (!res.ok) {
    const e = (data ?? {}) as ErrorBody;
    throw new ApiError(res.status, e.error ?? `HTTP ${res.status}`, e.code, e.note);
  }
  return data as T;
}

export const transport: Transport = {
  request: call,
  beacon(path, body) {
    navigator.sendBeacon?.(`api/${path}`, new Blob([JSON.stringify(body)], { type: 'text/plain' }));
  },
};

export const getSession = () => call<SessionInfo>('GET', 'session');
export const login = (password: string) => call<SessionInfo>('POST', 'login', { password });
export const logout = () => call<SessionInfo>('POST', 'logout', {});
