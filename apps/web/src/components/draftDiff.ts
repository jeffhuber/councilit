import type { DraftVersion, Finding, Severity } from '@councilit/shared';

export const MAX_DIFF_LINES = 600;
const HEADING_RE = /^#{1,3}\s+(.+)$/;
const SEVERITY_RANK: Record<Severity, number> = { P0: 0, P1: 1, P2: 2 };

export type DiffLineType = 'add' | 'remove' | 'context';
export interface DiffLine { type: DiffLineType; text: string; oldLine?: number; newLine?: number; section?: string; }
export interface DraftDiffResult { lines: DiffLine[]; addedCount: number; removedCount: number; unchangedCount: number; truncated: boolean; }
export type DiffDisplayRow = { kind: 'line'; line: DiffLine } | { kind: 'skip'; count: number };
export interface LinkedDisposition {
  findingId: string; severity: Severity; decision: 'accepted' | 'rejected'; reason: string;
  summary: string; seatId: string | null; vendor: string | null; modelId: string | null; isBlocking: boolean;
}
export interface DraftDeltaSummary {
  fromVersion: number; toVersion: number; diff: DraftDiffResult; artifactChanged: boolean;
  dispositions: LinkedDisposition[]; acceptedBlocking: LinkedDisposition[]; rejectedBlocking: LinkedDisposition[];
}

const splitLines = (md: string): string[] => (md ? md.replace(/\r\n?/g, '\n').split('\n') : []);
const headingOf = (line: string): string | undefined => HEADING_RE.exec(line.trim())?.[1]?.trim();

function attachSections(raw: DiffLine[]): DiffLine[] {
  let oldSec: string | undefined, newSec: string | undefined;
  return raw.map((line) => {
    const h = headingOf(line.text);
    if (line.type !== 'add' && h) oldSec = h;
    if (line.type !== 'remove' && h) newSec = h;
    const section = line.type === 'remove' ? oldSec : newSec;
    return section ? { ...line, section } : line;
  });
}

function computeTruncatedDiff(before: string[], after: string[]): DraftDiffResult {
  let p = 0, s = 0, baseSec: string | undefined;
  while (p < before.length && p < after.length && before[p] === after[p]) baseSec = headingOf(before[p++]) ?? baseSec;
  while (s < before.length - p && s < after.length - p && before[before.length - 1 - s] === after[after.length - 1 - s]) s += 1;

  const removedCount = before.length - s - p;
  const addedCount = after.length - s - p;
  const remBudget = Math.min(removedCount, Math.max(Math.floor(MAX_DIFF_LINES / 2), MAX_DIFF_LINES - addedCount));
  const addBudget = Math.min(addedCount, MAX_DIFF_LINES - remBudget);
  const lines: DiffLine[] = [];

  const pushSlice = (src: string[], type: 'remove' | 'add', count: number) => {
    let sec = baseSec;
    for (let k = 0; k < count; k += 1) {
      const idx = p + k;
      sec = headingOf(src[idx]) ?? sec;
      lines.push({
        type,
        text: src[idx],
        ...(type === 'remove' ? { oldLine: idx + 1 } : { newLine: idx + 1 }),
        ...(sec ? { section: sec } : {}),
      });
    }
  };
  pushSlice(before, 'remove', remBudget);
  pushSlice(after, 'add', addBudget);
  return { lines, addedCount, removedCount, unchangedCount: p + s, truncated: true };
}

export function computeDraftDiff(beforeMarkdown: string, afterMarkdown: string): DraftDiffResult {
  const before = splitLines(beforeMarkdown);
  const after = splitLines(afterMarkdown);
  if (before.length > MAX_DIFF_LINES || after.length > MAX_DIFF_LINES) return computeTruncatedDiff(before, after);

  const m = before.length, n = after.length, cols = n + 1;
  const dp = new Uint16Array((m + 1) * cols);
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[i * cols + j] = before[i] === after[j]
        ? dp[(i + 1) * cols + j + 1] + 1
        : Math.max(dp[(i + 1) * cols + j], dp[i * cols + j + 1]);
    }
  }

  const raw: DiffLine[] = [];
  let addedCount = 0, removedCount = 0, unchangedCount = 0, i = 0, j = 0;
  while (i < m || j < n) {
    if (i < m && j < n && before[i] === after[j]) { raw.push({ type: 'context', text: before[i], oldLine: ++i, newLine: ++j }); unchangedCount += 1; }
    else if (i < m && (j === n || dp[(i + 1) * cols + j] >= dp[i * cols + j + 1])) { raw.push({ type: 'remove', text: before[i], oldLine: ++i }); removedCount += 1; }
    else { raw.push({ type: 'add', text: after[j], newLine: ++j }); addedCount += 1; }
  }
  return { lines: attachSections(raw), addedCount, removedCount, unchangedCount, truncated: false };
}

export function filterChangedLinesWithContext(lines: DiffLine[], radius = 2): DiffDisplayRow[] {
  const keep = new Uint8Array(lines.length);
  let hasChanges = false;
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].type === 'context') continue;
    hasChanges = true;
    for (let k = Math.max(0, i - radius); k <= Math.min(lines.length - 1, i + radius); k += 1) keep[k] = 1;
  }
  if (!hasChanges) return [];
  const rows: DiffDisplayRow[] = [];
  let skipped = 0;
  for (let i = 0; i < lines.length; i += 1) {
    if (keep[i]) {
      if (skipped > 0) { rows.push({ kind: 'skip', count: skipped }); skipped = 0; }
      rows.push({ kind: 'line', line: lines[i] });
    } else skipped += 1;
  }
  if (skipped > 0) rows.push({ kind: 'skip', count: skipped });
  return rows;
}

export function buildDraftDeltaSummary(
  prevDraft: DraftVersion,
  nextDraft: DraftVersion,
  findings: Finding[],
  allDrafts?: DraftVersion[],
): DraftDeltaSummary {
  const byId = new Map(findings.map((f) => [f.id, f]));
  const rangeDrafts = nextDraft.version <= prevDraft.version
    ? []
    : allDrafts
      ? [...allDrafts].filter((d) => d.version > prevDraft.version && d.version <= nextDraft.version).sort((a, b) => a.version - b.version)
      : [nextDraft];
  const latest = new Map<string, DraftVersion['dispositions'][number]>();
  for (const draft of rangeDrafts) for (const d of draft.dispositions) latest.set(d.findingId, d);

  const dispositions: LinkedDisposition[] = [...latest.values()]
    .map((d) => {
      const f = byId.get(d.findingId);
      const severity = f?.severity ?? d.severity;
      return {
        findingId: d.findingId, severity, decision: d.decision, reason: d.reason,
        summary: f?.summary ?? 'Critique finding', seatId: f?.seatId ?? null,
        vendor: f?.vendor ?? null, modelId: f?.modelId ?? null, isBlocking: severity === 'P0' || severity === 'P1',
      };
    })
    .sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || (a.decision === b.decision ? 0 : a.decision === 'accepted' ? -1 : 1));

  return {
    fromVersion: prevDraft.version, toVersion: nextDraft.version,
    diff: computeDraftDiff(prevDraft.markdown, nextDraft.markdown),
    artifactChanged: (prevDraft.artifactHtml ?? '') !== (nextDraft.artifactHtml ?? ''),
    dispositions,
    acceptedBlocking: dispositions.filter((d) => d.isBlocking && d.decision === 'accepted'),
    rejectedBlocking: dispositions.filter((d) => d.isBlocking && d.decision === 'rejected'),
  };
}
