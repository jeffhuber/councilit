import React, { useEffect, useRef, useState } from 'react';
import type {
  AllowedAttachmentMime,
  DataClass,
  DecisionMemoryMatch,
  DeliberationDepth,
  ProblemCategory,
  Project,
  WorkspaceId,
} from '@councilit/shared';
import { redactSensitiveData, scanSensitiveData } from '@councilit/shared/pii';
import { AlertTriangle, ArrowRight, ChevronDown, ChevronUp, Cpu, FileCode2, FolderUp, Globe, Link2, Mic, Paperclip, ShieldCheck, Sparkles, Square, X, Zap } from 'lucide-react';
import {
  buildSeats,
  getHostedGatewayNote,
  getOllamaFamily,
  isConcreteOllamaFamily,
  parseCustomOllamaInput,
  pickDefaultOllamaModels,
  STARTER_TEMPLATES,
  validateLocalOllamaSlug,
  type CapabilitiesInfo,
  type HostedProviderSource,
  type RunnerChairChoice,
  type SeatPreset,
  type StarterTemplate,
} from './composerConfig';

export type { CapabilitiesInfo, HostedProviderSource };

const MAX_ATTACHMENTS_PER_COUNCIL = 200;
const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;
const MAX_VIDEO_UPLOAD_BYTES = 100 * 1024 * 1024;
const MAX_COUNCIL_ATTACHMENTS_BYTES = 250 * 1024 * 1024;
const VIDEO_MIME_SET = new Set<string>(['video/mp4', 'video/webm', 'video/quicktime']);
const VISION_MIME_SET = new Set<string>(['image/jpeg', 'image/png', 'image/webp']);
const ALLOWED_MIME_SET = new Set<string>([
  'image/jpeg', 'image/png', 'image/webp', 'application/pdf',
  'text/html', 'text/plain', 'text/markdown', 'text/css', 'text/csv', 'text/tab-separated-values',
  'text/xml', 'application/xml', 'text/yaml', 'application/x-yaml', 'application/rtf',
  'application/json', 'image/svg+xml',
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
    html: 'text/html', htm: 'text/html', svg: 'image/svg+xml', md: 'text/markdown', markdown: 'text/markdown',
    txt: 'text/plain', css: 'text/css', json: 'application/json', csv: 'text/csv', tsv: 'text/tab-separated-values',
    xml: 'application/xml', yaml: 'text/yaml', yml: 'text/yaml', rtf: 'application/rtf',
    ts: 'text/plain', tsx: 'text/plain', js: 'text/plain', jsx: 'text/plain', py: 'text/plain',
    go: 'text/plain', rs: 'text/plain', sql: 'text/plain', sh: 'text/plain', toml: 'text/plain', log: 'text/plain',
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
  if (VISION_MIME_SET.has(mimeType) && file.size > 3_500_000) {
    const rawB64 = await readFileAsBase64(file);
    const img = new Image();
    await new Promise<void>((res, rej) => {
      img.onload = () => res();
      img.onerror = () => rej(new Error('Invalid image'));
      img.src = `data:${mimeType};base64,${rawB64}`;
    });
    const maxDim = 3200;
    const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(img.width * scale));
    canvas.height = Math.max(1, Math.round(img.height * scale));
    canvas.getContext('2d')?.drawImage(img, 0, 0, canvas.width, canvas.height);
    const targetMime: AllowedAttachmentMime = mimeType === 'image/png' ? 'image/png' : 'image/jpeg';
    const resized = await new Promise<Blob | null>((res) => canvas.toBlob(res, targetMime, 0.88));
    if (resized && resized.size < file.size) {
      blob = resized;
      finalMime = targetMime;
      if (targetMime === 'image/jpeg' && !/\.jpe?g$/i.test(finalName)) {
        finalName = finalName.replace(/\.[^.]+$/, '.jpg');
      }
    }
  }
  if (blob.size > MAX_ATTACHMENT_BYTES) throw new Error(`'${finalName}' exceeds the 50 MB per-file limit.`);
  const contentBase64 = await readFileAsBase64(blob);
  const previewUrl = VISION_MIME_SET.has(finalMime) ? `data:${finalMime};base64,${contentBase64}` : undefined;
  return { filename: finalName, mimeType: finalMime, contentBase64, sizeBytes: blob.size, previewUrl };
}

export function deriveDecisionTitle(problem: string): string {
  const firstLine = problem.trim().split(/\r?\n/)[0]?.trim() ?? '';
  const firstSentence = firstLine.split(/(?<=[.!?])\s+/)[0]?.trim() ?? firstLine;
  const candidate = (firstSentence || firstLine).trim();
  if (candidate.length < 3) return 'New Decision';
  return candidate.length <= 72 ? candidate : `${candidate.slice(0, 69).trimEnd()}...`;
}

export interface UserQuotaSummary {
  maxCouncils: number;
  councilsUsed: number;
  creditCapUsd: number;
  spendUsd: number;
  perCouncilCapUsd: number;
}

interface Props {
  workspace: WorkspaceId;
  ownerKey: string;
  projects: Project[];
  defaultProjectId: string | null;
  capabilities: CapabilitiesInfo | null;
  powerUserMode?: boolean;
  initialDraft?: string;
  onConsumeInitialDraft?: () => void;
  quota?: UserQuotaSummary | null;
  onCreate: (payload: Record<string, unknown>) => Promise<void>;
}

export function NewCouncilComposer({
  workspace,
  ownerKey,
  projects,
  defaultProjectId,
  capabilities,
  powerUserMode = true,
  initialDraft,
  onConsumeInitialDraft,
  quota,
  onCreate,
}: Props) {
  const hostedCount = capabilities
    ? Number(capabilities.hostedProviders.anthropic) + Number(capabilities.hostedProviders.openai) + Number(capabilities.hostedProviders.google) + Number(Boolean(capabilities.xaiAutoEnabled))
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
    !powerUserMode
      ? hostedAvailable
        ? 'hosted_cloud'
        : 'mcp_connected'
      : workspace === 'personal'
        ? isRunnerOnline
          ? 'local_runner'
          : hostedAvailable
            ? 'hosted_cloud'
            : 'local_runner'
        : hostedAvailable
          ? 'hosted_cloud'
          : 'mcp_connected';

  const [title, setTitle] = useState('');
  const [problem, setProblem] = useState(() => initialDraft?.trim() ?? '');
  const [category, setCategory] = useState<ProblemCategory>('general');
  const [projectId, setProjectId] = useState<string>(defaultProjectId ?? '');
  const [depth, setDepth] = useState<DeliberationDepth>('thorough');
  const [preset, setPreset] = useState<SeatPreset>(defaultPreset);
  const effectivePreset: SeatPreset = powerUserMode
    ? preset
    : isRunnerOnline && !quota
      ? 'local_runner'
      : 'hosted_cloud';
  const remainingCouncils = quota ? Math.max(0, quota.maxCouncils - quota.councilsUsed) : null;
  const remainingCreditUsd = quota ? Math.max(0, quota.creditCapUsd - quota.spendUsd) : null;
  const quotaExhausted = Boolean(
    quota &&
      (remainingCouncils === 0 || (effectivePreset === 'hosted_cloud' && remainingCreditUsd !== null && remainingCreditUsd <= 0)),
  );
  useEffect(() => {
    if (initialDraft?.trim()) {
      setProblem((prev) => (prev.trim() ? prev : initialDraft.trim()));
      onConsumeInitialDraft?.();
    }
  }, [initialDraft, onConsumeInitialDraft]);
  const [dataClass, setDataClass] = useState<DataClass>('personal_nonsensitive');
  const [enableWebGrounding, setEnableWebGrounding] = useState<boolean>(false);
  const [constraintsText, setConstraintsText] = useState('');
  const [selectedDiscoveredOllama, setSelectedDiscoveredOllama] = useState<string[]>(() =>
    pickDefaultOllamaModels(discoveredOllamaModels),
  );
  const [customOllamaInput, setCustomOllamaInput] = useState('');
  const [runnerChairChoice, setRunnerChairChoice] = useState<RunnerChairChoice>('devin-council-bot');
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
  const effectiveRunnerOllamaChairModel = ollamaChairModel && discoveredOllamaModels.includes(ollamaChairModel) ? ollamaChairModel : (discoveredOllamaModels[0] ?? '');
  const runnerChairUnavailableReason =
    runnerChairChoice === 'ollama-chair' && !effectiveRunnerOllamaChairModel
      ? 'Selected Local Ollama Chair is unavailable (no local Ollama models detected). Start Ollama on your runner or pick another Chair.'
      : runnerChairChoice === 'claude-code' && runnerCaps?.claude === false
        ? 'Local Claude Code CLI is not detected on your online runner. Pick another Chair or install claude.'
        : runnerChairChoice === 'antigravity' && runnerCaps?.agy === false
          ? 'Local Antigravity CLI is not detected on your online runner. Pick another Chair or install agy.'
          : runnerChairChoice === 'codex' && runnerCaps?.codex === false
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
  const folderInputRef = useRef<HTMLInputElement | null>(null);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [includeDecisionMemory, setIncludeDecisionMemory] = useState(false);
  const [memoryMatches, setMemoryMatches] = useState<DecisionMemoryMatch[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [voiceState, setVoiceState] = useState<'idle' | 'listening' | 'transcribing'>('idle');
  const voiceStopRef = useRef<(() => void) | null>(null), voiceStartingRef = useRef(false), unmountedRef = useRef(false), dataClassRef = useRef<DataClass>(dataClass), presetRef = useRef<SeatPreset>(effectivePreset);
  dataClassRef.current = dataClass; presetRef.current = effectivePreset;
  const voiceBlocked = () => dataClassRef.current === 'confidential' || presetRef.current === 'offline_ollama';
  useEffect(() => { unmountedRef.current = false; return () => { unmountedRef.current = true; voiceStopRef.current?.(); }; }, []);
  useEffect(() => { if (voiceBlocked() && voiceState === 'listening') voiceStopRef.current?.(); }, [dataClass, effectivePreset, voiceState]);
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
      return `Total attachments cannot exceed the ${Math.round(MAX_COUNCIL_ATTACHMENTS_BYTES / (1024 * 1024))} MB council limit.`;
    }
    const next = [...prev, ...items];
    attachmentsRef.current = next;
    setAttachments(next);
    invalidateScan();
    return null;
  };

  const handleFiles = async (fileList: FileList | null, fromFolder = false) => {
    if (!fileList || fileList.length === 0) return;
    setErrorMsg(null);
    const rawIncoming = Array.from(fileList);
    const incoming = fromFolder
      ? rawIncoming.filter((f) => {
          const base = f.name;
          if (!base || base.startsWith('.')) return false;
          const rel = (f as File & { webkitRelativePath?: string }).webkitRelativePath ?? '';
          if (rel.split('/').some((seg) => seg === '.git' || seg === 'node_modules' || seg === 'dist' || seg.startsWith('.'))) return false;
          return inferMime(f) !== null;
        })
      : rawIncoming;
    const skippedCount = rawIncoming.length - incoming.length;
    if (incoming.length === 0) {
      setErrorMsg('No supported files found (PDF, JPG, PNG, WebP, HTML, SVG, MD, CSS, JSON, TXT).');
      return;
    }
    const isVideoCandidate = (f: File) => inferVideoMime(f) !== null || (f.type.startsWith('video/') && inferMime(f) === null);
    const videoFiles = incoming.filter(isVideoCandidate);
    const regularFiles = incoming.filter((f) => !isVideoCandidate(f));
    setPreparingFiles((c) => c + 1);
    try {
      if (regularFiles.length > 0) {
        if (attachmentsRef.current.length + regularFiles.length > MAX_ATTACHMENTS_PER_COUNCIL) {
          setErrorMsg(`Up to ${MAX_ATTACHMENTS_PER_COUNCIL} files can be attached per council.`);
          return;
        }
        const prepared = await Promise.all(regularFiles.map((f) => prepareBrowserFile(f)));
        const rejection = appendAttachments(prepared);
        if (rejection) {
          setErrorMsg(rejection);
          return;
        }
        if (skippedCount > 0) {
          setErrorMsg(`Attached ${prepared.length} file(s); skipped ${skippedCount} unsupported/hidden file(s).`);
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
        if (vf.size > MAX_VIDEO_UPLOAD_BYTES) throw new Error(`'${vf.name}' exceeds the ${Math.round(MAX_VIDEO_UPLOAD_BYTES / (1024 * 1024))} MB video upload limit.`);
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
    if (p.trim().length < 5) {
      setErrorMsg('Describe your decision in at least a short sentence.');
      return;
    }
    const resolvedTitle = t.trim() || deriveDecisionTitle(p);
    if (quotaExhausted) {
      setErrorMsg('You have used your introductory beta credits. Contact the Hub owner for more beta access.');
      return;
    }
    if (effectivePreset === 'hosted_cloud' && !hostedAvailable) {
      setErrorMsg('Hosted AI models are currently unavailable on this Hub. Ask the Hub owner to configure provider keys or enable Power User Mode in Settings.');
      return;
    }
    if (effectivePreset === 'local_runner' && runnerChairUnavailableReason) {
      setErrorMsg(runnerChairUnavailableReason);
      return;
    }
    if (effectivePreset === 'offline_ollama') {
      if (effectiveOllamaModels.length === 0) { setErrorMsg('Select or enter at least one local Ollama model (e.g. qwen2.5:14b, llama3.3:70b).'); return; }
      const badErr = effectiveOllamaModels.map(validateLocalOllamaSlug).find((e): e is string => Boolean(e)) ?? validateLocalOllamaSlug(effectiveOfflineChairModel);
      if (badErr) { setErrorMsg(badErr); return; }
    }
    const effectiveProjectId = options.overrideProjectId !== undefined ? options.overrideProjectId : (projectId || null);
    const activeProject = effectiveProjectId ? (projects.find((pr) => pr.id === effectiveProjectId) ?? null) : null;
    if (!options.skipClientScan) {
      const found = [
        ...scanSensitiveData(resolvedTitle).map((m) => ({ kind: m.kind, label: m.label, preview: m.preview, field: 'Title' })),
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
      const cfg = buildSeats(effectivePreset, {
        hostedProviders: capabilities?.hostedProviders,
        effectiveHostedModels: capabilities?.effectiveHostedModels,
        xaiAutoEnabled: capabilities?.xaiAutoEnabled,
        xaiModel: capabilities?.xaiModel,
        runnerChairChoice,
        ollamaModels: effectiveOllamaModels,
        ollamaChairModel: effectivePreset === 'offline_ollama' ? effectiveOfflineChairModel : effectiveRunnerOllamaChairModel,
      });
      const constraints = cText.split('\n').map((l) => l.trim()).filter(Boolean);
      const effectiveCap =
        quota && cfg.allowPaidCloudSeats
          ? Math.min(cfg.budgetCapUsd, quota.perCouncilCapUsd, Math.max(0, quota.creditCapUsd - quota.spendUsd))
          : cfg.budgetCapUsd;
      await onCreate({
        workspaceId: workspace,
        projectId: effectiveProjectId,
        title: resolvedTitle,
        problem: p.trim(),
        category,
        dataClass,
        deliberationDepth: depth,
        enableWebGrounding: effectivePreset === 'hosted_cloud' && dataClass !== 'confidential' && enableWebGrounding,
        ...(includeDecisionMemory ? { includeDecisionMemory: true } : {}),
        constraints,
        ...(options.acknowledgmentHash ? { acknowledgmentHash: options.acknowledgmentHash } : {}),
        ...(attachments.length > 0
          ? { attachments: attachments.map(({ filename, mimeType, contentBase64 }) => ({ filename, mimeType, contentBase64 })) }
          : {}),
        ...cfg,
        budgetCapUsd: effectiveCap,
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
        <h1>What decision are you weighing?</h1>
        <p>
          {powerUserMode
            ? 'Independent models think blind first, then critique each other before recommending a single path.'
            : `${hostedCount >= 2 ? `${hostedCount} independent AI models` : 'Independent AI models'} weigh your question separately, challenge each other’s blind spots, and recommend one clear path.`}
        </p>
        {quota && (
          <div style={{ marginTop: 8 }}>
            <span className={`pill ${quotaExhausted ? 'pill-warn' : 'pill-ok'}`} style={{ fontSize: 11.5 }}>
              {quotaExhausted
                ? 'Introductory beta credits used'
                : `${remainingCouncils} of ${quota.maxCouncils} free beta councils remaining`}
            </span>
          </div>
        )}
      </div>

      <form className="composer-box" onSubmit={handleSubmit}>
        {(powerUserMode || title.trim().length > 0 || showAdvanced) && (
          <input
            className="composer-title-input"
            placeholder="Optional short title (auto-generated from your question if blank)"
            value={title}
            onChange={(e) => { setTitle(e.target.value); invalidateScan(); }}
          />
        )}
        <div style={{ position: 'relative' }}>
          <textarea className="composer-problem-input" placeholder="Describe the decision, the options on the table, and what matters most to you..." value={problem} onChange={(e) => { setProblem(e.target.value); invalidateScan(); }} style={{ width: '100%', paddingRight: 96 }} />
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
            accept="application/pdf,.pdf,image/jpeg,image/png,image/webp,video/mp4,video/webm,video/quicktime,.mp4,.webm,.mov,.html,.htm,.svg,.md,.markdown,.txt,.css,.json,.csv,.tsv,.xml,.yaml,.yml,.rtf,.ts,.tsx,.js,.jsx,.py,.go,.rs,.sql,.sh,.toml,.log"
            style={{ display: 'none' }}
            onChange={(e) => { void handleFiles(e.target.files); e.target.value = ''; }}
          />
          <input
            ref={folderInputRef}
            type="file"
            multiple
            {...({ webkitdirectory: '' } as Record<string, string>)}
            style={{ display: 'none' }}
            onChange={(e) => { void handleFiles(e.target.files, true); e.target.value = ''; }}
          />
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <button type="button" className="btn btn-ghost btn-sm" disabled={extractingVideo > 0} onClick={() => fileInputRef.current?.click()}>
                <Paperclip size={13} />
                {extractingVideo > 0
                  ? 'Extracting video frames...'
                  : `Attach files (${attachments.length}/${MAX_ATTACHMENTS_PER_COUNCIL})`}
              </button>
              <button type="button" className="btn btn-ghost btn-sm" disabled={extractingVideo > 0} onClick={() => folderInputRef.current?.click()} title="Select a folder of photos, PDFs, or docs">
                <FolderUp size={13} /> Add folder
              </button>
            </div>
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
                UI / UX Design Mode{preset !== 'hosted_cloud' && hostedAvailable ? ' · Select Fast Cloud API for auto prototypes' : ''}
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
              {powerUserMode ? 'Quick Synthesis' : 'Quick (~30s)'}
            </div>
            <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 3 }}>
              {powerUserMode
                ? `~30s · ${effectivePreset === 'hosted_cloud' ? '~$0.04' : effectivePreset === 'offline_ollama' ? '$0 local' : '$0'} · Blind Round 1 → Draft v1`
                : `${hostedCount > 0 ? `${hostedCount} independent` : 'Independent'} perspectives combined into one clear recommendation`}
            </div>
          </button>

          <button
            type="button"
            className={`depth-option ${depth === 'thorough' ? 'active' : ''}`}
            onClick={() => setDepth('thorough')}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600, fontSize: 13 }}>
              <Sparkles size={14} style={{ color: 'var(--accent)' }} />
              {powerUserMode ? 'Thorough Critique' : 'Thorough (~60s · Recommended)'}
            </div>
            <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 3 }}>
              {powerUserMode
                ? `~90s · ${effectivePreset === 'hosted_cloud' ? '~$0.40–$1.50 flagship' : effectivePreset === 'offline_ollama' ? '$0 local' : '$0'} · Adds R2 peer critique → Draft v2`
                : 'Adds a second round where models challenge each other’s blind spots'}
            </div>
          </button>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8, paddingTop: 4, borderTop: '1px solid var(--border)' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            {powerUserMode && (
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
                  {hostedAvailable
                    ? `Fast Cloud API (${hostedCount} Vendors · $${(() => { const c = quota?.perCouncilCapUsd ?? 10; return Number.isInteger(c) ? c : c.toFixed(2); })()} cap)`
                    : 'Fast Cloud API (unconfigured)'}
                </option>
                <option value="local_runner">Local Runner CLIs (Subscriptions · $0)</option>
                <option value="offline_ollama">
                  {discoveredOllamaModels.length > 0
                    ? `Local Ollama ($0 · zero cloud LLM APIs · ${discoveredOllamaModels.length} models)`
                    : 'Local Ollama ($0 · zero cloud LLM APIs)'}
                </option>
                <option value="mcp_connected">Connected MCP Seats ($0)</option>
              </select>
            )}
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
            {powerUserMode && (effectivePreset === 'hosted_cloud' || effectivePreset === 'offline_ollama') && (
              <label
                className="btn btn-ghost btn-sm"
                style={{
                  gap: 6,
                  cursor: effectivePreset === 'offline_ollama' || dataClass === 'confidential' ? 'not-allowed' : 'pointer',
                  opacity: effectivePreset === 'offline_ollama' || dataClass === 'confidential' ? 0.55 : 1,
                }}
                title={
                  effectivePreset === 'offline_ollama'
                    ? 'Disabled in 100% offline local mode'
                    : dataClass === 'confidential'
                      ? 'Disabled for confidential councils'
                      : 'Opt in to live web search for hosted cloud seats'
                }
              >
                <input
                  type="checkbox"
                  checked={effectivePreset === 'hosted_cloud' && dataClass !== 'confidential' && enableWebGrounding}
                  disabled={effectivePreset === 'offline_ollama' || dataClass === 'confidential'}
                  onChange={(e) => setEnableWebGrounding(e.target.checked)}
                />
                <Globe size={13} />
                Live Web Grounding
              </label>
            )}
            {powerUserMode && (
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
            )}
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setShowAdvanced((v) => !v)}>
              {powerUserMode ? 'Chair & Options' : 'Constraints & Options'}
              {showAdvanced ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
            </button>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            {effectivePreset === 'hosted_cloud' && (
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11.5, color: 'var(--muted)' }}>
                <ShieldCheck size={13} style={{ color: 'var(--ok)' }} />
                {powerUserMode ? `Private API · Zero training retention${gatewayNote ? ` · ${gatewayNote}` : ''}` : `Private · ${hostedCount} independent models`}
              </span>
            )}
            {powerUserMode && effectivePreset === 'offline_ollama' && (
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11.5, color: 'var(--muted)' }}>
                <ShieldCheck size={13} style={{ color: 'var(--ok)' }} />
                $0 local inference · Zero cloud LLM APIs
              </span>
            )}
            <button type="submit" className="btn btn-primary" disabled={quotaExhausted || submitting || preparingFiles > 0 || extractingVideo > 0 || voiceState !== 'idle'}>
              {voiceState !== 'idle' ? (voiceState === 'listening' ? 'Stop voice to convene' : 'Transcribing voice...') : extractingVideo > 0 ? 'Extracting video frames...' : preparingFiles > 0 ? 'Preparing files...' : submitting ? 'Starting Council...' : powerUserMode ? 'Convene Council' : 'Ask the Council'}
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
            {preset === 'local_runner' && (
              <>
                <label className="field-label" style={{ marginBottom: 0 }}>
                  Chair / Orchestrator
                  <select className="select" aria-label="Chair / Orchestrator" value={runnerChairChoice} onChange={(e) => setRunnerChairChoice(e.target.value as RunnerChairChoice)}>
                    <option value="devin-council-bot">Devin Orchestrator Bot (default)</option>
                    <option value="claude-code" disabled={runnerCaps?.claude === false && runnerChairChoice !== 'claude-code'}>
                      Local Claude Code CLI (Runner){runnerCaps?.claude === false ? ' · not detected' : ''}
                    </option>
                    <option value="antigravity" disabled={runnerCaps?.agy === false && runnerChairChoice !== 'antigravity'}>
                      Local Antigravity CLI (Runner){runnerCaps?.agy === false ? ' · not detected' : ''}
                    </option>
                    <option value="codex" disabled={runnerCaps?.codex === false && runnerChairChoice !== 'codex'}>
                      Local Codex CLI (Runner){runnerCaps?.codex === false ? ' · not detected' : ''}
                    </option>
                    {(discoveredOllamaModels.length > 0 || runnerChairChoice === 'ollama-chair') && (
                      <option value="ollama-chair">
                        Local Ollama Chair (Runner){discoveredOllamaModels.length === 0 ? ' · unavailable' : ''}
                      </option>
                    )}
                  </select>
                </label>
                {runnerChairChoice === 'ollama-chair' && discoveredOllamaModels.length > 0 && (
                  <label className="field-label" style={{ marginBottom: 0 }}>
                    Local Ollama Chair Model
                    <select className="select" aria-label="Local Ollama Chair Model" value={effectiveRunnerOllamaChairModel} onChange={(e) => setOllamaChairModel(e.target.value)}>
                      {discoveredOllamaModels.map((m) => <option key={m} value={m}>{m}</option>)}
                    </select>
                  </label>
                )}
                {runnerChairUnavailableReason && <div style={{ fontSize: 11.5, color: 'var(--warn)' }}>{runnerChairUnavailableReason}</div>}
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
            {!powerUserMode
              ? 'Private workspace · Your questions are never used to train AI models'
              : effectivePreset === 'hosted_cloud'
                ? `Private API · Not used for training · Hard $${(quota?.perCouncilCapUsd ?? 10).toFixed(2)} cap${gatewayNote ? ` · ${gatewayNote}` : ''}`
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
