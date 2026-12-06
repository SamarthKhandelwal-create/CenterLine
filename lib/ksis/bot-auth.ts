import { timingSafeEqual } from 'node:crypto';

/**
 * The KSIS bot (scripts/ksis-bot.ts) runs on the instructor's own computer and talks
 * to CenterLine over HTTP with `Authorization: Bearer $KSIS_BOT_SECRET`. Unset secret
 * means the bot endpoints are off, not open.
 */
export function isAuthorizedBot(request: Request): boolean {
  const secret = process.env.KSIS_BOT_SECRET;
  if (!secret || secret.length < 16) return false;
  const a = Buffer.from(request.headers.get('authorization') ?? '');
  const b = Buffer.from(`Bearer ${secret}`);
  return a.length === b.length && timingSafeEqual(a, b);
}
