import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import Anthropic from '@anthropic-ai/sdk';
import type { ProviderConfig, QaConfig } from './types.ts';
import { log } from './util.ts';

export type Role = 'planner' | 'triage' | 'fixer' | 'judge';

export interface LlmRequest {
  role: Role;
  /** Model spec: "provider:model" (e.g. "anthropic:claude-sonnet-5-5", "ollama:llama3.1") or a bare Claude model name. */
  model: string;
  system: string;
  prompt: string;
  /** Extra structured context. Ignored by real models; used by the scripted provider for offline demos/CI. */
  meta?: Record<string, unknown>;
}

export interface LlmProvider {
  name: string;
  complete(req: LlmRequest): Promise<string>;
}

/** Split "provider:model". Bare names starting with "claude" go to Anthropic. */
export function parseModel(spec: string, defaultProvider = 'anthropic'): { provider: string; model: string } {
  const i = spec.indexOf(':');
  if (i > 0) return { provider: spec.slice(0, i), model: spec.slice(i + 1) };
  return { provider: spec.startsWith('claude') ? 'anthropic' : defaultProvider, model: spec };
}

/** Built-in providers. Anything OpenAI-compatible can be added in qa.config.yaml → providers. */
export const BUILTIN_PROVIDERS: Record<string, ProviderConfig> = {
  anthropic: { type: 'anthropic', apiKeyEnv: 'ANTHROPIC_API_KEY' },
  openai: { type: 'openai-compatible', baseURL: 'https://api.openai.com/v1', apiKeyEnv: 'OPENAI_API_KEY' },
  ollama: { type: 'openai-compatible', baseURL: 'http://localhost:11434/v1' },
};

class AnthropicProvider implements LlmProvider {
  name = 'anthropic';
  private client?: Anthropic;
  constructor(private conf: ProviderConfig) {}
  async complete(req: LlmRequest): Promise<string> {
    const keyEnv = this.conf.apiKeyEnv ?? 'ANTHROPIC_API_KEY';
    if (!process.env[keyEnv]) throw new Error(`${keyEnv} is not set (needed for model ${req.model})`);
    this.client ??= new Anthropic({ apiKey: process.env[keyEnv], ...(this.conf.baseURL ? { baseURL: this.conf.baseURL } : {}) });
    const res = await this.client.messages.create({
      model: parseModel(req.model).model,
      max_tokens: 8000,
      system: req.system,
      messages: [{ role: 'user', content: req.prompt }],
    });
    return res.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
  }
}

/** Works with OpenAI, Azure OpenAI-compatible gateways, Groq, Together, OpenRouter, vLLM, LM Studio, Ollama… */
class OpenAICompatibleProvider implements LlmProvider {
  constructor(public name: string, private conf: ProviderConfig) {}
  async complete(req: LlmRequest): Promise<string> {
    const key = this.conf.apiKeyEnv ? process.env[this.conf.apiKeyEnv] : undefined;
    if (this.conf.apiKeyEnv && !key) throw new Error(`${this.conf.apiKeyEnv} is not set (needed for model ${req.model})`);
    const res = await fetch(this.conf.baseURL!.replace(/\/$/, '') + '/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}), ...(this.conf.headers ?? {}) },
      body: JSON.stringify({
        model: parseModel(req.model).model,
        messages: [{ role: 'system', content: req.system }, { role: 'user', content: req.prompt }],
        temperature: 0.2,
      }),
      signal: AbortSignal.timeout(this.conf.timeoutMs ?? 300_000),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${this.name} HTTP ${res.status}: ${text.slice(0, 300)}`);
    const json = JSON.parse(text);
    return json.choices?.[0]?.message?.content ?? '';
  }
}

/**
 * Scripted provider: loads <project>/qa/mock-llm.mjs, whose default export receives the request
 * and returns a string or object. Used for the offline demo and for deterministic CI of the agent
 * itself. Only active with QA_LLM=scripted, or for models written as "scripted:<anything>".
 */
class ScriptedProvider implements LlmProvider {
  name = 'scripted';
  private fn?: (req: LlmRequest) => unknown;
  constructor(private root: string) {}
  async complete(req: LlmRequest): Promise<string> {
    if (!this.fn) {
      const file = path.join(this.root, 'qa', 'mock-llm.mjs');
      if (!fs.existsSync(file)) throw new Error(`scripted provider needs ${file}`);
      this.fn = (await import(pathToFileURL(file).href)).default;
    }
    const out = await this.fn!(req);
    return typeof out === 'string' ? out : JSON.stringify(out);
  }
}

/**
 * Routes each request to the provider named in its model spec, and falls back through
 * cfg.models.fallback if a call fails (rate limit, outage, missing key…).
 */
export class ModelRouter implements LlmProvider {
  name = 'router';
  private providers = new Map<string, LlmProvider>();
  /** Model that actually answered the last request, after any fallback. */
  lastUsed = '';
  constructor(private cfg: QaConfig) {}

  private provider(name: string): LlmProvider {
    if (process.env.QA_LLM === 'scripted') name = 'scripted';
    let p = this.providers.get(name);
    if (p) return p;
    if (name === 'scripted') p = new ScriptedProvider(this.cfg.root);
    else {
      const conf = this.cfg.providers[name] ?? BUILTIN_PROVIDERS[name];
      if (!conf) throw new Error(`Unknown model provider "${name}". Add it under "providers:" in qa.config.yaml`);
      p = conf.type === 'anthropic' ? new AnthropicProvider(conf) : new OpenAICompatibleProvider(name, conf);
    }
    this.providers.set(name, p);
    return p;
  }

  async complete(req: LlmRequest): Promise<string> {
    const chain = [req.model, ...this.cfg.models.fallback.filter((m) => m !== req.model)];
    const errors: string[] = [];
    for (const model of chain) {
      try {
        const out = await this.provider(parseModel(model).provider).complete({ ...req, model });
        if (model !== req.model) log.warn(`${req.role}: ${req.model} failed, answered by fallback ${model}`);
        this.lastUsed = model;
        return out;
      } catch (e) {
        errors.push(`${model}: ${(e as Error).message}`);
      }
    }
    throw new Error(`All models failed for ${req.role}:\n  ${errors.join('\n  ')}`);
  }
}

export function getProvider(cfg: QaConfig): ModelRouter {
  return new ModelRouter(cfg);
}

/** Model for a role: --model override > role-specific > default. */
export function modelFor(cfg: QaConfig, role: Role): string {
  return process.env.QA_MODEL_OVERRIDE ?? cfg.models[role] ?? (role === 'judge' ? cfg.models.judge : cfg.models.default);
}

/** Ask for JSON, extract it robustly, and retry once with a repair instruction. */
export async function completeJson<T>(llm: LlmProvider, req: LlmRequest): Promise<T> {
  const ask = async (r: LlmRequest) => {
    const text = await llm.complete(r);
    // QA_DEBUG_PROMPTS=<dir> records every prompt/response so humans can inspect exactly
    // what the agents were told (policy, learned skills, precedent) and what they answered.
    const dir = process.env.QA_DEBUG_PROMPTS;
    if (dir) {
      fs.mkdirSync(dir, { recursive: true });
      const tag = [r.role, r.meta?.agent, Date.now()].filter(Boolean).join('-');
      fs.writeFileSync(path.join(dir, tag + '.md'), `# ${r.role} (${r.model})\n\n## System\n${r.system}\n\n## Prompt\n${r.prompt}\n\n## Response\n${text}\n`);
    }
    return extractJson<T>(text);
  };
  try {
    return await ask(req);
  } catch (e) {
    if (/All models failed/.test((e as Error).message)) throw e;
    return await ask({ ...req, prompt: req.prompt + `\n\nYour previous reply was not valid JSON (${(e as Error).message}). Reply with ONLY one JSON object.` });
  }
}

export function extractJson<T>(text: string): T {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = fenced ? fenced[1] : text;
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end < start) throw new Error('no JSON object found');
  return JSON.parse(body.slice(start, end + 1)) as T;
}
