import type { AppConfig, Secrets } from './config.ts';
import type { DB } from './db.ts';
import type { Llm } from './lib/llm.ts';
import type { Sec } from './data/sec.ts';

export interface Ctx {
  cfg: AppConfig;
  secrets: Secrets;
  db: DB;
  llm: Llm;
  sec: Sec;
  log: (msg: string) => void;
}

export const daysBetween = (a: string, b: string) => Math.round((Date.parse(b.slice(0, 10)) - Date.parse(a.slice(0, 10))) / 86_400_000);
export const isoDaysAgo = (d: number) => new Date(Date.now() - d * 86_400_000).toISOString();
