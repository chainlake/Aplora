'use client';

// Brand logo for an AI provider, rendered from the shared
// `provider-icons.svg` sprite — the same source the AI Settings page uses.
// Falls back to the caller's `Icon` when no symbol exists for the slug.

import { cn } from '@/lib/utils';

import { PROVIDER_BRAND_COLORS } from '@/components/provider-brand-colors';

/** Sprite symbol ids known to exist in `public/provider-icons.svg`. Anything
 *  outside this set renders nothing, so resolve callers must check first. */
const KNOWN_SLUGS = new Set([
  'anthropic',
  'openai',
  'deepseek',
  'google',
  'opencode',
  'opencode-go',
  'openrouter',
  'xai',
  'groq',
  'mistral',
  'minimax',
  'moonshotai',
  'zhipuai',
  'cohere',
  'alibaba',
  'siliconflow',
  'azure',
  'ollama-cloud',
  'stepfun',
  'llama',
  'github-copilot',
  'vercel',
  'perplexity',
  'poe',
  'nvidia',
  'novita-ai',
  'nebius',
  'togetherai',
  'fireworks-ai',
  'cerebras',
  'chutes',
  'venice',
  'v0',
  'vultr',
  'wandb',
  'xiaomi',
  'qiniu-ai',
  'modelscope',
  'huggingface',
  'helicone',
  'digitalocean',
  'deepinfra',
  'baseten',
  'jiekou',
  'kilo',
  'kuae-cloud-coding-plan',
  'lucidquery',
  'meganova',
  'moark',
  'morph',
  'nano-gpt',
  'nova',
  'iflowcn',
  'inception',
  'fastrouter',
  'friendli',
  'cortecs',
  'cloudflare-ai-gateway',
  'cloudflare-workers-ai',
  'alibaba-cn',
  'amazon-bedrock',
  'bailing',
  'upstage',
  'synthetic',
  'submodel',
  'stackit',
  'scaleway',
  'sap-ai-core',
  'requesty',
  'privatemode-ai',
  'minimax-cn',
  'lmstudio'
]);

/** Provider-name aliases that don't match a sprite id verbatim. */
const PROVIDER_ALIASES: Record<string, string> = {
  moonshot: 'moonshotai',
  kimi: 'moonshotai',
  zhipu: 'zhipuai',
  glm: 'zhipuai',
  minimaxai: 'minimax',
  ollama: 'ollama-cloud',
  bedrock: 'amazon-bedrock',
  vertex: 'google',
  gemini: 'google',
  opencodego: 'opencode-go'
};

export function resolveProviderSlug(
  provider?: string | null,
  nativeSlug?: string | null
): string | undefined {
  const candidates = [nativeSlug, provider]
    .filter((value): value is string => typeof value === 'string' && value.length > 0)
    .map((value) =>
      value
        .trim()
        .toLowerCase()
        .replace(/[\s_]+/g, '-')
    );
  for (const candidate of candidates) {
    if (KNOWN_SLUGS.has(candidate)) return candidate;
    const aliased = PROVIDER_ALIASES[candidate];
    if (aliased && KNOWN_SLUGS.has(aliased)) return aliased;
  }
  return undefined;
}

export function ProviderLogo({ slug, className }: { slug: string; className?: string }) {
  const color = PROVIDER_BRAND_COLORS[slug];
  return (
    <svg
      width={16}
      height={16}
      aria-hidden='true'
      style={color ? { color, flexShrink: 0 } : { flexShrink: 0 }}
      className={cn('shrink-0', className)}
    >
      <use href={`/provider-icons.svg#${slug}`} />
    </svg>
  );
}
