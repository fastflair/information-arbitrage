/**
 * OpenAI Chat Completions with the cheapest model (default gpt-6-luna), JSON output, and a daily token budget.
 * Used only where rules can't do the job: reading House PTR PDFs and writing CAPPZ digest summaries.
 */
import type { DB } from '../db.ts';
import { httpFetch } from './http.ts';

export interface Llm {
  available: boolean;
  model: string;
  json<T>(system: string, user: string | Array<Record<string, unknown>>, maxTokens?: number, effort?: 'none' | 'low' | 'medium'): Promise<T>;
}

export function createLlm(opts: { apiKey: string; model: string; db: DB; dailyTokenBudget: number }): Llm {
  return {
    available: !!opts.apiKey,
    model: opts.model,
    async json<T>(system: string, user: string | Array<Record<string, unknown>>, maxTokens = 4000, effort: 'none' | 'low' | 'medium' = 'low'): Promise<T> {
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
    },
  };
}

/** A PDF as a Chat Completions file part. */
export const pdfPart = (filename: string, bytes: Uint8Array) => ({
  type: 'file', file: { filename, file_data: `data:application/pdf;base64,${Buffer.from(bytes).toString('base64')}` },
});
