/**
 * LLM calls with JSON output. Used only where rules can't do the job: reading House PTR PDFs, the CAPPZ digest summaries,
 * stock research notes.
 *
 * Local first: when LLM_BASE_URL is set (any OpenAI-compatible server: llama.cpp `llama-server`, Ollama, LM Studio, vLLM),
 * every call goes there with LLM_MODEL. The local model reads text only (no images, no PDFs), so PDF parts are turned
 * into text with `pdftotext` (poppler-utils) first; a PDF with no text layer (a scan) is OCR'd page by page with
 * `pdftoppm` + `tesseract` (tesseract-ocr). Only if OCR is unavailable or finds nothing does a scan fall back to OpenAI
 * (when OPENAI_API_KEY is set). Local tokens are free and do not count against the daily budget.
 * Otherwise: OpenAI Chat Completions with the cheapest model (default gpt-6-luna) and a daily token budget.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DB } from '../db.ts';
import { httpFetch } from './http.ts';

export interface Llm {
  available: boolean;
  model: string;
  /** true when calls go to a local OpenAI-compatible server (text only, slower, free). */
  local?: boolean;
  /** effort: OpenAI reasoning level. localThinking: the local model's (default off); any level is mapped to one it supports (localLevel). */
  json<T>(system: string, user: string | Array<Record<string, unknown>>, maxTokens?: number, effort?: Effort, localThinking?: Effort): Promise<T>;
}

export type Effort = 'none' | 'low' | 'medium' | 'high' | 'xhigh';
/** Pure: the local chat template accepts only off, low, high and xhigh (llama.cpp rejects "medium" with a 400). null = thinking off. */
export const localLevel = (e: Effort | undefined): 'low' | 'high' | 'xhigh' | null =>
  !e || e === 'none' ? null : e === 'medium' ? 'high' : e;

type Part = Record<string, any>;
/** Pure-ish: user content with every PDF file part replaced by its text; null when a PDF has no extractable text. */
export function pdfPartsToText(user: string | Part[], toText: (pdf: Buffer) => string = readableText): string | Part[] | null {
  if (typeof user === 'string') return user;
  const out: Part[] = [];
  for (const p of user) {
    if (p.type !== 'file') { out.push(p); continue; }
    const b64 = String(p.file?.file_data ?? '').replace(/^data:application\/pdf;base64,/, '');
    const txt = toText(Buffer.from(b64, 'base64')).trim();
    if (txt.replace(/\s+/g, '').length < 40) return null; // scanned / image-only PDF
    out.push({ type: 'text', text: `Document ${p.file?.filename ?? ''} (text extracted from the PDF${txt.startsWith(OCR_MARK) ? ' by OCR: expect some misread characters' : ', layout kept'}):\n\n${txt.replace(OCR_MARK, '')}` });
  }
  return out.every((p) => p.type === 'text') ? out.map((p) => p.text).join('\n\n') : out;
}
/** Text of a PDF (pdftotext -layout); pages are separated by form feeds (\f). */
export function pdfText(pdf: Buffer | Uint8Array): string {
  return execFileSync('pdftotext', ['-layout', '-q', '-', '-'], { input: pdf, maxBuffer: 32 * 1024 * 1024, timeout: 60_000 }).toString('utf8');
}
/** Text of a scanned PDF by OCR: each page rendered at 300 dpi (pdftoppm), read by tesseract; pages separated by \f. Throws if a tool is missing. */
export function ocrPdf(pdf: Buffer | Uint8Array, maxPages = 60): string {
  const dir = mkdtempSync(join(tmpdir(), 'ocr-'));
  try {
    writeFileSync(join(dir, 'in.pdf'), pdf);
    execFileSync('pdftoppm', ['-r', '300', '-gray', '-png', '-l', String(maxPages), join(dir, 'in.pdf'), join(dir, 'p')], { timeout: 300_000 });
    const pages = readdirSync(dir).filter((f) => f.endsWith('.png')).sort();
    return pages.map((f) => execFileSync('tesseract', [join(dir, f), '-', '--psm', '6', '-c', 'preserve_interword_spaces=1'],
      { timeout: 120_000, maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }).toString('utf8')).join('\f');
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
/** Marks OCR'd text so the prompt can say so; stripped before it reaches the model. */
export const OCR_MARK = '\u0000ocr\u0000';
const meaningful = (t: string) => t.replace(/\s+/g, '').length >= 40;
/** Pure-ish: a PDF's text layer, or its OCR'd text (prefixed with OCR_MARK) when it is a scan; '' when neither works. */
export function readableText(pdf: Buffer | Uint8Array, text = pdfText, ocr: (pdf: Buffer | Uint8Array) => string = ocrPdf): string {
  const t = text(pdf);
  if (meaningful(t)) return t;
  try { const o = ocr(pdf); return meaningful(o) ? OCR_MARK + o : ''; } catch { return ''; } // tesseract missing or failed: caller falls back
}
/** Pure: the JSON object in a model reply (local models sometimes wrap it in ``` fences or add a sentence). */
export function parseJsonReply<T>(content: string): T {
  try { return JSON.parse(content) as T; } catch { /* fall through */ }
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(content)?.[1];
  if (fenced) try { return JSON.parse(fenced) as T; } catch { /* fall through */ }
  const a = content.indexOf('{'), b = content.lastIndexOf('}');
  if (a >= 0 && b > a) return JSON.parse(content.slice(a, b + 1)) as T;
  throw new Error(`model reply is not JSON: ${content.slice(0, 120)}`);
}

export function createLlm(opts: { apiKey: string; model: string; db: DB; dailyTokenBudget: number; localUrl?: string; localModel?: string; localKey?: string }): Llm {
  const local = (opts.localUrl ?? '').replace(/\/+$/, '');
  const openai = async <T>(system: string, user: string | Part[], maxTokens: number, effort: string): Promise<T> => {
    if (!opts.apiKey) throw new Error('OPENAI_API_KEY is not set.');
    if (opts.db.tokensToday() >= opts.dailyTokenBudget) throw new Error(`Daily LLM token budget (${opts.dailyTokenBudget}) reached.`);
    const res = await httpFetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST', timeoutMs: 120_000, retries: 2,
      headers: { authorization: `Bearer ${opts.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: opts.model,
        response_format: { type: 'json_object' },
        max_completion_tokens: maxTokens,
        reasoning_effort: effort,
        messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
      }),
    });
    const body = await res.json() as any;
    if (!res.ok) throw new Error(`OpenAI ${res.status}: ${body?.error?.message ?? 'error'}`);
    opts.db.addTokens(body.usage?.total_tokens ?? 0);
    const content = body.choices?.[0]?.message?.content;
    if (!content) throw new Error(`OpenAI returned no content (finish_reason ${body.choices?.[0]?.finish_reason}).`);
    return JSON.parse(content) as T;
  };
  const localCall = async <T>(system: string, user: string | Part[], maxTokens: number, thinking: Effort): Promise<T> => {
    const level = localLevel(thinking);
    const res = await httpFetch(`${local}/chat/completions`, {
      method: 'POST', timeoutMs: 600_000, retries: 1, // local models are slow on long PDFs
      headers: { 'content-type': 'application/json', ...(opts.localKey ? { authorization: `Bearer ${opts.localKey}` } : {}) },
      body: JSON.stringify({
        model: opts.localModel || 'local',
        response_format: { type: 'json_object' },
        max_tokens: maxTokens,
        temperature: 0,
        ...(level ? { reasoning_effort: level } : { chat_template_kwargs: { enable_thinking: false } }), // off by default: extraction, not reasoning
        messages: [{ role: 'system', content: `${system}\nReply with one JSON object only.` }, { role: 'user', content: user }],
      }),
    });
    const body = await res.json().catch(() => null) as any;
    if (!res.ok) throw new Error(`local LLM ${res.status}: ${body?.error?.message ?? body?.error ?? 'error'}`);
    const content = body?.choices?.[0]?.message?.content;
    if (!content) throw new Error(`local LLM returned no content (finish_reason ${body?.choices?.[0]?.finish_reason}).`);
    const u = body.usage ?? {};
    opts.db.addLocalTokens(u.total_tokens ?? ((u.prompt_tokens ?? 0) + (u.completion_tokens ?? 0)));
    if (body.choices[0].finish_reason === 'length') throw new Error(`local LLM reply cut off at ${maxTokens} tokens (input too long for one call)`);
    return parseJsonReply<T>(content);
  };
  const named = !!opts.localModel && opts.localModel.toLowerCase() !== 'local';
  const api: Llm = {
    available: !!local || !!opts.apiKey,
    local: !!local,
    model: local ? `local (${named ? modelLabel(opts.localModel!) : 'local'})` : opts.model,
    async json<T>(system: string, user: string | Part[], maxTokens = 4000, effort: Effort = 'low', localThinking: Effort = 'none'): Promise<T> {
      if (!local) return openai<T>(system, user, maxTokens, effort);
      const text = pdfPartsToText(user);
      if (text === null) {
        if (opts.apiKey) return openai<T>(system, user, maxTokens, effort); // a scan OCR could not read: OpenAI reads the images
        throw new Error('PDF has no text layer, OCR found no text (is tesseract-ocr installed?) and OPENAI_API_KEY is not set.');
      }
      return localCall<T>(system, text, maxTokens, localThinking);
    },
  };
  // No LLM_MODEL set: name the model from what the server has loaded (llama.cpp serves the GGUF path as its id).
  if (local && !named) {
    httpFetch(`${local}/models`, { timeoutMs: 10_000, retries: 1, headers: opts.localKey ? { authorization: `Bearer ${opts.localKey}` } : {} })
      .then((r) => r.json()).then((j: any) => { const id = j?.data?.[0]?.id ?? j?.models?.[0]?.name; if (id) api.model = `local (${modelLabel(String(id))})`; })
      .catch(() => { /* keep 'local' */ });
  }
  return api;
}

/** Pure: a short display name for a model id or GGUF path, e.g. '...\\Qwen4-35B-A3B-abliterated-UD-IQ4_XS-00001-of-00002.gguf' → 'QWEN 4 35B'. */
export function modelLabel(id: string): string {
  const base = id.split(/[\\/]/).pop()!.replace(/\.gguf$/i, '').replace(/-\d{5}-of-\d{5}$/i, '');
  const m = /^([a-z]+)[-_ ]?(\d+(?:\.\d+)?)[-_ ]+(\d+(?:\.\d+)?)b\b/i.exec(base);
  return m ? `${m[1].toUpperCase()} ${m[2]} ${m[3]}B` : base;
}

/** A PDF as a Chat Completions file part. */
export const pdfPart = (filename: string, bytes: Uint8Array) => ({
  type: 'file', file: { filename, file_data: `data:application/pdf;base64,${Buffer.from(bytes).toString('base64')}` },
});
