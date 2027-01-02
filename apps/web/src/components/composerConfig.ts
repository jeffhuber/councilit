import type { DeliberationDepth, ProblemCategory, SeatConfig } from '@councilit/shared';

export type HostedProviderSource = 'direct' | 'vercel_ai_gateway' | 'openrouter' | 'none';

export interface CapabilitiesInfo {
  googleSignInEnabled: boolean;
  runnerOnline: boolean;
  hostedProviders: { anthropic: boolean; openai: boolean; google: boolean };
  hostedProviderSources?: Record<'anthropic' | 'openai' | 'google', HostedProviderSource>;
  effectiveHostedModels?: { anthropic: string; openai: string; google: string };
  xaiConfigured?: boolean;
  xaiAutoEnabled?: boolean;
  xaiModel?: string;
  maxHostedBudgetCapUsd?: number;
  runnerStatus?: {
    online: boolean;
    version?: string | null;
    hostname?: string | null;
    connectedAt?: string | null;
    lastSeenAt?: string | null;
    capabilities?: { claude?: boolean; agy?: boolean; codex?: boolean; ollama?: boolean; ollamaModels?: string[] } | null;
  };
  hostedSpendLimits?: {
    workspaceDailyCapUsd: number;
    globalDailyCapUsd: number;
    globalDailyCapReached: boolean;
  };
}

export type SeatPreset = 'hosted_cloud' | 'local_runner' | 'offline_ollama' | 'mcp_connected';
export type RunnerChairChoice = 'devin-council-bot' | 'claude-code' | 'antigravity' | 'codex' | 'ollama-chair';

const SAFE_OLLAMA_MODEL_RE = /^[a-zA-Z0-9._:-]{1,120}$/;
const CLOUD_OLLAMA_TAG_RE = /(?:^|[:/._-])cloud(?:$|[:/._-])/i;

export const getOllamaFamily = (modelId: string): string => modelId.trim().toLowerCase().split(':')[0] ?? '';
export const isConcreteOllamaFamily = (family: string): boolean => family.length > 0 && family !== 'vendor-managed' && family !== 'default';

export function validateLocalOllamaSlug(raw: string): string | null {
  const m = raw.trim();
  if (!m || !SAFE_OLLAMA_MODEL_RE.test(m)) return `Invalid Ollama model '${m}'. Use local tags like qwen2.5:14b.`;
  if (CLOUD_OLLAMA_TAG_RE.test(m)) return `Cloud-routed Ollama tag '${m}' is not allowed in 100% offline local mode.`;
  if (!isConcreteOllamaFamily(getOllamaFamily(m))) return `Specify a concrete local Ollama model name (not '${m}').`;
  return null;
}

export function pickDefaultOllamaModels(models: string[], max = 3): string[] {
  const picked: string[] = [];
  const seenFamilies = new Set<string>();
  for (const m of models) {
    if (picked.length >= max) break;
    if (validateLocalOllamaSlug(m)) continue;
    const fam = getOllamaFamily(m);
    if (!seenFamilies.has(fam)) { seenFamilies.add(fam); picked.push(m); }
  }
  return picked;
}

export function parseCustomOllamaInput(raw: string): string[] {
  return Array.from(new Set(raw.split(',').map((s) => s.trim()).filter(Boolean)));
}

export function getHostedGatewayNote(sources?: CapabilitiesInfo['hostedProviderSources']): string | null {
  if (!sources) return null;
  const vals = Object.values(sources);
  const hasVercel = vals.includes('vercel_ai_gateway');
  const hasOpenRouter = vals.includes('openrouter');
  if (hasVercel && hasOpenRouter) return 'Routed via Vercel AI Gateway & OpenRouter';
  return hasVercel ? 'Routed via Vercel AI Gateway' : hasOpenRouter ? 'Routed via OpenRouter' : null;
}

export interface StarterTemplate {
  label: string;
  subtitle: string;
  category: ProblemCategory;
  title: string;
  problem: string;
  constraints: string;
  depth: DeliberationDepth;
}

export const STARTER_TEMPLATES: StarterTemplate[] = [
  {
    label: 'UI / UX Design & Prototype',
    subtitle: 'Drop screenshots or HTML mockups — get independent live prototypes + Blind Vote',
    category: 'ui_design',
    title: 'Redesign onboarding & capture guidance',
    problem: 'Review the attached screenshots, candidate photos, and HTML mockup. Improve the copy clarity, visual hierarchy, and interactive animation, and produce a polished standalone HTML prototype.',
    constraints: 'Desktop + mobile responsive\nZero external CDN links; embed uploaded photos via placeholders',
    depth: 'thorough',
  },
  {
    label: 'Major Purchase Comparison',
    subtitle: 'Weigh 3–5 real contenders on total cost & trade-offs',
    category: 'consumer',
    title: 'Best choice under my budget',
    problem: 'Compare the top 3 contenders for this purchase, quantify 3-year total cost of ownership, flag hidden downsides, and recommend a primary pick plus runner-up.',
    constraints: 'Hard budget cap\nMust be reliable long-term',
    depth: 'thorough',
  },
  {
    label: 'Build vs. Buy Architecture',
    subtitle: 'Technical trade-offs, lock-in, and migration risks',
    category: 'code_review',
    title: 'Architecture decision memo',
    problem: 'Evaluate our build vs. buy options across engineering effort, operational risk, vendor lock-in, and 12-month scalability. Recommend one clear path.',
    constraints: 'Minimize ongoing maintenance\nReversible within 1 quarter if assumptions fail',
    depth: 'thorough',
  },
  {
    label: 'Strategy & High-Stakes Trade-off',
    subtitle: 'Stress-test assumptions with adversarial peer critique',
    category: 'strategy',
    title: 'Strategic recommendation',
    problem: 'Analyze the core strategic trade-offs, surface blind spots or hidden failure modes, and identify what single piece of evidence would change the decision.',
    constraints: 'Actionable within 30 days',
    depth: 'thorough',
  },
  {
    label: 'Weekend / Family Plan',
    subtitle: 'Fast 3-model synthesis for travel, events, or logistics',
    category: 'general',
    title: '3-day trip itinerary & budget',
    problem: 'Recommend the best 3-day destination and itinerary balancing travel time, lodging quality, and memorable activities.',
    constraints: 'Direct flights or <= 4hr drive\nKid/family-friendly pace',
    depth: 'quick',
  },
];

export interface BuildSeatsOptions {
  hostedProviders?: CapabilitiesInfo['hostedProviders'];
  effectiveHostedModels?: CapabilitiesInfo['effectiveHostedModels'];
  xaiAutoEnabled?: boolean;
  xaiModel?: string;
  runnerChairChoice?: RunnerChairChoice;
  ollamaModels?: string[];
  ollamaChairModel?: string;
}

export function buildSeats(
  preset: SeatPreset,
  options: BuildSeatsOptions = {},
): {
  chairSeatId: string;
  seats: SeatConfig[];
  allowPaidCloudSeats: boolean;
  budgetCapUsd: number;
} {
  const { hostedProviders, effectiveHostedModels, runnerChairChoice = 'devin-council-bot', ollamaModels = [], ollamaChairModel } = options;
  if (preset === 'hosted_cloud') {
    const models = {
      anthropic: effectiveHostedModels?.anthropic || 'vendor-managed',
      openai: effectiveHostedModels?.openai || 'vendor-managed',
      google: effectiveHostedModels?.google || 'vendor-managed',
      xai: options.xaiModel || 'grok-4',
    };
    const chairVendor = hostedProviders?.anthropic
      ? 'anthropic'
      : hostedProviders?.openai
        ? 'openai'
        : hostedProviders?.google
          ? 'google'
          : options.xaiAutoEnabled
            ? 'xai'
            : 'anthropic';
    const seats: SeatConfig[] = [
      { seatId: 'hub-chair', displayName: 'Hub Chair', vendor: chairVendor, modelId: models[chairVendor], wakeMode: 'byok_api', role: 'chair', leaseSeconds: 300 },
    ];
    if (!hostedProviders || hostedProviders.anthropic) {
      seats.push({ seatId: 'cloud-claude', displayName: 'Claude', vendor: 'anthropic', modelId: models.anthropic, wakeMode: 'byok_api', role: 'proposer', leaseSeconds: 300 });
    }
    if (!hostedProviders || hostedProviders.openai) {
      seats.push({ seatId: 'cloud-openai', displayName: 'OpenAI', vendor: 'openai', modelId: models.openai, wakeMode: 'byok_api', role: 'proposer', leaseSeconds: 300 });
    }
    if (!hostedProviders || hostedProviders.google) {
      seats.push({ seatId: 'cloud-gemini', displayName: 'Gemini', vendor: 'google', modelId: models.google, wakeMode: 'byok_api', role: 'proposer', leaseSeconds: 300 });
    }
    if (options.xaiAutoEnabled) {
      seats.push({ seatId: 'cloud-grok', displayName: 'Grok (xAI)', vendor: 'xai', modelId: options.xaiModel || 'grok-4', wakeMode: 'byok_api', role: 'proposer', leaseSeconds: 300 });
    }
    return { chairSeatId: 'hub-chair', allowPaidCloudSeats: true, budgetCapUsd: 10, seats };
  }
  if (preset === 'offline_ollama') {
    const chairModel = ollamaChairModel && !validateLocalOllamaSlug(ollamaChairModel) ? ollamaChairModel : ollamaModels[0];
    if (!chairModel || ollamaModels.length === 0) throw new Error('Select or enter at least one local Ollama model.');
    return {
      chairSeatId: 'ollama-chair',
      allowPaidCloudSeats: false,
      budgetCapUsd: 0,
      seats: [
        { seatId: 'ollama-chair', displayName: `Ollama Chair (${chairModel})`, vendor: 'ollama', modelId: chairModel, wakeMode: 'push_runner', role: 'chair', leaseSeconds: 600 },
        ...ollamaModels.map((modelId, idx): SeatConfig => ({ seatId: `ollama-${idx + 1}`, displayName: modelId, vendor: 'ollama', modelId, wakeMode: 'push_runner', role: 'proposer', leaseSeconds: 600 })),
      ],
    };
  }
  if (preset === 'local_runner') {
    let chairSeat: SeatConfig;
    if (runnerChairChoice === 'claude-code') {
      chairSeat = { seatId: 'claude-chair', displayName: 'Claude Code (Chair)', vendor: 'anthropic', modelId: 'vendor-managed', wakeMode: 'push_runner', role: 'chair', leaseSeconds: 600 };
    } else if (runnerChairChoice === 'antigravity') {
      chairSeat = { seatId: 'antigravity-chair', displayName: 'Antigravity CLI (Chair)', vendor: 'google', modelId: 'vendor-managed', wakeMode: 'push_runner', role: 'chair', leaseSeconds: 600 };
    } else if (runnerChairChoice === 'codex') {
      chairSeat = { seatId: 'codex-chair', displayName: 'Codex CLI (Chair)', vendor: 'openai', modelId: 'vendor-managed', wakeMode: 'push_runner', role: 'chair', leaseSeconds: 600 };
    } else if (runnerChairChoice === 'ollama-chair') {
      if (!ollamaChairModel || validateLocalOllamaSlug(ollamaChairModel)) {
        throw new Error('Selected Local Ollama Chair is unavailable. Start Ollama on your runner or pick another Chair.');
      }
      chairSeat = { seatId: 'ollama-chair', displayName: `Ollama Chair (${ollamaChairModel})`, vendor: 'ollama', modelId: ollamaChairModel, wakeMode: 'push_runner', role: 'chair', leaseSeconds: 600 };
    } else {
      chairSeat = { seatId: 'devin-council-bot', displayName: 'Devin Orchestrator', vendor: 'cognition', modelId: 'devin-bot', wakeMode: 'push_devin_api', role: 'chair', leaseSeconds: 900 };
    }
    return {
      chairSeatId: chairSeat.seatId,
      allowPaidCloudSeats: false,
      budgetCapUsd: 0,
      seats: [
        chairSeat,
        { seatId: 'claude-code', displayName: 'Claude Code', vendor: 'anthropic', modelId: 'vendor-managed', wakeMode: 'push_runner', role: 'proposer', leaseSeconds: 600 },
        { seatId: 'codex', displayName: 'Codex CLI', vendor: 'openai', modelId: 'vendor-managed', wakeMode: 'push_runner', role: 'proposer', leaseSeconds: 600 },
        { seatId: 'antigravity', displayName: 'Antigravity CLI', vendor: 'google', modelId: 'vendor-managed', wakeMode: 'push_runner', role: 'proposer', leaseSeconds: 600 },
      ],
    };
  }
  return {
    chairSeatId: 'devin-council-bot',
    allowPaidCloudSeats: false,
    budgetCapUsd: 0,
    seats: [
      { seatId: 'devin-council-bot', displayName: 'Devin Orchestrator', vendor: 'cognition', modelId: 'devin-bot', wakeMode: 'push_devin_api', role: 'chair', leaseSeconds: 900 },
      { seatId: 'claude', displayName: 'Claude (MCP)', vendor: 'anthropic', modelId: 'vendor-managed', wakeMode: 'manual', role: 'proposer', leaseSeconds: 600 },
      { seatId: 'chatgpt', displayName: 'ChatGPT (MCP)', vendor: 'openai', modelId: 'vendor-managed', wakeMode: 'manual', role: 'proposer', leaseSeconds: 600 },
      { seatId: 'antigravity', displayName: 'Antigravity', vendor: 'google', modelId: 'vendor-managed', wakeMode: 'manual', role: 'proposer', leaseSeconds: 600 },
    ],
  };
}
