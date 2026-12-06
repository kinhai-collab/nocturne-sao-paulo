import type { ModelProvider, ModelResult } from './model.ts';
import * as recommendation from './prompts/recommend_explain.v1.ts';

function tokens(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}
export const openai: ModelProvider = {
  async generate(config, input, transport, prompt = recommendation) {
    const signal = AbortSignal.timeout(8000);
    try {
      const response = await transport('https://api.openai.com/v1/responses', {
        method: 'POST',
        redirect: 'error',
        signal,
        headers: { Authorization: 'Bearer ' + config.key, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: config.model,
          instructions: prompt.instructions,
          input,
          reasoning: { effort: 'none' },
          store: false,
          text: { format: prompt.format },
          max_output_tokens: prompt.outputLimit,
        }),
      });
      if (!response.ok) {
        return { error: 'provider_error', retryable: response.status === 429 || response.status >= 500 };
      }
      const body = await response.json();
      const usage = {
        tokensIn: tokens(body?.usage?.input_tokens),
        tokensOut: tokens(body?.usage?.output_tokens),
      };
      if (body?.status && body.status !== 'completed') return { ...usage, error: 'invalid_response' };
      let content = body?.output_text;
      if (typeof content !== 'string' && Array.isArray(body?.output)) {
        const parts = body.output.filter((m: { type?: string }) => m?.type === 'message')
          .flatMap((m: { content?: { type?: string; text?: string }[] }) => m.content || []);
        if (parts.some((p: { type?: string }) => p.type === 'refusal')) {
          return { ...usage, error: 'invalid_response' };
        }
        content = parts.filter((p: { type?: string }) => p.type === 'output_text').map((
          p: { text: string },
        ) => p.text).join('');
      }
      try {
        return { ...usage, payload: JSON.parse(content) };
      } catch {
        return { ...usage, error: 'invalid_response' };
      }
    } catch (e) {
      const timeout = signal.aborted || e instanceof Error && ['TimeoutError', 'AbortError'].includes(e.name);
      return { error: timeout ? 'timeout' : 'provider_error', retryable: timeout } satisfies ModelResult;
    }
  },
};
