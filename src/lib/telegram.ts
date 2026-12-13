/** Telegram delivery (or the console when no bot is configured). Returns false only when Telegram refused it. */
import type { Ctx } from '../context.ts';
import { httpFetch } from './http.ts';

export const telegramOn = (ctx: Ctx) => !!(ctx.secrets.telegramToken && ctx.secrets.telegramChatId);

export async function sendTelegram(ctx: Ctx, text: string): Promise<boolean> {
  if (!telegramOn(ctx)) { console.log(`\n${text}\n`); return true; }
  const res = await httpFetch(`https://api.telegram.org/bot${ctx.secrets.telegramToken}/sendMessage`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: ctx.secrets.telegramChatId, text: text.slice(0, 4096), disable_web_page_preview: true }),
  });
  if (!res.ok) { ctx.log(`telegram: refused (${res.status}) ${(await res.text()).slice(0, 160)}`); return false; }
  return true;
}

// ── Resend queue ───────────────────────────────────────────────────────────────────────────────────────────────────
type Outbox = Array<{ id: string; text: string; tries: number; first: string }>;
const OUTBOX = 'telegram:outbox';
const MAX_TRIES = 120; // flushed every minute: about 2 hours

/** Send, and if Telegram refuses or the network fails, queue it for resending (flushTelegramOutbox). True when sent now. */
export async function sendTelegramQueued(ctx: Ctx, id: string, text: string): Promise<boolean> {
  const ok = await sendTelegram(ctx, text).catch((e) => { ctx.log(`telegram: ${(e as Error).message}`); return false; });
  if (!ok && telegramOn(ctx)) {
    const box = ctx.db.kvGet<Outbox>(OUTBOX) ?? [];
    if (!box.some((m) => m.id === id)) box.push({ id, text, tries: 0, first: new Date().toISOString() });
    ctx.db.kvSet(OUTBOX, box);
    ctx.log(`telegram: queued ${id} for resending`);
  }
  return ok;
}

/** Resend queued messages, oldest first; drop one after MAX_TRIES. */
export async function flushTelegramOutbox(ctx: Ctx): Promise<void> {
  const box = ctx.db.kvGet<Outbox>(OUTBOX) ?? [];
  if (!box.length || !telegramOn(ctx)) return;
  const keep: Outbox = [];
  for (const m of box) {
    const ok = await sendTelegram(ctx, m.text).catch(() => false);
    if (ok) ctx.log(`telegram: resent ${m.id}`);
    else if (m.tries + 1 < MAX_TRIES) keep.push({ ...m, tries: m.tries + 1 });
    else ctx.log(`telegram: gave up resending ${m.id} after ${m.tries + 1} tries`);
  }
  // Keep anything queued while we were sending.
  const added = (ctx.db.kvGet<Outbox>(OUTBOX) ?? []).filter((m) => !box.some((b) => b.id === m.id));
  ctx.db.kvSet(OUTBOX, [...keep, ...added]);
}
