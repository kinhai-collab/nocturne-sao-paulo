import { openai } from './openai.ts';
import type { ModelInput } from './guardrails.ts';
import { promptVersion, schemaVersion } from './prompts/recommend_explain.v1.ts';

export type Environment = (name: string) => string | undefined;
export interface ModelConfig {
  provider: string;
  model: string;
  key: string;
  dailyCap: number;
  monthlyCap: number;
  inputPrice: number;
  outputPrice: number;
}
export interface ModelResult {
  payload?: unknown;
  tokensIn?: number;
  tokensOut?: number;
  error?: 'timeout' | 'provider_error' | 'invalid_response';
  retryable?: boolean;
}
export interface ModelProvider {
  generate(config: ModelConfig, input: string, transport: typeof fetch, prompt?: ModelPrompt): Promise<ModelResult>;
}
export interface ModelPrompt {
  instructions: string;
  format: Record<string, unknown>;
  outputLimit: number;
}
export { outputLimit } from './prompts/recommend_explain.v1.ts';
export function readConfig(env: Environment): ModelConfig {
  const read = (name: string) => {
    try {
      return env(name);
    } catch {
      return undefined;
    }
  };
  function number(name: string, fallback: number) {
    const raw = read(name);
    if (raw === undefined) return fallback;
    const n = Number(raw);
    return raw.trim() && Number.isFinite(n) && n >= 0 ? n : NaN;
  }
  const model = (read('AI_MODEL') ?? 'gpt-6-luna').trim();
  const key = read('OPENAI_API_KEY')?.trim() || '';
  return {
    provider: read('AI_PROVIDER') ?? 'openai',
    model: /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(model) && !(key && model.includes(key)) ? model : '',
    key,
    dailyCap: Math.floor(number('AI_DAILY_CAP_USD', 0.20) * 1e6),
    monthlyCap: Math.floor(number('AI_MONTHLY_CAP_USD', 5) * 1e6),
    inputPrice: number('AI_PRICE_INPUT_PER_MTOK', 0.10),
    outputPrice: number('AI_PRICE_OUTPUT_PER_MTOK', 0.50),
  };
}
export function cost(config: ModelConfig, input: number, output: number) {
  // USD per million tokens is numerically identical to micros per token.
  return Math.ceil(input * config.inputPrice + output * config.outputPrice);
}
export function providerFor(config: ModelConfig): ModelProvider | undefined {
  if (config.provider === 'openai') return openai;
}
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    const row = value as Record<string, unknown>;
    return '{' + Object.keys(row).sort().map((k) =>
      JSON.stringify(k) + ':' + canonicalJson(row[k])
    ).join(',') + '}';
  }
  return JSON.stringify(value);
}
export async function cacheKey(model: string, input: ModelInput) {
  const bytes = new TextEncoder().encode(canonicalJson([promptVersion, schemaVersion, model, input]));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}
