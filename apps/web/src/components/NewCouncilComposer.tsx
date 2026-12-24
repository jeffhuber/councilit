import React, { useEffect, useRef, useState } from 'react';
import type {
  AllowedAttachmentMime,
  DataClass,
  DecisionMemoryMatch,
  DeliberationDepth,
  ProblemCategory,
  Project,
  SeatConfig,
  SensitiveMatch,
  WorkspaceId,
} from '@councilit/shared';
import { redactSensitiveData, scanSensitiveData } from '@councilit/shared/pii';
import { AlertTriangle, ArrowRight, ChevronDown, ChevronUp, Cpu, FileCode2, Globe, Link2, Mic, Paperclip, ShieldCheck, Sparkles, Square, X, Zap } from 'lucide-react';

export type HostedProviderSource = 'direct' | 'vercel_ai_gateway' | 'openrouter' | 'none';

export interface CapabilitiesInfo {
  googleSignInEnabled: boolean;
  runnerOnline: boolean;
  hostedProviders: { anthropic: boolean; openai: boolean; google: boolean };
  hostedProviderSources?: Record<'anthropic' | 'openai' | 'google', HostedProviderSource>;
  effectiveHostedModels?: { anthropic: string; openai: string; google: string };
  maxHostedBudgetCapUsd?: number;
  runnerStatus?: {
    online: boolean;
    version?: string | null;
    hostname?: string | null;
    capabilities?: { claude?: boolean; agy?: boolean; codex?: boolean; ollama?: boolean; ollamaModels?: string[] } | null;
  };
}

const MAX_ATTACHMENTS_PER_COUNCIL = 6;
const MAX_ATTACHMENT_BYTES = 4 * 1024 * 1024;
const MAX_VIDEO_UPLOAD_BYTES = 25 * 1024 * 1024;
const MAX_COUNCIL_ATTACHMENTS_BYTES = 12 * 1024 * 1024;
const VIDEO_MIME_SET = new Set<string>(['video/mp4', 'video/webm', 'video/quicktime']);
const VISION_MIME_SET = new Set<string>(['image/jpeg', 'image/png', 'image/webp']);
const ALLOWED_MIME_SET = new Set<string>([
  'image/jpeg', 'image/png', 'image/webp', 'application/pdf',
  'text/html', 'text/plain', 'text/markdown', 'text/css', 'application/json', 'image/svg+xml',
]);

interface PendingAttachment {
  filename: string;
  mimeType: AllowedAttachmentMime;
  contentBase64: string;
  sizeBytes: number;
  previewUrl?: string;
}

function inferVideoMime(file: File): 'video/mp4' | 'video/webm' | 'video/quicktime' | null {
  if (VIDEO_MIME_SET.has(file.type)) return file.type as 'video/mp4' | 'video/webm' | 'video/quicktime';
  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  if (ext === 'mp4') return 'video/mp4';
  if (ext === 'webm') return 'video/webm';
  if (ext === 'mov') return 'video/quicktime';
  return null;
}

function inferMime(file: File): AllowedAttachmentMime | null {
  if (ALLOWED_MIME_SET.has(file.type)) return file.type as AllowedAttachmentMime;
  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  const byExt: Record<string, AllowedAttachmentMime> = {
    jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', pdf: 'application/pdf',
    html: 'text/html', htm: 'text/html', svg: 'image/svg+xml', md: 'text/markdown',
    txt: 'text/plain', css: 'text/css', json: 'application/json',
  };
  return byExt[ext] ?? null;
}

function readFileAsBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const s = typeof reader.result === 'string' ? reader.result : '';
      const idx = s.indexOf(',');
      resolve(idx >= 0 ? s.slice(idx + 1) : s);
    };
    reader.onerror = () => reject(new Error('Failed to read file'));
    reader.readAsDataURL(file);
  });
}

async function prepareBrowserFile(file: File): Promise<PendingAttachment> {
  const mimeType = inferMime(file);
  if (!mimeType) throw new Error(`Unsupported file type '${file.name}'. Use PDF, JPG, PNG, WebP, HTML, SVG, MD, CSS, JSON, or TXT.`);
  let blob: Blob = file;
  let finalMime: AllowedAttachmentMime = mimeType;
  let finalName = file.name;
  if (VISION_MIME_SET.has(mimeType) && file.size > 1_200_000) {
    const rawB64 = await readFileAsBase64(file);
    const img = new Image();
    await new Promise<void>((res, rej) => {
      img.onload = () => res();
      img.onerror = () => rej(new Error('Invalid image'));
      img.src = `data:${mimeType};base64,${rawB64}`;
    });
    const maxDim = 1600;
    const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(img.width * scale));
    canvas.height = Math.max(1, Math.round(img.height * scale));
    canvas.getContext('2d')?.drawImage(img, 0, 0, canvas.width, canvas.height);
    const targetMime: AllowedAttachmentMime = mimeType === 'image/png' ? 'image/png' : 'image/jpeg';
    const resized = await new Promise<Blob | null>((res) => canvas.toBlob(res, targetMime, 0.86));
    if (resized && resized.size < file.size) {
      blob = resized;
      finalMime = targetMime;
      if (targetMime === 'image/jpeg' && !/\.jpe?g$/i.test(finalName)) {
        finalName = finalName.replace(/\.[^.]+$/, '.jpg');
      }
    }
  }
  if (blob.size > MAX_ATTACHMENT_BYTES) throw new Error(`'${finalName}' exceeds the 4 MB per-file limit.`);
  const contentBase64 = await readFileAsBase64(blob);
  const previewUrl = VISION_MIME_SET.has(finalMime) ? `data:${finalMime};base64,${contentBase64}` : undefined;
  return { filename: finalName, mimeType: finalMime, contentBase64, sizeBytes: blob.size, previewUrl };
}

type SeatPreset = 'hosted_cloud' | 'mac_studio' | 'offline_ollama' | 'mcp_connected';
type MacChairChoice = 'devin-council-bot' | 'claude-code' | 'antigravity' | 'codex' | 'ollama-chair';

const SAFE_OLLAMA_MODEL_RE = /^[a-zA-Z0-9._:-]{1,120}$/;
const CLOUD_OLLAMA_TAG_RE = /(?:^|[:/._-])cloud(?:$|[:/._-])/i;
const getOllamaFamily = (modelId: string): string => modelId.trim().toLowerCase().split(':')[0] ?? '';
const isConcreteOllamaFamily = (family: string): boolean => family.length > 0 && family !== 'vendor-managed' && family !== 'default';

function validateLocalOllamaSlug(raw: string): string | null {
  const m = raw.trim();
  if (!m || !SAFE_OLLAMA_MODEL_RE.test(m)) return `Invalid Ollama model '${m}'. Use local tags like qwen2.5:14b.`;
  if (CLOUD_OLLAMA_TAG_RE.test(m)) return `Cloud-routed Ollama tag '${m}' is not allowed in 100% offline local mode.`;
  if (!isConcreteOllamaFamily(getOllamaFamily(m))) return `Specify a concrete local Ollama model name (not '${m}').`;
  return null;
}

function pickDefaultOllamaModels(models: string[], max = 3): string[] {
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

function parseCustomOllamaInput(raw: string): string[] {
  return Array.from(new Set(raw.split(',').map((s) => s.trim()).filter(Boolean)));
}

function getHostedGatewayNote(sources?: CapabilitiesInfo['hostedProviderSources']): string | null {
  if (!sources) return null;
  const vals = Object.values(sources);
  const hasVercel = vals.includes('vercel_ai_gateway');
  const hasOpenRouter = vals.includes('openrouter');
  if (hasVercel && hasOpenRouter) return 'Routed via Vercel AI Gateway & OpenRouter';
  return hasVercel ? 'Routed via Vercel AI Gateway' : hasOpenRouter ? 'Routed via OpenRouter' : null;
}

interface StarterTemplate {
  label: string;
  subtitle: string;
  category: ProblemCategory;
  title: string;
  problem: string;
  constraints: string;
  depth: DeliberationDepth;
}

const STARTER_TEMPLATES: StarterTemplate[] = [
  {
    label: 'UI / UX Design & Prototype',
    subtitle: 'Drop screenshots or HTML mockups — get 3 live prototypes + Blind Vote',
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

interface BuildSeatsOptions {
  hostedProviders?: CapabilitiesInfo['hostedProviders'];
  effectiveHostedModels?: CapabilitiesInfo['effectiveHostedModels'];
  macChairChoice?: MacChairChoice;
  ollamaModels?: string[];
  ollamaChairModel?: string;
}

function buildSeats(
  preset: SeatPreset,
  options: BuildSeatsOptions = {},
): {
  chairSeatId: string;
  seats: SeatConfig[];
  allowPaidCloudSeats: boolean;
  budgetCapUsd: number;
} {
  const { hostedProviders, effectiveHostedModels, macChairChoice = 'devin-council-bot', ollamaModels = [], ollamaChairModel } = options;
  if (preset === 'hosted_cloud') {
    const models = {
      anthropic: effectiveHostedModels?.anthropic || 'vendor-managed',
      openai: effectiveHostedModels?.openai || 'vendor-managed',
      google: effectiveHostedModels?.google || 'vendor-managed',
    };
    const chairVendor = hostedProviders?.anthropic ? 'anthropic' : hostedProviders?.openai ? 'openai' : 'google';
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
  if (preset === 'mac_studio') {
    let chairSeat: SeatConfig;
    if (macChairChoice === 'claude-code') {
      chairSeat = { seatId: 'claude-chair', displayName: 'Claude Code (Chair)', vendor: 'anthropic', modelId: 'vendor-managed', wakeMode: 'push_runner', role: 'chair', leaseSeconds: 600 };
    } else if (macChairChoice === 'antigravity') {
      chairSeat = { seatId: 'antigravity-chair', displayName: 'Antigravity CLI (Chair)', vendor: 'google', modelId: 'vendor-managed', wakeMode: 'push_runner', role: 'chair', leaseSeconds: 600 };
    } else if (macChairChoice === 'codex') {
      chairSeat = { seatId: 'codex-chair', displayName: 'Codex CLI (Chair)', vendor: 'openai', modelId: 'vendor-managed', wakeMode: 'push_runner', role: 'chair', leaseSeconds: 600 };
    } else if (macChairChoice === 'ollama-chair') {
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

interface Props {
  workspace: WorkspaceId;
  ownerKey: string;
  projects: Project[];
  defaultProjectId: string | null;
  capabilities: CapabilitiesInfo | null;
  onCreate: (payload: Record<string, unknown>) => Promise<void>;
}

export function NewCouncilComposer({ workspace, ownerKey, projects, defaultProjectId, capabilities, onCreate }: Props) {
  const hostedCount = capabilities
    ? Number(capabilities.hostedProviders.anthropic) + Number(capabilities.hostedProviders.openai) + Number(capabilities.hostedProviders.google)
    : 0;
  const hostedAvailable = hostedCount > 0;
  const gatewayNote = getHostedGatewayNote(capabilities?.hostedProviderSources);
  const isRunnerOnline = capabilities?.runnerStatus?.online ?? capabilities?.runnerOnline ?? false;
  const runnerCaps = isRunnerOnline ? (capabilities?.runnerStatus?.capabilities ?? null) : null;
  const discoveredOllamaModels = Array.from(
    new Set((runnerCaps?.ollamaModels ?? []).map((m) => m.trim()).filter((m) => !validateLocalOllamaSlug(m))),
  );
  const discoveredOllamaKey = discoveredOllamaModels.join('\n');
  const defaultPreset: SeatPreset =
    workspace === 'personal'
      ? isRunnerOnline
        ? 'mac_studio'
        : hostedAvailable
          ? 'hosted_cloud'
          : 'mac_studio'
      : hostedAvailable
        ? 'hosted_cloud'
        : 'mcp_connected';

  const [title, setTitle] = useState('');
  const [problem, setProblem] = useState('');
  const [category, setCategory] = useState<ProblemCategory>('general');
  const [projectId, setProjectId] = useState<string>(defaultProjectId ?? '');
  const [depth, setDepth] = useState<DeliberationDepth>('thorough');
  const [preset, setPreset] = useState<SeatPreset>(defaultPreset);
  const [dataClass, setDataClass] = useState<DataClass>('personal_nonsensitive');
  const [enableWebGrounding, setEnableWebGrounding] = useState<boolean>(false);
  const [constraintsText, setConstraintsText] = useState('');
  const [selectedDiscoveredOllama, setSelectedDiscoveredOllama] = useState<string[]>(() =>
    pickDefaultOllamaModels(discoveredOllamaModels),
  );
  const [customOllamaInput, setCustomOllamaInput] = useState('');
  const [macChairChoice, setMacChairChoice] = useState<MacChairChoice>('devin-council-bot');
  const [ollamaChairModel, setOllamaChairModel] = useState<string>('');
  const ollamaTouchedRef = useRef(false);
  const [sensitiveMatches, setSensitiveMatches] = useState<Array<{ kind: string; label: string; preview: string; field: string }>>([]);
  const [serverAckHash, setServerAckHash] = useState<string | null>(null);
  const scanEpochRef = useRef(0);
  const invalidateScan = () => {
    scanEpochRef.current += 1;
    setSensitiveMatches([]);
    setServerAckHash(null);
  };
  useEffect(() => {
    setProjectId(defaultProjectId ?? '');
    invalidateScan();
  }, [defaultProjectId]);
  useEffect(() => {
    ollamaTouchedRef.current = false;
    setSelectedDiscoveredOllama(pickDefaultOllamaModels(discoveredOllamaModels));
    setOllamaChairModel('');
  }, [workspace]);
  useEffect(() => {
    setSelectedDiscoveredOllama((prev) =>
      ollamaTouchedRef.current ? prev.filter((m) => discoveredOllamaModels.includes(m)) : pickDefaultOllamaModels(discoveredOllamaModels),
    );
  }, [discoveredOllamaKey]);
  const customOllamaModels = parseCustomOllamaInput(customOllamaInput);
  const customOllamaError = customOllamaModels.map(validateLocalOllamaSlug).find((e): e is string => Boolean(e)) ?? null;
  const effectiveOllamaModels = Array.from(new Set([...selectedDiscoveredOllama, ...customOllamaModels]));
  const validOllamaModels = effectiveOllamaModels.filter((m) => !validateLocalOllamaSlug(m));
  const ollamaChairChoices = Array.from(new Set([...validOllamaModels, ...discoveredOllamaModels]));
  const effectiveOfflineChairModel = ollamaChairModel && ollamaChairChoices.includes(ollamaChairModel) ? ollamaChairModel : (validOllamaModels[0] ?? discoveredOllamaModels[0] ?? '');
  const distinctOllamaFamilies = new Set(
    [...validOllamaModels, ...(effectiveOfflineChairModel ? [effectiveOfflineChairModel] : [])]
      .map(getOllamaFamily)
      .filter(isConcreteOllamaFamily),
  );
  const effectiveMacOllamaChairModel = ollamaChairModel && discoveredOllamaModels.includes(ollamaChairModel) ? ollamaChairModel : (discoveredOllamaModels[0] ?? '');
  const macChairUnavailableReason =
    macChairChoice === 'ollama-chair' && !effectiveMacOllamaChairModel
      ? 'Selected Local Ollama Chair is unavailable (no local Ollama models detected). Start Ollama on your runner or pick another Chair.'
      : macChairChoice === 'claude-code' && runnerCaps?.claude === false
        ? 'Local Claude Code CLI is not detected on your online runner. Pick another Chair or install claude.'
        : macChairChoice === 'antigravity' && runnerCaps?.agy === false
          ? 'Local Antigravity CLI is not detected on your online runner. Pick another Chair or install agy.'
          : macChairChoice === 'codex' && runnerCaps?.codex === false
            ? 'Local Codex CLI is not detected on your online runner. Pick another Chair or install codex.'
            : null;
  const selectedProject = projects.find((p) => p.id === projectId) ?? null;
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const attachmentsRef = useRef<PendingAttachment[]>([]);
  attachmentsRef.current = attachments;
  const [urlInput, setUrlInput] = useState('');
  const [fetchingUrl, setFetchingUrl] = useState(false);
  const fetchingUrlRef = useRef(false);
  const [preparingFiles, setPreparingFiles] = useState(0);
  const [extractingVideo, setExtractingVideo] = useState(0);
  const extractingVideoRef = useRef(false);
  const [dragOver, setDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [includeDecisionMemory, setIncludeDecisionMemory] = useState(false);
  const [memoryMatches, setMemoryMatches] = useState<DecisionMemoryMatch[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [voiceState, setVoiceState] = useState<'idle' | 'listening' | 'transcribing'>('idle');
  const voiceStopRef = useRef<(() => void) | null>(null), voiceStartingRef = useRef(false), unmountedRef = useRef(false), dataClassRef = useRef<DataClass>(dataClass), presetRef = useRef<SeatPreset>(preset);
  dataClassRef.current = dataClass; presetRef.current = preset;
  const voiceBlocked = () => dataClassRef.current === 'confidential' || presetRef.current === 'offline_ollama';
  useEffect(() => { unmountedRef.current = false; return () => { unmountedRef.current = true; voiceStopRef.current?.(); }; }, []);
  useEffect(() => { if (voiceBlocked() && voiceState === 'listening') voiceStopRef.current?.(); }, [dataClass, preset, voiceState]);
  const appendVoiceText = (text: string) => { const clean = text.trim(); if (!clean) return; setProblem((prev) => (prev.trim() ? `${prev.trimEnd()} ${clean}` : clean)); invalidateScan(); };
  const handleVoiceToggle = async () => {
    if (voiceState === 'transcribing') return;
    if (voiceState === 'listening') { voiceStopRef.current?.(); return; }
    setErrorMsg(null);
    if (dataClassRef.current === 'confidential') { setErrorMsg('Voice dictation is disabled for confidential councils.'); return; }
    if (presetRef.current === 'offline_ollama') { setErrorMsg('Voice dictation is disabled in 100% offline local mode.'); return; }
    type SpeechRec = { lang: string; continuous: boolean; interimResults: boolean; onresult: ((e: { resultIndex: number; results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> }) => void) | null; onerror: ((e: { error?: string }) => void) | null; onend: (() => void) | null; start: () => void; stop: () => void };
    const win = window as unknown as { SpeechRecognition?: new () => SpeechRec; webkitSpeechRecognition?: new () => SpeechRec };
    const SpeechCtor = win.SpeechRecognition ?? win.webkitSpeechRecognition;
    if (SpeechCtor) {
      const rec = new SpeechCtor(); rec.lang = navigator.language || 'en-US'; rec.continuous = true; rec.interimResults = false;
      rec.onresult = (e) => { if (voiceBlocked()) return; let s = ''; for (let i = e.resultIndex; i < e.results.length; i += 1) if (e.results[i]?.isFinal) s += `${e.results[i][0]?.transcript ?? ''} `; appendVoiceText(s); };
      rec.onerror = (e) => { if (!unmountedRef.current && e.error !== 'aborted') setErrorMsg(`Voice input error: ${e.error ?? 'unavailable'}`); };
      rec.onend = () => { voiceStopRef.current = null; if (!unmountedRef.current) setVoiceState('idle'); };
      voiceStopRef.current = () => { try { rec.stop(); } catch { /* ignore */ } };
      setVoiceState('listening');
      try { rec.start(); } catch { voiceStopRef.current = null; setVoiceState('idle'); setErrorMsg('Unable to start browser speech recognition.'); }
      return;
    }
    if (presetRef.current !== 'hosted_cloud') { setErrorMsg('Cloud Whisper fallback requires Fast Cloud API preset (or a browser with SpeechRecognition).'); return; }
    if (typeof MediaRecorder === 'undefined' || !navigator.mediaDevices?.getUserMedia) { setErrorMsg('Voice input is not supported in this browser.'); return; }
    if (voiceStartingRef.current) return;
    voiceStartingRef.current = true;
    let stream: MediaStream | null = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (unmountedRef.current || voiceBlocked() || presetRef.current !== 'hosted_cloud') { stream.getTracks().forEach((t) => t.stop()); return; }
      const activeStream = stream;
      const mimeType = ['audio/webm', 'audio/mp4', 'audio/ogg', 'audio/wav'].find((m) => MediaRecorder.isTypeSupported(m)) ?? 'audio/webm';
      const recorder = new MediaRecorder(activeStream, MediaRecorder.isTypeSupported(mimeType) ? { mimeType } : undefined), chunks: Blob[] = [];
      recorder.ondataavailable = (ev) => { if (ev.data.size > 0) chunks.push(ev.data); };
      recorder.onstop = async () => {
        activeStream.getTracks().forEach((t) => t.stop()); voiceStopRef.current = null;
        if (unmountedRef.current) return;
        if (voiceBlocked() || presetRef.current !== 'hosted_cloud') { setVoiceState('idle'); setErrorMsg('Cloud voice transcription is disabled for confidential or non-cloud councils.'); return; }
        const blob = new Blob(chunks, { type: (recorder.mimeType || mimeType).split(';')[0] });
        if (blob.size === 0 || blob.size > 6 * 1024 * 1024) { setVoiceState('idle'); if (blob.size > 6 * 1024 * 1024) setErrorMsg('Voice recording exceeds the 6 MB limit.'); return; }
        setVoiceState('transcribing');
        try {
          const res = await fetch('/api/attachments/transcribe-audio', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json', ...(ownerKey ? { Authorization: `Bearer ${ownerKey}` } : {}) }, body: JSON.stringify({ mimeType: blob.type || mimeType, contentBase64: await readFileAsBase64(blob), dataClass: dataClassRef.current }) });
          const body = (await res.json().catch(() => ({}))) as { transcript?: string; error?: string };
          if (!res.ok) throw new Error(body.error ?? `Voice transcription failed (HTTP ${res.status}).`);
          if (body.transcript) appendVoiceText(body.transcript);
        } catch (err) { if (!unmountedRef.current) setErrorMsg(err instanceof Error ? err.message : 'Voice transcription failed.'); }
        finally { if (!unmountedRef.current) setVoiceState('idle'); }
      };
      voiceStopRef.current = () => { if (recorder.state !== 'inactive') recorder.stop(); };
      setVoiceState('listening'); recorder.start(); stream = null;
    } catch { stream?.getTracks().forEach((t) => t.stop()); voiceStopRef.current = null; setVoiceState('idle'); setErrorMsg('Microphone permission denied or unavailable.'); }
    finally { voiceStartingRef.current = false; }
  };

  const appendAttachments = (items: PendingAttachment[]): string | null => {
    const prev = attachmentsRef.current;
    if (prev.length + items.length > MAX_ATTACHMENTS_PER_COUNCIL) {
      return `Up to ${MAX_ATTACHMENTS_PER_COUNCIL} files can be attached per council.`;
    }
    const totalBytes = prev.reduce((s, a) => s + a.sizeBytes, 0) + items.reduce((s, a) => s + a.sizeBytes, 0);
    if (totalBytes > MAX_COUNCIL_ATTACHMENTS_BYTES) {
      return 'Total attachments cannot exceed the 12 MB council limit.';
    }
    const next = [...prev, ...items];
    attachmentsRef.current = next;
    setAttachments(next);
    invalidateScan();
    return null;
  };

  const handleFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    setErrorMsg(null);
    const incoming = Array.from(fileList);
    const videoFiles = incoming.filter((f) => inferVideoMime(f) !== null || f.type.startsWith('video/'));
    const regularFiles = incoming.filter((f) => inferVideoMime(f) === null && !f.type.startsWith('video/'));
    setPreparingFiles((c) => c + 1);
    try {
      if (regularFiles.length > 0) {
        const prepared = await Promise.all(regularFiles.map((f) => prepareBrowserFile(f)));
        const rejection = appendAttachments(prepared);
        if (rejection) {
          setErrorMsg(rejection);
          return;
        }
        if (prepared.some((p) => p.mimeType === 'text/html') && category === 'general') {
          setCategory('ui_design');
        }
      }
      if (videoFiles.length > 0 && extractingVideoRef.current) {
        setErrorMsg('Wait for the current video extraction to finish.');
        return;
      }
      for (const vf of videoFiles) {
        const videoMime = inferVideoMime(vf);
        if (!videoMime) throw new Error(`Unsupported video format '${vf.name}'. Use MP4, WebM, or MOV.`);
        if (vf.size > MAX_VIDEO_UPLOAD_BYTES) throw new Error(`'${vf.name}' exceeds the 25 MB video upload limit.`);
        const maxFrames = Math.min(4, MAX_ATTACHMENTS_PER_COUNCIL - 1 - attachmentsRef.current.length);
        if (maxFrames < 1) throw new Error(`Not enough attachment slots left for video keyframes (need at least 2 of ${MAX_ATTACHMENTS_PER_COUNCIL}).`);
        extractingVideoRef.current = true;
        setExtractingVideo((c) => c + 1);
        try {
          const qs = new URLSearchParams({ filename: vf.name, dataClass, maxFrames: String(maxFrames), transcribeAudio: 'false' });
          const res = await fetch(`/api/attachments/extract-video?${qs.toString()}`, {
            method: 'POST',
            headers: { 'Content-Type': videoMime, ...(ownerKey ? { Authorization: `Bearer ${ownerKey}` } : {}) },
            credentials: 'include',
            body: vf,
          });
          const data = (await res.json().catch(() => ({}))) as { attachments?: PendingAttachment[]; error?: string };
          if (!res.ok || !Array.isArray(data.attachments) || data.attachments.length === 0) {
            throw new Error(data.error ?? `Video extraction failed (HTTP ${res.status}).`);
          }
          const mapped = data.attachments.map((att) => ({
            filename: att.filename,
            mimeType: att.mimeType,
            contentBase64: att.contentBase64,
            sizeBytes: att.sizeBytes,
            previewUrl: VISION_MIME_SET.has(att.mimeType) ? `data:${att.mimeType};base64,${att.contentBase64}` : undefined,
          }));
          const rejection = appendAttachments(mapped);
          if (rejection) throw new Error(rejection);
        } finally {
          extractingVideoRef.current = false;
          setExtractingVideo((c) => Math.max(0, c - 1));
        }
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Could not attach file.');
    } finally {
      setPreparingFiles((c) => Math.max(0, c - 1));
    }
  };

  const handleFetchUrl = async () => {
    const target = urlInput.trim();
    if (!target || fetchingUrlRef.current) return;
    fetchingUrlRef.current = true;
    setFetchingUrl(true);
    setErrorMsg(null);
    try {
      const res = await fetch('/api/attachments/fetch-url', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(ownerKey ? { Authorization: `Bearer ${ownerKey}` } : {}) },
        credentials: 'include',
        body: JSON.stringify({ url: target }),
      });
      const data = (await res.json()) as Partial<PendingAttachment> & { error?: string };
      if (!res.ok || !data.filename || !data.mimeType || !data.contentBase64 || typeof data.sizeBytes !== 'number') {
        throw new Error(data.error ?? `URL fetch failed (HTTP ${res.status})`);
      }
      const rejection = appendAttachments([{
        filename: data.filename,
        mimeType: data.mimeType,
        contentBase64: data.contentBase64,
        sizeBytes: data.sizeBytes,
      }]);
      if (rejection) throw new Error(rejection);
      setUrlInput('');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Could not fetch URL evidence.');
    } finally {
      fetchingUrlRef.current = false;
      setFetchingUrl(false);
    }
  };

  const applyTemplate = (t: StarterTemplate) => {
    setTitle(t.title);
    setProblem(t.problem);
    setCategory(t.category);
    setConstraintsText(t.constraints);
    setDepth(t.depth);
  };

  useEffect(() => {
    if (!includeDecisionMemory || attachments.length >= MAX_ATTACHMENTS_PER_COUNCIL) { setMemoryMatches([]); return; }
    const q = [title, problem, constraintsText, selectedProject?.defaultContext ?? '', selectedProject?.defaultConstraints.join(' ') ?? ''].join(' ').trim();
    if (q.length < 3 || scanSensitiveData(q).length > 0) { setMemoryMatches([]); return; }
    const ac = new AbortController();
    const timer = setTimeout(() => {
      void fetch('/api/memory/recall', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(ownerKey ? { Authorization: `Bearer ${ownerKey}` } : {}) },
        credentials: 'include',
        body: JSON.stringify({ workspaceId: workspace, projectId: projectId || undefined, q, limit: 3, dataClass }),
        signal: ac.signal,
      })
        .then(async (res) => {
          if (ac.signal.aborted) return;
          if (!res.ok) { setMemoryMatches([]); return; }
          const json = (await res.json()) as { matches?: DecisionMemoryMatch[] };
          if (!ac.signal.aborted) setMemoryMatches(Array.isArray(json.matches) ? json.matches : []);
        })
        .catch(() => { if (!ac.signal.aborted) setMemoryMatches([]); });
    }, 350);
    return () => { clearTimeout(timer); ac.abort(); };
  }, [includeDecisionMemory, title, problem, constraintsText, selectedProject, workspace, projectId, dataClass, ownerKey, attachments.length]);

  const submitCouncil = async (
    t: string,
    p: string,
    cText: string,
    options: { skipClientScan?: boolean; acknowledgmentHash?: string | null; overrideProjectId?: string | null } = {},
  ) => {
    if (submitting || fetchingUrlRef.current || fetchingUrl || preparingFiles > 0 || extractingVideo > 0 || voiceState !== 'idle' || voiceStartingRef.current) return;
    if (!t.trim() || p.trim().length < 5) {
      setErrorMsg('Add a short title and at least a sentence describing the decision.');
      return;
    }
    if (preset === 'hosted_cloud' && !hostedAvailable) {
      setErrorMsg('Hosted Cloud providers are not configured on this Hub yet.');
      return;
    }
    if (preset === 'mac_studio' && macChairUnavailableReason) {
      setErrorMsg(macChairUnavailableReason);
      return;
    }
    if (preset === 'offline_ollama') {
      if (effectiveOllamaModels.length === 0) { setErrorMsg('Select or enter at least one local Ollama model (e.g. qwen2.5:14b, llama3.3:70b).'); return; }
      const badErr = effectiveOllamaModels.map(validateLocalOllamaSlug).find((e): e is string => Boolean(e)) ?? validateLocalOllamaSlug(effectiveOfflineChairModel);
      if (badErr) { setErrorMsg(badErr); return; }
    }
    const effectiveProjectId = options.overrideProjectId !== undefined ? options.overrideProjectId : (projectId || null);
    const activeProject = effectiveProjectId ? (projects.find((pr) => pr.id === effectiveProjectId) ?? null) : null;
    if (!options.skipClientScan) {
      const found = [
        ...scanSensitiveData(t).map((m) => ({ kind: m.kind, label: m.label, preview: m.preview, field: 'Title' })),
        ...scanSensitiveData(p).map((m) => ({ kind: m.kind, label: m.label, preview: m.preview, field: 'Problem' })),
        ...scanSensitiveData(cText).map((m) => ({ kind: m.kind, label: m.label, preview: m.preview, field: 'Constraints' })),
        ...(activeProject ? scanSensitiveData(activeProject.defaultContext).map((m) => ({ kind: m.kind, label: m.label, preview: m.preview, field: 'Project Context' })) : []),
        ...(activeProject ? scanSensitiveData(activeProject.defaultConstraints.join('\n')).map((m) => ({ kind: m.kind, label: m.label, preview: m.preview, field: 'Project Constraints' })) : []),
      ];
      if (found.length > 0) {
        setServerAckHash(null);
        setSensitiveMatches(found);
        setErrorMsg(null);
        return;
      }
    }
    const submitEpoch = scanEpochRef.current;
    setSensitiveMatches([]);
    setServerAckHash(null);
    setSubmitting(true);
    setErrorMsg(null);
    try {
      const cfg = buildSeats(preset, {
        hostedProviders: capabilities?.hostedProviders,
        effectiveHostedModels: capabilities?.effectiveHostedModels,
        macChairChoice,
        ollamaModels: effectiveOllamaModels,
        ollamaChairModel: preset === 'offline_ollama' ? effectiveOfflineChairModel : effectiveMacOllamaChairModel,
      });
      const constraints = cText.split('\n').map((l) => l.trim()).filter(Boolean);
      await onCreate({
        workspaceId: workspace,
        projectId: effectiveProjectId,
        title: t.trim(),
        problem: p.trim(),
        category,
        dataClass,
        deliberationDepth: depth,
        enableWebGrounding: preset === 'hosted_cloud' && dataClass !== 'confidential' && enableWebGrounding,
        ...(includeDecisionMemory ? { includeDecisionMemory: true } : {}),
        constraints,
        ...(options.acknowledgmentHash ? { acknowledgmentHash: options.acknowledgmentHash } : {}),
        ...(attachments.length > 0
          ? { attachments: attachments.map(({ filename, mimeType, contentBase64 }) => ({ filename, mimeType, contentBase64 })) }
          : {}),
        ...cfg,
      });
    } catch (err) {
      const piiErr = err as Error & {
        code?: string;
        acknowledgmentHash?: string;
        matches?: Array<{ kind: string; label: string; preview: string; field: string }>;
      };
      if (piiErr.code === 'sensitive_data_detected' && Array.isArray(piiErr.matches) && piiErr.matches.length > 0) {
        if (scanEpochRef.current !== submitEpoch) return;
        setServerAckHash(typeof piiErr.acknowledgmentHash === 'string' ? piiErr.acknowledgmentHash : null);
        setSensitiveMatches(piiErr.matches);
        setErrorMsg(null);
      } else {
        setErrorMsg(err instanceof Error ? err.message : 'Failed to convene council.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    await submitCouncil(title, problem, constraintsText);
  };

  const handleRedactAndConvene = async () => {
    const t = redactSensitiveData(title).redacted;
    const p = redactSensitiveData(problem).redacted;
    const c = redactSensitiveData(constraintsText).redacted;
    const projectHasSecrets = Boolean(
      selectedProject &&
        (scanSensitiveData(selectedProject.defaultContext).length > 0 ||
          scanSensitiveData(selectedProject.defaultConstraints.join('\n')).length > 0),
    );
    setTitle(t);
    setProblem(p);
    setConstraintsText(c);
    if (projectHasSecrets) setProjectId('');
    await submitCouncil(t, p, c, { skipClientScan: true, overrideProjectId: projectHasSecrets ? null : undefined });
  };

  return (
    <div className="composer-wrap">
      <div className="composer-hero">
        <h1>What decision should the council weigh?</h1>
        <p>Three independent models think blind first, then critique each other before recommending a single path.</p>
      </div>

      <form className="composer-box" onSubmit={handleSubmit}>
        <input
          className="composer-title-input"
          placeholder="Decision title (e.g. Dual-arm tabletop robot under $12k)"
          value={title}
          onChange={(e) => { setTitle(e.target.value); invalidateScan(); }}
        />
        <div style={{ position: 'relative' }}>
          <textarea className="composer-problem-input" placeholder="Share the context, options on the table, and what a great outcome looks like..." value={problem} onChange={(e) => { setProblem(e.target.value); invalidateScan(); }} style={{ width: '100%', paddingRight: 96 }} />
          <button type="button" className={`btn btn-sm ${voiceState === 'listening' ? 'btn-primary' : 'btn-ghost'}`} disabled={voiceState === 'transcribing'} aria-label={voiceState === 'listening' ? 'Stop voice input' : 'Start voice input'} title={voiceState === 'listening' ? 'Stop voice input' : '1-tap voice dictation'} onClick={() => void handleVoiceToggle()} style={{ position: 'absolute', top: 6, right: 6 }}>
            {voiceState === 'listening' ? <Square size={12} /> : <Mic size={13} />} {voiceState === 'listening' ? 'Stop' : voiceState === 'transcribing' ? 'Transcribing...' : 'Voice'}
          </button>
        </div>

        <div
          className={`attach-dropzone ${dragOver ? 'drag-over' : ''}`}
          onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => { e.preventDefault(); setDragOver(false); void handleFiles(e.dataTransfer.files); }}
        >
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept="application/pdf,.pdf,image/jpeg,image/png,image/webp,video/mp4,video/webm,video/quicktime,.mp4,.webm,.mov,.html,.htm,.svg,.md,.txt,.css,.json"
            style={{ display: 'none' }}
            onChange={(e) => { void handleFiles(e.target.files); e.target.value = ''; }}
          />
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
            <button type="button" className="btn btn-ghost btn-sm" disabled={extractingVideo > 0} onClick={() => fileInputRef.current?.click()}>
              <Paperclip size={13} />
              {extractingVideo > 0
                ? 'Extracting video frames...'
                : `Attach PDFs, images, videos, or HTML (${attachments.length}/${MAX_ATTACHMENTS_PER_COUNCIL})`}
            </button>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flex: '1 1 220px', maxWidth: 360 }}>
              <input
                className="input"
                type="url"
                placeholder="Paste https:// URL for evidence..."
                value={urlInput}
                disabled={fetchingUrl}
                onChange={(e) => setUrlInput(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); if (!fetchingUrlRef.current) void handleFetchUrl(); } }}
                style={{ padding: '4px 8px', fontSize: 12, height: 28 }}
              />
              <button type="button" className="btn btn-ghost btn-sm" disabled={fetchingUrl || !urlInput.trim()} onClick={() => void handleFetchUrl()}>
                <Link2 size={12} />
                {fetchingUrl ? 'Fetching...' : 'Add URL'}
              </button>
            </div>
            {category === 'ui_design' && (
              <span className="pill pill-accent" style={{ fontSize: 11 }}>
                UI / UX Design Mode{preset !== 'hosted_cloud' && hostedAvailable ? ' · Select Hosted Cloud for auto prototypes' : ''}
              </span>
            )}
          </div>
          {attachments.length > 0 && (
            <div className="attach-strip" style={{ marginTop: 8 }}>
              {attachments.map((att, idx) => (
                <div key={`${att.filename}-${idx}`} className="attach-chip">
                  {att.previewUrl ? (
                    <img src={att.previewUrl} alt={att.filename} className="attach-chip-thumb" />
                  ) : (
                    <FileCode2 size={14} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                  )}
                  <span className="pill" style={{ padding: '0 4px', fontSize: 10 }}>#{idx + 1}</span>
                  <span style={{ maxWidth: 150, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{att.filename}</span>
                  <button
                    type="button"
                    aria-label={`Remove ${att.filename}`}
                    className="btn btn-ghost btn-icon"
                    style={{ padding: 2 }}
                    onClick={() => {
                      const next = attachmentsRef.current.filter((_, i) => i !== idx);
                      attachmentsRef.current = next;
                      setAttachments(next);
                      invalidateScan();
                    }}
                  >
                    <X size={12} />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="depth-toggle">
          <button
            type="button"
            className={`depth-option ${depth === 'quick' ? 'active' : ''}`}
            onClick={() => setDepth('quick')}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600, fontSize: 13 }}>
              <Zap size={14} style={{ color: 'var(--accent)' }} />
              Quick Synthesis
            </div>
            <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 3 }}>
              ~30s · {preset === 'hosted_cloud' ? '~$0.03' : preset === 'offline_ollama' ? '$0 local' : '$0'} · Blind Round 1 → Draft v1
            </div>
          </button>

          <button
            type="button"
            className={`depth-option ${depth === 'thorough' ? 'active' : ''}`}
            onClick={() => setDepth('thorough')}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600, fontSize: 13 }}>
              <Sparkles size={14} style={{ color: 'var(--accent)' }} />
              Thorough Critique
            </div>
            <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 3 }}>
              ~60s · {preset === 'hosted_cloud' ? '~$0.12' : preset === 'offline_ollama' ? '$0 local' : '$0'} · Adds R2 peer critique → Draft v2
            </div>
          </button>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8, paddingTop: 4, borderTop: '1px solid var(--border)' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <select
              className="select"
              aria-label="Panel Fleet"
              style={{ width: 'auto', padding: '6px 10px', fontSize: 12.5 }}
              value={preset}
              onChange={(e) => {
                const next = e.target.value as SeatPreset;
                setPreset(next);
                invalidateScan();
                if (next !== 'hosted_cloud') setEnableWebGrounding(false);
              }}
            >
              <option value="hosted_cloud" disabled={!hostedAvailable}>
                {hostedAvailable ? `Fast Cloud API (${hostedCount} Vendors · $10 cap)` : 'Fast Cloud API (unconfigured)'}
              </option>
              <option value="mac_studio">Free Mac Studio CLIs (Subscriptions · $0)</option>
              <option value="offline_ollama">
                {discoveredOllamaModels.length > 0
                  ? `Local Ollama ($0 · zero cloud LLM APIs · ${discoveredOllamaModels.length} models)`
                  : 'Local Ollama ($0 · zero cloud LLM APIs)'}
              </option>
              <option value="mcp_connected">Connected MCP Seats ($0)</option>
            </select>
            {projects.length > 0 && (
              <select
                className="select"
                aria-label="Project"
                style={{ width: 'auto', padding: '6px 10px', fontSize: 12.5 }}
                value={projectId}
                onChange={(e) => { setProjectId(e.target.value); invalidateScan(); }}
              >
                <option value="">No project</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </select>
            )}
            {(preset === 'hosted_cloud' || preset === 'offline_ollama') && (
              <label
                className="btn btn-ghost btn-sm"
                style={{
                  gap: 6,
                  cursor: preset === 'offline_ollama' || dataClass === 'confidential' ? 'not-allowed' : 'pointer',
                  opacity: preset === 'offline_ollama' || dataClass === 'confidential' ? 0.55 : 1,
                }}
                title={
                  preset === 'offline_ollama'
                    ? 'Disabled in 100% offline local mode'
                    : dataClass === 'confidential'
                      ? 'Disabled for confidential councils'
                      : 'Opt in to live web search for hosted cloud seats'
                }
              >
                <input
                  type="checkbox"
                  checked={preset === 'hosted_cloud' && dataClass !== 'confidential' && enableWebGrounding}
                  disabled={preset === 'offline_ollama' || dataClass === 'confidential'}
                  onChange={(e) => setEnableWebGrounding(e.target.checked)}
                />
                <Globe size={13} />
                Live Web Grounding
              </label>
            )}
            <label
              className="btn btn-ghost btn-sm"
              style={{ gap: 6, cursor: 'pointer' }}
              title="Attach up to 3 relevant prior accepted decisions from this workspace as read-only memory context"
            >
              <input
                type="checkbox"
                checked={includeDecisionMemory}
                onChange={(e) => { setIncludeDecisionMemory(e.target.checked); invalidateScan(); }}
              />
              Decision Memory{includeDecisionMemory && memoryMatches.length > 0 ? ` (${memoryMatches.length})` : ''}
            </label>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setShowAdvanced((v) => !v)}>
              Chair &amp; Options
              {showAdvanced ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
            </button>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            {preset === 'hosted_cloud' && (
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11.5, color: 'var(--muted)' }}>
                <ShieldCheck size={13} style={{ color: 'var(--ok)' }} />
                Private API · Zero training retention{gatewayNote ? ` · ${gatewayNote}` : ''}
              </span>
            )}
            {preset === 'offline_ollama' && (
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11.5, color: 'var(--muted)' }}>
                <ShieldCheck size={13} style={{ color: 'var(--ok)' }} />
                $0 local inference · Zero cloud LLM APIs
              </span>
            )}
            <button type="submit" className="btn btn-primary" disabled={submitting || preparingFiles > 0 || extractingVideo > 0 || voiceState !== 'idle'}>
              {voiceState !== 'idle' ? (voiceState === 'listening' ? 'Stop voice to convene' : 'Transcribing voice...') : extractingVideo > 0 ? 'Extracting video frames...' : preparingFiles > 0 ? 'Preparing files...' : submitting ? 'Convening Council...' : 'Convene Council'}
              <ArrowRight size={14} />
            </button>
          </div>
        </div>

        {includeDecisionMemory && memoryMatches.length > 0 && attachments.length < MAX_ATTACHMENTS_PER_COUNCIL && (
          <div className="card-subtle" style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 12 }}>
            <div style={{ fontWeight: 600, color: 'var(--muted)', fontSize: 11, textTransform: 'uppercase', letterSpacing: '0.04em' }}>
              Recalled Workspace Decisions (attached as read-only context)
            </div>
            {memoryMatches.map((m) => (
              <div key={m.councilId} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  <strong>{m.title}</strong> · <code style={{ fontFamily: 'var(--font-mono)', fontSize: 11 }}>{m.councilId}</code>
                </span>
                {m.retroRating && (
                  <span className={`pill ${m.retroRating === 'held_up' ? 'pill-ok' : 'pill-warn'}`} style={{ fontSize: 10.5, flexShrink: 0 }}>
                    {m.retroRating === 'held_up' ? 'Held Up' : m.retroRating === 'mixed' ? 'Mixed' : 'Reversed'}
                  </span>
                )}
              </div>
            ))}
          </div>
        )}

        {preset === 'offline_ollama' && (
          <div className="card-subtle" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12.5, fontWeight: 600, color: 'var(--ink)' }}>
                <Cpu size={13} style={{ color: 'var(--accent)' }} />
                Local Ollama Panel
              </span>
              <span className={`pill ${isRunnerOnline ? 'pill-ok' : 'pill-warn'}`} style={{ fontSize: 11 }}>
                {isRunnerOnline ? `Runner online · ${discoveredOllamaModels.length} local model${discoveredOllamaModels.length === 1 ? '' : 's'}` : 'Runner offline · enter local tags'}
              </span>
            </div>
            {discoveredOllamaModels.length > 0 && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {discoveredOllamaModels.map((model) => {
                  const checked = selectedDiscoveredOllama.includes(model);
                  return (
                    <label key={model} className={`pill ${checked ? 'pill-accent' : ''}`} style={{ cursor: 'pointer', fontFamily: 'var(--font-mono)', fontSize: 11.5 }}>
                      <input
                        type="checkbox"
                        checked={checked}
                        style={{ margin: 0 }}
                        onChange={(e) => {
                          ollamaTouchedRef.current = true;
                          setSelectedDiscoveredOllama((prev) => e.target.checked ? (prev.includes(model) ? prev : [...prev, model]) : prev.filter((m) => m !== model));
                        }}
                      />
                      {model}
                    </label>
                  );
                })}
              </div>
            )}
            <input
              className="input"
              type="text"
              aria-label="Custom local Ollama models"
              placeholder={discoveredOllamaModels.length > 0 ? 'Add extra local models (comma-separated, e.g. qwen2.5:14b, llama3.3:70b)' : 'Local Ollama models (comma-separated, e.g. qwen2.5:14b, llama3.3:70b)'}
              value={customOllamaInput}
              onChange={(e) => { ollamaTouchedRef.current = true; setCustomOllamaInput(e.target.value); }}
              style={{ padding: '6px 10px', fontSize: 12.5, fontFamily: 'var(--font-mono)' }}
            />
            {customOllamaError && <div style={{ fontSize: 11.5, color: 'var(--danger)' }}>{customOllamaError}</div>}
            {!customOllamaError && validOllamaModels.length > 0 && distinctOllamaFamilies.size < 2 && (
              <div style={{ fontSize: 11.5, color: 'var(--warn)' }}>
                Select 2+ distinct model families (e.g. qwen2.5 + llama3.3) for a clean pass; 1 family runs in degraded mode.
              </div>
            )}
            <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>
              Chair: <code style={{ fontFamily: 'var(--font-mono)', fontSize: 11 }}>{effectiveOfflineChairModel || 'none'}</code> · Web search disabled in 100% offline local mode
            </div>
          </div>
        )}

        {sensitiveMatches.length > 0 && (
          <div role="alert" className="card-subtle" style={{ borderColor: 'var(--warn)', background: 'var(--warn-bg)', display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600, fontSize: 13, color: 'var(--warn)' }}>
              <AlertTriangle size={15} />
              Pre-Flight Secret &amp; PII Guard paused submission ({sensitiveMatches.length} item{sensitiveMatches.length === 1 ? '' : 's'} detected)
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {sensitiveMatches.map((m, idx) => (
                <span key={`${m.kind}-${m.field}-${idx}`} className="pill" style={{ background: 'var(--surface)', color: 'var(--ink)' }}>
                  <strong>{m.label}</strong> ({m.field}): <code style={{ fontFamily: 'var(--font-mono)', fontSize: 11 }}>{m.preview}</code>
                </span>
              ))}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              {!(serverAckHash && sensitiveMatches.every((m) => m.field.startsWith('Attachment'))) && (
                <button type="button" className="btn btn-primary btn-sm" disabled={submitting || preparingFiles > 0 || fetchingUrl} onClick={() => void handleRedactAndConvene()}>
                  Redact &amp; Convene
                </button>
              )}
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                disabled={submitting || preparingFiles > 0 || fetchingUrl}
                onClick={() =>
                  void submitCouncil(title, problem, constraintsText, {
                    skipClientScan: true,
                    acknowledgmentHash: serverAckHash,
                  })
                }
              >
                {serverAckHash ? 'Convene Anyway' : 'Run Server Scan & Continue'}
              </button>
              <button type="button" className="btn btn-ghost btn-sm" onClick={invalidateScan}>
                Dismiss
              </button>
            </div>
          </div>
        )}

        {showAdvanced && (
          <div className="card-subtle" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {preset === 'mac_studio' && (
              <>
                <label className="field-label" style={{ marginBottom: 0 }}>
                  Chair / Orchestrator
                  <select className="select" aria-label="Chair / Orchestrator" value={macChairChoice} onChange={(e) => setMacChairChoice(e.target.value as MacChairChoice)}>
                    <option value="devin-council-bot">Devin Orchestrator Bot (default)</option>
                    <option value="claude-code" disabled={runnerCaps?.claude === false && macChairChoice !== 'claude-code'}>
                      Local Claude Code CLI (Runner){runnerCaps?.claude === false ? ' · not detected' : ''}
                    </option>
                    <option value="antigravity" disabled={runnerCaps?.agy === false && macChairChoice !== 'antigravity'}>
                      Local Antigravity CLI (Runner){runnerCaps?.agy === false ? ' · not detected' : ''}
                    </option>
                    <option value="codex" disabled={runnerCaps?.codex === false && macChairChoice !== 'codex'}>
                      Local Codex CLI (Runner){runnerCaps?.codex === false ? ' · not detected' : ''}
                    </option>
                    {(discoveredOllamaModels.length > 0 || macChairChoice === 'ollama-chair') && (
                      <option value="ollama-chair">
                        Local Ollama Chair (Runner){discoveredOllamaModels.length === 0 ? ' · unavailable' : ''}
                      </option>
                    )}
                  </select>
                </label>
                {macChairChoice === 'ollama-chair' && discoveredOllamaModels.length > 0 && (
                  <label className="field-label" style={{ marginBottom: 0 }}>
                    Local Ollama Chair Model
                    <select className="select" aria-label="Local Ollama Chair Model" value={effectiveMacOllamaChairModel} onChange={(e) => setOllamaChairModel(e.target.value)}>
                      {discoveredOllamaModels.map((m) => <option key={m} value={m}>{m}</option>)}
                    </select>
                  </label>
                )}
                {macChairUnavailableReason && <div style={{ fontSize: 11.5, color: 'var(--warn)' }}>{macChairUnavailableReason}</div>}
              </>
            )}
            {preset === 'offline_ollama' && (
              <label className="field-label" style={{ marginBottom: 0 }}>
                Chair / Orchestrator (ollama-chair)
                <select className="select" aria-label="Chair / Orchestrator" value={effectiveOfflineChairModel} disabled={ollamaChairChoices.length === 0} onChange={(e) => setOllamaChairModel(e.target.value)}>
                  {ollamaChairChoices.length === 0
                    ? <option value="">Select or enter a local Ollama model above</option>
                    : ollamaChairChoices.map((m) => <option key={m} value={m}>{m}</option>)}
                </select>
              </label>
            )}
            {preset === 'hosted_cloud' && (
              <div style={{ fontSize: 12, color: 'var(--muted)' }}>
                Chair / Orchestrator: <strong>Hub Chair (Managed Cloud)</strong>{gatewayNote ? ` · ${gatewayNote}` : ''}
              </div>
            )}
            <label className="field-label" style={{ marginBottom: 0 }}>
              Category
              <select className="select" value={category} onChange={(e) => setCategory(e.target.value as ProblemCategory)}>
                <option value="general">General</option>
                <option value="ui_design">UI / UX Design &amp; Prototype</option>
                <option value="consumer">Consumer</option>
                <option value="hardware">Hardware</option>
                <option value="strategy">Strategy</option>
                <option value="code_review">Code Review</option>
              </select>
            </label>
            <label className="field-label" style={{ marginBottom: 0 }}>
              Data Classification
              <select
                className="select"
                value={dataClass}
                onChange={(e) => {
                  const next = e.target.value as DataClass;
                  setDataClass(next);
                  if (next === 'confidential') setEnableWebGrounding(false);
                }}
              >
                <option value="personal_nonsensitive">Personal (Non-Sensitive)</option>
                <option value="public">Public</option>
                <option value="confidential">Confidential (No Web Search)</option>
              </select>
            </label>
            <label className="field-label" style={{ marginBottom: 0 }}>
              Hard Constraints (one per line)
              <textarea
                className="textarea"
                rows={3}
                value={constraintsText}
                onChange={(e) => { setConstraintsText(e.target.value); invalidateScan(); }}
                placeholder="Budget <= $12,000&#10;Ships within 2 weeks"
              />
            </label>
            {selectedProject && selectedProject.defaultConstraints.length > 0 && (
              <div style={{ fontSize: 12, color: 'var(--muted)' }}>
                Auto-seeded from <strong>{selectedProject.name}</strong>: {selectedProject.defaultConstraints.join(' · ')}
              </div>
            )}
          </div>
        )}

        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 11.5, color: 'var(--muted)' }}>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            <ShieldCheck size={13} style={{ color: 'var(--ok)' }} />
            {preset === 'hosted_cloud'
              ? `Private API · Not used for training · Hard $10.00 cap (max $20)${gatewayNote ? ` · ${gatewayNote}` : ''}`
              : preset === 'offline_ollama'
                ? 'Local Ollama inference only · $0 · Zero cloud LLM APIs · Web search disabled (brief stored on your Hub)'
                : dataClass === 'confidential'
                  ? 'Confidential (No Web Search) · Subscription seats only · Zero paid cloud spillover'
                  : 'Zero paid cloud spillover · Subscription/local seats only'}
          </span>
        </div>

        {errorMsg && <div style={{ fontSize: 12.5, color: 'var(--danger)' }}>{errorMsg}</div>}
      </form>

      <div>
        <div style={{ fontSize: 11.5, fontWeight: 600, letterSpacing: '0.05em', textTransform: 'uppercase', color: 'var(--muted)', marginBottom: 10 }}>
          Starter Templates
        </div>
        <div className="template-grid">
          {STARTER_TEMPLATES.map((tpl) => (
            <button key={tpl.label} type="button" className="template-card" onClick={() => applyTemplate(tpl)}>
              <div style={{ fontWeight: 600, fontSize: 13.5, color: 'var(--ink)' }}>{tpl.label}</div>
              <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 3 }}>{tpl.subtitle}</div>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
