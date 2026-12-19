import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';

export const SESSION_COOKIE = 'yanotes_session';
const SESSION_MAX_AGE_S = 400 * 86400;

/**
 * Every API access requires the password (env YANOTES_PASSWORD). A successful login sets a long-lived
 * HttpOnly cookie whose value is derived from the password and a per-installation secret – so no session
 * storage is needed, and changing the password logs out every device.
 */
export class Auth {
  private readonly password: string;
  private readonly token: string;

  constructor(password: string, secret: string) {
    this.password = password;
    this.token = createHmac('sha256', secret).update(`yanotes-session:${password}`).digest('base64url');
  }

  checkPassword(candidate: string): boolean {
    return safeEqual(candidate, this.password);
  }

  isAuthenticated(req: FastifyRequest): boolean {
    const t = req.cookies[SESSION_COOKIE];
    return typeof t === 'string' && safeEqual(t, this.token);
  }

  login(req: FastifyRequest, reply: FastifyReply): void {
    reply.setCookie(SESSION_COOKIE, this.token, {
      path: '/',
      httpOnly: true,
      sameSite: 'lax',
      secure: req.protocol === 'https',
      maxAge: SESSION_MAX_AGE_S,
    });
  }

  logout(reply: FastifyReply): void {
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
  }
}

function safeEqual(a: string, b: string): boolean {
  const ha = createHmac('sha256', 'cmp').update(a).digest();
  const hb = createHmac('sha256', 'cmp').update(b).digest();
  return timingSafeEqual(ha, hb);
}
