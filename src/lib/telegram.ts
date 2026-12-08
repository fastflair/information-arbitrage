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
