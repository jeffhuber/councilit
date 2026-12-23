import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { sha256, WorkspaceIdSchema, type Council, type CouncilReadout, type WorkspaceId } from '@councilit/shared';
import type { CouncilStore } from './store.js';

const HKDF_SALT = 'councilit-hkdf-v1', TOKEN_HKDF_INFO = 'councilit:google-docs-token:v1', TIMEOUT_MS = 15_000, DOCS_API = 'https://docs.googleapis.com/v1/documents';
export interface GoogleDocsOAuthClient { clientId: string; clientSecret: string }
export interface ResolvedGoogleDocsConfig { workspaceId: WorkspaceId; refreshToken: string; accountEmail: string; folderId: string | null; source: 'oauth' | 'env'; clientId: string; clientSecret: string }
export interface GoogleDocsStatus { connected: boolean; accountEmail: string; source: 'oauth' | 'env' | null }

export class GoogleDocsApiError extends Error {
  constructor(message: string, public readonly status: number, public readonly code = 'google_docs_api_error') { super(message); this.name = 'GoogleDocsApiError'; }
}
export class GoogleDocRevisionConflictError extends Error {
  readonly docId: string; readonly url: string; readonly expectedRevisionId: string; readonly currentRevisionId: string; readonly diffSummary: string;
  constructor(p: { docId: string; url: string; expectedRevisionId: string; currentRevisionId: string; diffSummary: string }) {
    super('Google Doc was modified externally since the last sync; refusing to overwrite manual edits.');
    this.name = 'GoogleDocRevisionConflictError';
    ({ docId: this.docId, url: this.url, expectedRevisionId: this.expectedRevisionId, currentRevisionId: this.currentRevisionId, diffSummary: this.diffSummary } = p);
  }
}

const deriveKey = (secret: string): Buffer => { if (!secret) throw new Error('Missing encryption secret for Google Docs token.'); return Buffer.from(hkdfSync('sha256', secret, HKDF_SALT, TOKEN_HKDF_INFO, 32)); };
export function encryptGoogleDocsToken(plaintext: string, encryptionSecret: string): string {
  const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', deriveKey(encryptionSecret), iv);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return `v1:${iv.toString('base64url')}:${cipher.getAuthTag().toString('base64url')}:${ct.toString('base64url')}`;
}
export function decryptGoogleDocsToken(encoded: string, encryptionSecrets: string | string[]): string {
  const parts = encoded.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') throw new Error('Invalid encrypted Google Docs token format.');
  const iv = Buffer.from(parts[1], 'base64url'), tag = Buffer.from(parts[2], 'base64url'), ct = Buffer.from(parts[3], 'base64url');
  if (iv.length !== 12 || tag.length !== 16) throw new Error('Invalid encrypted Google Docs token parameters.');
  for (const secret of (Array.isArray(encryptionSecrets) ? encryptionSecrets : [encryptionSecrets]).filter(Boolean)) {
    try { const dec = createDecipheriv('aes-256-gcm', deriveKey(secret), iv); dec.setAuthTag(tag); return Buffer.concat([dec.update(ct), dec.final()]).toString('utf8'); } catch { /* next */ }
  }
  throw new Error('Failed to decrypt Google Docs refresh token.');
}
export const getGoogleDocsOAuthClient = (env: NodeJS.ProcessEnv = process.env, fallback?: Partial<GoogleDocsOAuthClient>): GoogleDocsOAuthClient => ({
  clientId: (env.GOOGLE_DOCS_CLIENT_ID ?? fallback?.clientId ?? env.GOOGLE_OAUTH_CLIENT_ID ?? '').trim(),
  clientSecret: (env.GOOGLE_DOCS_CLIENT_SECRET ?? fallback?.clientSecret ?? env.GOOGLE_OAUTH_CLIENT_SECRET ?? '').trim(),
});
export async function resolveWorkspaceGoogleDocsConfig(store: CouncilStore, workspaceId: WorkspaceId, opts?: { encryptionSecrets?: string | string[]; env?: NodeJS.ProcessEnv; oauthFallback?: Partial<GoogleDocsOAuthClient> }): Promise<ResolvedGoogleDocsConfig | null> {
  const parsed = WorkspaceIdSchema.safeParse(workspaceId);
  if (!parsed.success) return null;
  const ws = parsed.data, env = opts?.env ?? process.env, wsUpper = ws.toUpperCase(), { clientId, clientSecret } = getGoogleDocsOAuthClient(env, opts?.oauthFallback);
  const envFolder = (env[`GOOGLE_DOCS_FOLDER_ID_${wsUpper}`] ?? '').trim();
  const folder = (pref?: string | null) => pref?.trim() || envFolder || null;
  const dbAuth = await store.getWorkspaceGoogleDocsAuth(ws);
  if (dbAuth) {
    try { const refreshToken = decryptGoogleDocsToken(dbAuth.encryptedRefreshToken, opts?.encryptionSecrets ?? []); return refreshToken ? { workspaceId: ws, refreshToken, accountEmail: dbAuth.accountEmail, folderId: folder(dbAuth.folderId), source: 'oauth', clientId, clientSecret } : null; } catch { return null; }
  }
  const envRefresh = (env[`GOOGLE_DOCS_REFRESH_TOKEN_${wsUpper}`] ?? '').trim();
  return envRefresh ? { workspaceId: ws, refreshToken: envRefresh, accountEmail: '', folderId: folder(null), source: 'env', clientId, clientSecret } : null;
}
export async function getWorkspaceGoogleDocsStatus(store: CouncilStore, workspaceId: WorkspaceId, opts?: { encryptionSecrets?: string | string[]; env?: NodeJS.ProcessEnv; oauthFallback?: Partial<GoogleDocsOAuthClient> }): Promise<GoogleDocsStatus> {
  const cfg = await resolveWorkspaceGoogleDocsConfig(store, workspaceId, opts);
  return cfg && cfg.clientId && cfg.clientSecret ? { connected: true, accountEmail: cfg.accountEmail, source: cfg.source } : { connected: false, accountEmail: '', source: null };
}
export async function exchangeRefreshToken(refreshToken: string, opts: { clientId: string; clientSecret: string; fetchImpl?: typeof fetch }): Promise<string> {
  const res = await (opts.fetchImpl ?? fetch)('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: AbortSignal.timeout(TIMEOUT_MS), body: new URLSearchParams({ client_id: opts.clientId, client_secret: opts.clientSecret, refresh_token: refreshToken, grant_type: 'refresh_token' }) });
  const data = (await res.json().catch(() => ({}))) as { access_token?: string; error?: string };
  if (!res.ok || !data.access_token) throw new GoogleDocsApiError(`Google token refresh failed (${res.status}).`, res.status, data.error ?? 'token_refresh_failed');
  return data.access_token;
}
export async function fetchVerifiedGoogleEmail(accessToken: string, fetchImpl?: typeof fetch): Promise<string> {
  const res = await (fetchImpl ?? fetch)('https://openidconnect.googleapis.com/v1/userinfo', { headers: { Authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) return '';
  const profile = (await res.json().catch(() => ({}))) as { email?: string; email_verified?: boolean };
  return profile.email_verified === true && typeof profile.email === 'string' ? profile.email.trim().toLowerCase() : '';
}

const stripInline = (line: string) => line.replace(/`([^`\n]+)`/g, '$1').replace(/\*\*([^*\n]+)\*\*/g, '$1').replace(/(^|\s)_([^_\n]+)_(?=\s|[.,:;!?)]|$)/g, '$1$2');
type HeadingType = 'HEADING_1' | 'HEADING_2' | 'HEADING_3';

export function buildGoogleDocRequests(markdown: string, startIndex = 1): { plainText: string; requests: Array<Record<string, unknown>> } {
  const out: Array<{ text: string; heading?: HeadingType; bullet?: boolean }> = [];
  for (const raw of markdown.trim().replace(/\r\n?/g, '\n').split('\n')) {
    if (/^\|\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(raw.trim())) continue;
    let text = raw, heading: HeadingType | undefined, bullet = false;
    if (text.startsWith('### ')) { heading = 'HEADING_3'; text = text.slice(4); }
    else if (text.startsWith('## ')) { heading = 'HEADING_2'; text = text.slice(3); }
    else if (text.startsWith('# ')) { heading = 'HEADING_1'; text = text.slice(2); }
    else if (text.startsWith('> ')) text = text.slice(2);
    else if (/^\s*[-*]\s+/.test(text)) { bullet = true; text = text.replace(/^\s*[-*]\s+/, ''); }
    else if (text.trim().startsWith('|') && text.trim().endsWith('|')) {
      const cells = text.trim().slice(1, -1).split('|').map((c) => stripInline(c.trim()));
      text = cells.length === 2 ? `${cells[0]}: ${cells[1]}` : cells.join(' | ');
    }
    out.push({ text: stripInline(text), heading, bullet });
  }
  const plainText = `${out.map((l) => l.text).join('\n')}\n`;
  const requests: Array<Record<string, unknown>> = [
    { insertText: { location: { index: startIndex }, text: plainText } },
    { updateParagraphStyle: { range: { startIndex, endIndex: startIndex + plainText.length }, paragraphStyle: { namedStyleType: 'NORMAL_TEXT' }, fields: 'namedStyleType' } },
  ];
  let cursor = startIndex;
  const bullets: Array<{ startIndex: number; endIndex: number }> = [];
  for (const line of out) {
    const lineStart = cursor, lineEnd = cursor + line.text.length + 1;
    if (line.heading) requests.push({ updateParagraphStyle: { range: { startIndex: lineStart, endIndex: lineEnd }, paragraphStyle: { namedStyleType: line.heading }, fields: 'namedStyleType' } });
    else if (line.bullet) {
      const prev = bullets[bullets.length - 1];
      if (prev && prev.endIndex === lineStart) prev.endIndex = lineEnd; else bullets.push({ startIndex: lineStart, endIndex: lineEnd });
    }
    cursor = lineEnd;
  }
  for (const range of bullets) requests.push({ createParagraphBullets: { range, bulletPreset: 'BULLET_DISC_CIRCLE_SQUARE' } });
  return { plainText, requests };
}

interface GoogleDocPayload { documentId?: string; revisionId?: string; writeControl?: { requiredRevisionId?: string }; body?: { content?: Array<{ endIndex?: number; paragraph?: { elements?: Array<{ textRun?: { content?: string } }> } }> } }

function summarizeDocDiff(remoteText: string, readoutText: string): string {
  const norm = (s: string) => s.replace(/\r\n?/g, '\n').split('\n').map((l) => l.trim()).filter(Boolean);
  const rLines = norm(remoteText), eSet = new Set(norm(readoutText)), rSet = new Set(rLines);
  const added = rLines.filter((l) => !eSet.has(l)).length, removed = norm(readoutText).filter((l) => !rSet.has(l)).length;
  return `${added} line(s) added/edited in Google Doc, ${removed} readout line(s) differ.`;
}

export async function exportCouncilToGoogleDoc(params: {
  council: Council; readout: CouncilReadout; accessToken: string; folderId?: string | null; mode: 'sync' | 'create_new'; fetchImpl?: typeof fetch;
}): Promise<{ action: 'created' | 'updated'; googleDoc: NonNullable<Council['googleDoc']> }> {
  const { council, readout, accessToken, folderId, mode } = params, fetchFn = params.fetchImpl ?? fetch;
  const headers = { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' };
  const docUrl = (id: string) => `https://docs.google.com/document/d/${encodeURIComponent(id)}/edit`;
  const lastSyncedDraftHash = council.drafts[council.drafts.length - 1]?.draftHash ?? `readout:${sha256(readout.markdown).slice(0, 16)}`;
  const { plainText, requests: insertRequests } = buildGoogleDocRequests(readout.markdown);
  const fetchDoc = async (docId: string, fields?: string): Promise<GoogleDocPayload> => {
    const r = await fetchFn(`${DOCS_API}/${encodeURIComponent(docId)}${fields ? `?fields=${encodeURIComponent(fields)}` : ''}`, { headers: { Authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!r.ok) throw new GoogleDocsApiError(`Failed to read Google Doc (${r.status}).`, r.status);
    return (await r.json()) as GoogleDocPayload;
  };
  const runBatch = async (docId: string, requests: Array<Record<string, unknown>>, requiredRevisionId: string, isSync: boolean): Promise<string> => {
    const r = await fetchFn(`${DOCS_API}/${encodeURIComponent(docId)}:batchUpdate`, { method: 'POST', headers, signal: AbortSignal.timeout(TIMEOUT_MS), body: JSON.stringify({ requests, writeControl: { requiredRevisionId } }) });
    if (!r.ok) {
      const errBody = await r.text().catch(() => '');
      const isRevConflict = r.status === 409 || r.status === 412 || (r.status === 400 && /FAILED_PRECONDITION|requiredRevisionId|revision/i.test(errBody));
      if (isSync && isRevConflict) throw new GoogleDocRevisionConflictError({ docId, url: council.googleDoc?.url || docUrl(docId), expectedRevisionId: requiredRevisionId, currentRevisionId: 'changed_concurrently', diffSummary: 'Google Docs rejected requiredRevisionId because the document changed concurrently.' });
      throw new GoogleDocsApiError(`Google Docs write failed (${r.status}).`, r.status);
    }
    const nextRev = ((await r.json().catch(() => ({}))) as GoogleDocPayload).writeControl?.requiredRevisionId ?? '';
    if (!nextRev) throw new GoogleDocsApiError('Google Docs did not return updated revisionId.', 502);
    return nextRev;
  };
  if (!council.googleDoc || mode === 'create_new') {
    let docId = '', initialRev = '';
    if (folderId) {
      const dr = await fetchFn('https://www.googleapis.com/drive/v3/files?fields=id', { method: 'POST', headers, signal: AbortSignal.timeout(TIMEOUT_MS), body: JSON.stringify({ name: readout.title, mimeType: 'application/vnd.google-apps.document', parents: [folderId] }) });
      if (!dr.ok) throw new GoogleDocsApiError(`Drive folder creation failed (${dr.status}).`, dr.status);
      docId = ((await dr.json()) as { id?: string }).id ?? '';
      if (docId) initialRev = (await fetchDoc(docId, 'documentId,revisionId')).revisionId ?? '';
    } else {
      const cr = await fetchFn(DOCS_API, { method: 'POST', headers, signal: AbortSignal.timeout(TIMEOUT_MS), body: JSON.stringify({ title: readout.title }) });
      if (!cr.ok) throw new GoogleDocsApiError(`Google Docs create failed (${cr.status}).`, cr.status);
      const created = (await cr.json()) as GoogleDocPayload;
      docId = created.documentId ?? ''; initialRev = created.revisionId ?? (docId ? (await fetchDoc(docId, 'revisionId')).revisionId ?? '' : '');
    }
    if (!docId || !initialRev) throw new GoogleDocsApiError('Google Docs did not return documentId/revisionId.', 502);
    return { action: 'created', googleDoc: { docId, lastRevisionId: await runBatch(docId, insertRequests, initialRev, false), lastSyncedDraftHash, url: docUrl(docId) } };
  }
  const { docId, lastRevisionId } = council.googleDoc, url = council.googleDoc.url || docUrl(docId), cur = await fetchDoc(docId), curRev = cur.revisionId ?? '';
  let endIndex = 2; const chunks: string[] = [];
  for (const el of cur.body?.content ?? []) {
    if (typeof el.endIndex === 'number' && el.endIndex > endIndex) endIndex = el.endIndex;
    for (const pe of el.paragraph?.elements ?? []) if (typeof pe.textRun?.content === 'string') chunks.push(pe.textRun.content);
  }
  if (!curRev || curRev !== lastRevisionId) throw new GoogleDocRevisionConflictError({ docId, url, expectedRevisionId: lastRevisionId, currentRevisionId: curRev || 'unknown', diffSummary: summarizeDocDiff(chunks.join(''), plainText) });
  return { action: 'updated', googleDoc: { docId, lastRevisionId: await runBatch(docId, endIndex > 2 ? [{ deleteContentRange: { range: { startIndex: 1, endIndex: endIndex - 1 } } }, ...insertRequests] : insertRequests, lastRevisionId, true), lastSyncedDraftHash, url } };
}
