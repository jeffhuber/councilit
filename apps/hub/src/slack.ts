import { createHmac, timingSafeEqual } from 'node:crypto';
import { getCouncilSpentUsd, WorkspaceIdSchema, type Council, type DataClass, type DeliberationDepth, type WorkspaceId } from '@councilit/shared';

export interface VerifySlackSignatureInput { signingSecret: string; timestamp: string | undefined; signature: string | undefined; rawBody: string | undefined; nowMs?: number; }
export type ParsedSlackCouncilCommand =
  | { ok: true; title: string; problem: string; deliberationDepth: DeliberationDepth; enableWebGrounding: boolean; dataClass: DataClass; requestedWorkspace?: WorkspaceId }
  | { ok: false; error: string };
export interface SlackBlockKitPayload { text: string; blocks: Array<Record<string, unknown>>; }

export const ACCEPTABLE_SLACK_STATUSES = new Set<Council['status']>(['ready_to_accept', 'needs_evidence', 'needs_preference', 'degraded']);
const escMrkdwn = (raw: string) => raw.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const clipText = (raw: string, max: number) => (raw.length <= max ? raw : `${raw.slice(0, Math.max(0, max - 3)).trimEnd()}...`);

export function verifySlackSignature({ signingSecret, timestamp, signature, rawBody, nowMs }: VerifySlackSignatureInput): boolean {
  if (typeof signingSecret !== 'string' || !signingSecret.trim() || typeof timestamp !== 'string' || typeof signature !== 'string' || typeof rawBody !== 'string') return false;
  if (!/^\d{1,12}$/.test(timestamp) || !signature.startsWith('v0=')) return false;
  const tsSec = Number.parseInt(timestamp, 10), nowSec = Math.floor((nowMs ?? Date.now()) / 1000);
  if (!Number.isFinite(tsSec) || !Number.isFinite(nowSec) || Math.abs(nowSec - tsSec) > 300) return false;
  const expected = `v0=${createHmac('sha256', signingSecret).update(`v0:${timestamp}:${rawBody}`, 'utf8').digest('hex')}`;
  const a = Buffer.from(signature, 'utf8'), b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export function parseSlackCouncilCommand(rawText: string): ParsedSlackCouncilCommand {
  if (typeof rawText !== 'string') return { ok: false, error: 'Please provide a problem statement for `/council`.' };
  let deliberationDepth: DeliberationDepth = 'quick', hasWeb = false, isConfidential = false;
  let requestedWorkspace: WorkspaceId | undefined, invalidWs = false, wsConflict = false;

  const stripped = rawText.replace(/\[(thorough|web|confidential|ws:[^\]]*)\]/gi, (_m, rawToken: string) => {
    const token = rawToken.trim().toLowerCase();
    if (token === 'thorough') deliberationDepth = 'thorough';
    else if (token === 'web') hasWeb = true;
    else if (token === 'confidential') isConfidential = true;
    else if (token.startsWith('ws:')) {
      const parsed = WorkspaceIdSchema.safeParse(token.slice(3).trim());
      if (!parsed.success) invalidWs = true;
      else if (requestedWorkspace && requestedWorkspace !== parsed.data) wsConflict = true;
      else requestedWorkspace = parsed.data;
    }
    return ' ';
  });
  if (invalidWs) return { ok: false, error: 'Invalid [ws:<workspace>] flag. Use a lowercase workspace slug (e.g. personal).' };
  if (wsConflict) return { ok: false, error: 'Conflicting [ws:<workspace>] flags; specify at most one workspace.' };

  const problem = stripped.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g, ' ').replace(/[ \t]+\n/g, '\n').replace(/\n[ \t]+/g, '\n').replace(/[ \t]{2,}/g, ' ').trim().slice(0, 24_000);
  if (problem.length < 5) return { ok: false, error: 'Please provide a problem statement (at least 5 characters), e.g. `/council Should we adopt Postgres? [thorough]`.' };

  const firstLine = (problem.split(/\r?\n/).find((l) => l.trim().length > 0) ?? problem).replace(/\s+/g, ' ').trim();
  const title = clipText(firstLine.length >= 2 ? firstLine : problem.replace(/\s+/g, ' ').trim(), 100);
  return {
    ok: true, title, problem, deliberationDepth,
    enableWebGrounding: !isConfidential && hasWeb,
    dataClass: isConfidential ? 'confidential' : 'personal_nonsensitive',
    ...(requestedWorkspace ? { requestedWorkspace } : {}),
  };
}

export function buildSlackCouncilBlocks(council: Council, publicBaseUrl: string): SlackBlockKitPayload {
  const cleanTitle = clipText(council.title.replace(/[\r\n\u0000-\u001f\u007f]+/g, ' ').trim() || council.id, 150);
  const warRoomUrl = `${publicBaseUrl.replace(/\/+$/, '')}/?council=${encodeURIComponent(council.id)}`;
  const latestDraft = council.drafts[council.drafts.length - 1];
  const spentUsd = getCouncilSpentUsd(council);

  const statusParts = [`*Status:* \`${council.status}\``];
  if (council.deliberationDepth === 'thorough') statusParts.push('`thorough`');
  if (council.enableWebGrounding) statusParts.push('`web`');
  if (council.accepted) statusParts.push(`Accepted v${council.accepted.draftVersion} by ${escMrkdwn(council.accepted.ownerName || council.accepted.ownerId)}`);

  const prefix = latestDraft ? `${statusParts.join(' · ')}\n*Draft v${latestDraft.version}*\n` : `${statusParts.join(' · ')}\n`;
  const body = escMrkdwn((latestDraft ? latestDraft.markdown : council.problem).trim());
  const sectionText = `${prefix}${clipText(body, Math.max(0, 2200 - prefix.length))}`;

  const elements: Array<Record<string, unknown>> = [
    { type: 'button', text: { type: 'plain_text', text: 'Open in War Room', emoji: true }, url: warRoomUrl, action_id: 'council_open_war_room' },
  ];
  if (latestDraft && latestDraft.briefRevision === council.briefRevision && ACCEPTABLE_SLACK_STATUSES.has(council.status)) {
    elements.push({
      type: 'button', style: 'primary',
      text: { type: 'plain_text', text: `Accept Draft v${latestDraft.version}`, emoji: true },
      action_id: 'council_accept_draft',
      value: JSON.stringify({ councilId: council.id, draftHash: latestDraft.draftHash }),
    });
  }

  return {
    text: `Council ${council.id}: ${cleanTitle} (${council.status}) — ${warRoomUrl}`,
    blocks: [
      { type: 'header', text: { type: 'plain_text', text: cleanTitle, emoji: true } },
      { type: 'section', text: { type: 'mrkdwn', text: sectionText } },
      { type: 'context', elements: [{ type: 'mrkdwn', text: `Council \`${council.id}\` · Workspace \`${council.workspaceId}\` · Brief rev ${council.briefRevision} · Spend $${spentUsd.toFixed(2)} / $${council.budgetCapUsd.toFixed(2)}` }] },
      { type: 'actions', elements },
    ],
  };
}

export function isValidSlackResponseUrl(responseUrl: string): boolean {
  try {
    const u = new URL(responseUrl);
    return u.origin === 'https://hooks.slack.com' && u.username === '' && u.password === '' && u.pathname.length > 1;
  } catch { return false; }
}

export async function postSlackResponseUrl(responseUrl: string, payload: unknown, fetchImpl: typeof fetch = fetch): Promise<{ ok: true; status: number }> {
  if (!isValidSlackResponseUrl(responseUrl)) throw new Error('Slack response_url must target https://hooks.slack.com/');
  const res = await fetchImpl(new URL(responseUrl).toString(), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload), redirect: 'manual', signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Slack response_url failed (HTTP ${res.status})`);
  return { ok: true, status: res.status };
}
