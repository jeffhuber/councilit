import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import {
  buildCouncilReadout, createCouncil, MAX_ATTACHMENTS_PER_COUNCIL, MAX_ATTACHMENT_BYTES, MAX_HOSTED_CLOUD_BUDGET_CAP_USD, scanSensitiveData, WorkspaceIdSchema,
  type AllowedAttachmentMime, type Council, type CouncilAttachment, type DataClass, type DeliberationDepth, type SeatConfig, type WorkspaceId,
} from '@councilit/shared';
import { htmlToSafePlainText, isPrivateOrReservedIp, prepareAttachmentUpload, type StoredAttachmentFile } from './attachments.js';
import type { HubAuthService } from './auth.js';
import type { HostedCloudSeatRunner } from './cloud-seats.js';
import { resolveMailFromAddress } from './mail.js';
import { renderReadoutPdf } from './pdf.js';
import type { CouncilStore, EmailIntakeJobRecord } from './store.js';

export interface EmailIntakeConfig { webhookSecret?: string; resendApiKey?: string; mailFromAddress?: string; domains?: string[]; allowPaidCloud?: boolean; budgetCapUsd?: number; warRoomBaseUrl?: string; fetchImpl?: typeof fetch; pdfExtractImpl?: (buf: Buffer) => Promise<string>; pdfRenderPagesImpl?: (buf: Buffer) => Promise<Buffer[]>; nowMs?: () => number; }
export interface EmailIntakeDeps { store: CouncilStore; auth: HubAuthService; cloudSeats: HostedCloudSeatRunner; publicBaseUrl: string; onCouncilCreated: (council: Council) => Promise<void>; scanFields?: (fields: Array<{ field: string; text: string }>) => Array<{ field: string; kind: string; label: string; preview: string }>; }
export interface InboundWebhookResult { status: number; body: Record<string, unknown>; }

const DEFAULT_DOMAINS = ['councilit.com', 'councilit.ai'];
const DEFAULT_KNOWN_WORKSPACES = new Set<WorkspaceId>(['personal']);
const DEFAULT_DISPLAY_ALIASES = ['ask', 'personal'] as const;
const SUPPORTED_MIMES = new Set<AllowedAttachmentMime>(['application/pdf', 'text/plain', 'text/markdown', 'text/html']);
const DONE_STATUSES = new Set<Council['status']>(['ready_to_accept', 'needs_evidence', 'needs_preference', 'degraded', 'accepted']);
const LOOP_PRECEDENCES = new Set(['bulk', 'list', 'auto_reply', 'junk']);

const escHtml = (v: string) => v.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
const cleanLine = (raw: string, max = 200) => raw.replace(/[\r\n\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const stripRe = (s: string) => { let r = cleanLine(s); while (r.length >= 3 && r.slice(0, 3).toLowerCase() === 're:') r = r.slice(3).trim(); return r || 'Council Request'; };
const hdrCI = (h: Record<string, string | string[] | undefined>, k: string) => {
  for (const [n, v] of Object.entries(h)) if (n.toLowerCase() === k) return Array.isArray(v) ? String(v[0] ?? '').trim() : String(v ?? '').trim();
  return '';
};
const normHdrs = (raw: unknown): Record<string, string> => {
  const out: Record<string, string> = {};
  if (Array.isArray(raw)) { for (const x of raw) if (x && typeof x === 'object' && 'name' in x && 'value' in x) { const k = String((x as { name: unknown }).name).trim().toLowerCase(); if (!(k in out)) out[k] = String((x as { value: unknown }).value).trim().toLowerCase(); } }
  else if (raw && typeof raw === 'object') { for (const [k, v] of Object.entries(raw as Record<string, unknown>)) if (typeof v === 'string') out[k.trim().toLowerCase()] = v.trim().toLowerCase(); }
  return out;
};
const isLoopHdrs = (h: Record<string, string>) => Boolean((h['auto-submitted'] && h['auto-submitted'] !== 'no') || (h.precedence && LOOP_PRECEDENCES.has(h.precedence)));
const replyHdrs = (id: string | null) => (id ? { headers: { 'In-Reply-To': id, References: id } } : {});

// Fail-closed sender auth: require Resend's provider-computed authentication verdict (never raw email headers).
function hasVerifiedSenderAuth(authObj: unknown): boolean {
  if (!authObj || typeof authObj !== 'object' || Array.isArray(authObj)) return false;
  const a = authObj as { dmarc?: unknown; dkim?: unknown; spf?: unknown };
  const norm = (v: unknown) => (typeof v === 'string' ? v.trim().toLowerCase() : '');
  return norm(a.dmarc) === 'pass' && (norm(a.dkim) === 'pass' || norm(a.spf) === 'pass');
}

export function extractBareEmail(raw: string): string {
  const t = raw.trim();
  if (!t || t.length > 320) return '';
  const lt = t.lastIndexOf('<'), gt = lt !== -1 ? t.indexOf('>', lt + 1) : -1;
  const c = (lt !== -1 && gt > lt ? t.slice(lt + 1, gt) : t).trim().toLowerCase(), at = c.indexOf('@');
  if (at <= 0 || at !== c.lastIndexOf('@') || at === c.length - 1) return '';
  for (let i = 0; i < c.length; i += 1) { const ch = c.charCodeAt(i); if (ch <= 0x20 || ch >= 0x7f || ch === 0x22 || ch === 0x27 || ch === 0x3c || ch === 0x3e) return ''; }
  return c;
}

export function verifyInboundWebhookSignature(rawBody: Buffer, headers: Record<string, string | string[] | undefined>, secret: string, nowSec = Math.floor(Date.now() / 1000)): boolean {
  const id = hdrCI(headers, 'svix-id') || hdrCI(headers, 'webhook-id'), ts = hdrCI(headers, 'svix-timestamp') || hdrCI(headers, 'webhook-timestamp'), sig = hdrCI(headers, 'svix-signature') || hdrCI(headers, 'webhook-signature');
  if (!secret || !id || !ts || !sig || !/^\d{1,12}$/.test(ts)) return false;
  const tsSec = Number.parseInt(ts, 10);
  if (!Number.isFinite(tsSec) || Math.abs(nowSec - tsSec) > 300) return false;
  const key = secret.startsWith('whsec_') ? Buffer.from(secret.slice(6), 'base64') : Buffer.from(secret, 'utf8');
  if (key.length === 0) return false;
  const expected = Buffer.from(createHmac('sha256', key).update(`${id}.${ts}.${rawBody.toString('utf8')}`, 'utf8').digest('base64'), 'utf8');
  return sig.split(/\s+/).some((p) => { const i = p.indexOf(','); if (i <= 0 || p.slice(0, i) !== 'v1') return false; const b = Buffer.from(p.slice(i + 1), 'utf8'); return b.length === expected.length && timingSafeEqual(b, expected); });
}

export function resolveInboundAlias(params: { from: string; to?: string | string[]; cc?: string | string[]; headers?: unknown; domains?: string[]; mailFromAddress?: string; knownWorkspaces?: Iterable<WorkspaceId> }):
  | { ok: true; senderEmail: string; alias: string; explicitWorkspace: WorkspaceId | null; explicitWorkspaces: WorkspaceId[] } | { ok: false; reason: string } {
  const allowed = new Set((params.domains?.length ? params.domains : DEFAULT_DOMAINS).map((d) => d.trim().toLowerCase()).filter(Boolean));
  const knownWs = params.knownWorkspaces ? new Set(params.knownWorkspaces) : DEFAULT_KNOWN_WORKSPACES;
  const senderEmail = extractBareEmail(params.from), selfFrom = extractBareEmail(params.mailFromAddress ?? '');
  if (!senderEmail) return { ok: false, reason: 'invalid_sender' };
  if (allowed.has(senderEmail.slice(senderEmail.indexOf('@') + 1)) || (selfFrom && senderEmail === selfFrom)) return { ok: false, reason: 'loop_sender' };
  if (isLoopHdrs(normHdrs(params.headers))) return { ok: false, reason: 'auto_generated_loop' };
  const flat = (v?: string | string[]) => (Array.isArray(v) ? v : typeof v === 'string' ? [v] : []).flatMap((s) => (typeof s === 'string' ? s.split(',') : []));
  let explicit: { alias: string; ws: WorkspaceId } | null = null, askAlias: string | null = null;
  const explicitWorkspaces: WorkspaceId[] = [];
  for (const rcpt of [...flat(params.to), ...flat(params.cc)]) {
    const bare = extractBareEmail(rcpt);
    if (!bare) continue;
    const at = bare.indexOf('@'), local = bare.slice(0, at);
    if (!allowed.has(bare.slice(at + 1))) continue;
    if (local === 'ask') {
      if (!askAlias) askAlias = bare;
      continue;
    }
    const wsCandidate = local.startsWith('ask+') ? local.slice(4) : knownWs.has(local as WorkspaceId) ? local : '';
    const parsedWs = wsCandidate ? WorkspaceIdSchema.safeParse(wsCandidate) : null;
    if (parsedWs?.success) {
      const ws = parsedWs.data;
      if (!explicit) explicit = { alias: bare, ws };
      if (!explicitWorkspaces.includes(ws)) explicitWorkspaces.push(ws);
    }
  }
  if (explicit) return { ok: true, senderEmail, alias: explicit.alias, explicitWorkspace: explicit.ws, explicitWorkspaces };
  return askAlias ? { ok: true, senderEmail, alias: askAlias, explicitWorkspace: null, explicitWorkspaces: [] } : { ok: false, reason: 'unrecognized_alias' };
}

async function downloadSafeAttachment(url: string, fetchImpl: typeof fetch, isCustomFetch: boolean): Promise<Buffer | null> {
  let u: URL; try { u = new URL(url); } catch { return null; }
  const host = u.hostname.toLowerCase();
  if (u.protocol !== 'https:' || u.username || u.password || !host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal') || (isIP(host) && isPrivateOrReservedIp(host))) return null;
  if (!isCustomFetch && !isIP(host)) { const ips = await dnsLookup(host, { all: true }).then((r) => r.map((x) => x.address)).catch(() => []); if (!ips.length || ips.some((ip) => isPrivateOrReservedIp(ip))) return null; }
  const res = await fetchImpl(u.toString(), { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(10_000) });
  const cl = Number(res.headers.get('content-length') ?? '0');
  if (res.status < 200 || res.status >= 300 || !res.body || (Number.isFinite(cl) && cl > MAX_ATTACHMENT_BYTES)) return null;
  const reader = res.body.getReader(), chunks: Uint8Array[] = [];
  for (let total = 0; ;) { const { done, value } = await reader.read(); if (done) return total > 0 ? Buffer.concat(chunks) : null; if (value && (total += value.byteLength) > MAX_ATTACHMENT_BYTES) { await reader.cancel().catch(() => undefined); return null; } if (value) chunks.push(value); }
}

export class EmailIntakeService {
  private readonly secret: string; private readonly apiKey: string; private readonly fromAddr: string; private readonly domains: string[];
  private readonly allowPaid: boolean; private readonly budgetCap: number; private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch; private readonly isCustomFetch: boolean; private readonly pdfExtract?: (b: Buffer) => Promise<string>; private readonly pdfRenderPages?: (b: Buffer) => Promise<Buffer[]>; private readonly nowMs: () => number;

  constructor(private readonly deps: EmailIntakeDeps, c: EmailIntakeConfig = {}) {
    this.secret = (c.webhookSecret ?? process.env.RESEND_WEBHOOK_SECRET ?? '').trim();
    this.apiKey = (c.resendApiKey ?? process.env.RESEND_API_KEY ?? '').trim();
    this.fromAddr = resolveMailFromAddress(c.mailFromAddress, process.env.MAIL_FROM_ADDRESS);
    const envD = (process.env.EMAIL_INTAKE_DOMAINS ?? '').split(',').map((d) => d.trim().toLowerCase()).filter(Boolean);
    this.domains = c.domains?.length ? c.domains : envD.length ? envD : [...DEFAULT_DOMAINS];
    this.allowPaid = c.allowPaidCloud ?? (process.env.EMAIL_INTAKE_ALLOW_PAID_CLOUD === 'true');
    const cap = c.budgetCapUsd ?? (process.env.EMAIL_INTAKE_BUDGET_CAP_USD ? Number(process.env.EMAIL_INTAKE_BUDGET_CAP_USD) : 2.0);
    this.budgetCap = Number.isFinite(cap) && cap >= 0 ? Math.min(cap, MAX_HOSTED_CLOUD_BUDGET_CAP_USD) : 2.0;
    this.baseUrl = (c.warRoomBaseUrl ?? deps.publicBaseUrl).replace(/\/+$/, '');
    this.isCustomFetch = Boolean(c.fetchImpl); this.fetchImpl = c.fetchImpl ?? fetch; this.pdfExtract = c.pdfExtractImpl; this.pdfRenderPages = c.pdfRenderPagesImpl; this.nowMs = c.nowMs ?? Date.now;
  }

  isEnabled(): boolean { return Boolean(this.secret && this.apiKey); }
  getAliases(): string[] { const dom = this.domains[0] ?? 'councilit.com'; return DEFAULT_DISPLAY_ALIASES.map((l) => `${l}@${dom}`); }

  private async sendResend(payload: Record<string, unknown>): Promise<void> {
    if (!this.apiKey) throw new Error('resend_api_key_not_configured');
    const res = await this.fetchImpl('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(15_000), body: JSON.stringify(payload) });
    if (!res.ok) throw new Error(`resend_send_failed_http_${res.status}`);
  }

  private async fetchReceiving(path: string): Promise<Record<string, unknown> | null> {
    if (!this.apiKey) return null;
    try { const res = await this.fetchImpl(`https://api.resend.com/emails/receiving/${path}`, { method: 'GET', headers: { Authorization: `Bearer ${this.apiKey}` }, signal: AbortSignal.timeout(10_000) }); const p = res.ok ? ((await res.json()) as unknown) : null; return p && typeof p === 'object' ? (p as Record<string, unknown>) : null; } catch { return null; }
  }

  async handleInboundWebhook(rawBody: Buffer, headers: Record<string, string | string[] | undefined>): Promise<InboundWebhookResult> {
    if (!this.isEnabled()) return { status: 503, body: { error: 'email_intake_not_configured' } };
    if (!verifyInboundWebhookSignature(rawBody, headers, this.secret, Math.floor(this.nowMs() / 1000))) return { status: 401, body: { error: 'invalid_webhook_signature' } };
    let event: Record<string, unknown>;
    try { const p = JSON.parse(rawBody.toString('utf8')) as unknown; if (!p || typeof p !== 'object' || Array.isArray(p)) return { status: 400, body: { error: 'invalid_payload' } }; event = p as Record<string, unknown>; } catch { return { status: 400, body: { error: 'invalid_json' } }; }
    if (event.type !== 'email.received') return { status: 200, body: { ok: true, ignored: true, reason: 'unsupported_event_type' } };
    const data = (event.data && typeof event.data === 'object' && !Array.isArray(event.data) ? event.data : {}) as Record<string, unknown>;
    const knownWorkspaces = await this.deps.auth.listKnownWorkspaces();
    const routed = resolveInboundAlias({
      from: typeof data.from === 'string' ? data.from : '', headers: data.headers, domains: this.domains, mailFromAddress: this.fromAddr, knownWorkspaces,
      to: Array.isArray(data.to) || typeof data.to === 'string' ? (data.to as string | string[]) : [], cc: Array.isArray(data.cc) || typeof data.cc === 'string' ? (data.cc as string | string[]) : [],
    });
    if (!routed.ok) return { status: 200, body: { ok: true, ignored: true, reason: routed.reason } };

    const access = await this.deps.auth.resolveUserAccess(routed.senderEmail);
    if (!access || !access.allowedWorkspaces.length || routed.explicitWorkspaces.some((w) => !access.allowedWorkspaces.includes(w))) return { status: 403, body: { error: 'unauthorized_sender_or_workspace' } };
    const workspaceId: WorkspaceId = routed.explicitWorkspace ?? (access.allowedWorkspaces.includes('personal') ? 'personal' : access.allowedWorkspaces[0]);
    const emailId = typeof data.email_id === 'string' ? data.email_id.trim() : '', messageId = cleanLine(typeof data.message_id === 'string' ? data.message_id : '', 250) || null;
    const providerMessageId = emailId || messageId || cleanLine(hdrCI(headers, 'svix-id') || hdrCI(headers, 'webhook-id'), 120);
    if (!providerMessageId) return { status: 400, body: { error: 'missing_message_id' } };

    let rawSubject = typeof data.subject === 'string' ? data.subject : '', textBody = typeof data.text === 'string' ? data.text : '', htmlBody = typeof data.html === 'string' ? data.html : '';
    let rawAtts = Array.isArray(data.attachments) ? (data.attachments as Array<Record<string, unknown>>) : [], emailHdrs = normHdrs(data.headers);
    let providerAuth: unknown = data.authentication;
    if ((!textBody && !htmlBody) || !hasVerifiedSenderAuth(providerAuth)) if (emailId && this.apiKey) {
      const f = await this.fetchReceiving(encodeURIComponent(emailId));
      if (!f && !textBody && !htmlBody) return { status: 502, body: { error: 'email_fetch_failed' } };
      if (f) {
        if (!textBody && typeof f.text === 'string') textBody = f.text; if (!htmlBody && typeof f.html === 'string') htmlBody = f.html;
        if (!rawSubject && typeof f.subject === 'string') rawSubject = f.subject;
        if (!rawAtts.length && Array.isArray(f.attachments)) rawAtts = f.attachments as Array<Record<string, unknown>>;
        if (f.authentication !== undefined) providerAuth = f.authentication;
        emailHdrs = { ...normHdrs(f.headers), ...emailHdrs };
        if (isLoopHdrs(emailHdrs)) return { status: 200, body: { ok: true, ignored: true, reason: 'auto_generated_loop' } };
      }
    }
    if (!hasVerifiedSenderAuth(providerAuth)) return { status: 403, body: { error: 'unauthorized_sender_or_workspace' } };

    const fullBody = textBody.trim() || (htmlBody ? htmlToSafePlainText(htmlBody) : ''), plainBody = fullBody.slice(0, 24_000);
    // [confidential] fails closed from subject or body; [thorough] and [web] are honored strictly from the sender's subject line.
    const isConf = /\[confidential\]/i.test(`${rawSubject}\n${fullBody}`);
    const dataClass: DataClass = isConf ? 'confidential' : 'personal_nonsensitive', deliberationDepth: DeliberationDepth = /\[thorough\]/i.test(rawSubject) ? 'thorough' : 'quick', enableWebGrounding = !isConf && /\[web\]/i.test(rawSubject);
    const cleanTitle = cleanLine(rawSubject.replace(/\[(thorough|web|confidential)\]/gi, ''), 160), title = cleanTitle.length >= 2 ? cleanTitle : 'Email Council Request';
    const problem = plainBody.length >= 5 ? plainBody : `${title} (submitted via email to ${routed.alias})`, councilId = `CI-${randomUUID().replaceAll('-', '').slice(0, 12).toUpperCase()}`;

    const atts: Array<{ meta: CouncilAttachment; file: StoredAttachmentFile; hasScannedPages?: boolean }> = [];
    const unscannedImages: string[] = [];
    let totalBytes = 0;
    let totalCount = 0;
    if (rawAtts.length > 0) {
      if (rawAtts.some((a) => !a.content && !a.contentBase64 && !a.download_url) && emailId && this.apiKey) {
        const lr = await this.fetchReceiving(`${encodeURIComponent(emailId)}/attachments`);
        if (!lr || !Array.isArray(lr.data)) return { status: 502, body: { error: 'attachment_fetch_failed' } };
        rawAtts = lr.data as Array<Record<string, unknown>>;
      }
      for (const a of rawAtts.slice(0, MAX_ATTACHMENTS_PER_COUNCIL)) {
        const mime = String(a.content_type ?? a.mimeType ?? '').split(';')[0].trim().toLowerCase();
        if (mime.startsWith('image/')) { unscannedImages.push(typeof a.filename === 'string' && a.filename.trim() ? a.filename.trim() : 'image'); continue; }
        if (!SUPPORTED_MIMES.has(mime as AllowedAttachmentMime)) continue;
        let b64 = typeof a.contentBase64 === 'string' ? a.contentBase64 : typeof a.content === 'string' ? a.content : '';
        if (!b64 && typeof a.download_url === 'string') { const dl = await downloadSafeAttachment(a.download_url, this.fetchImpl, this.isCustomFetch).catch(() => null); if (!dl) return { status: 502, body: { error: 'attachment_download_failed' } }; b64 = dl.toString('base64'); }
        if (!b64) continue;
        try {
          const p = await prepareAttachmentUpload({ rawInput: { filename: typeof a.filename === 'string' && a.filename.trim() ? a.filename.trim() : 'attachment', mimeType: mime as AllowedAttachmentMime, contentBase64: b64 }, councilId, workspaceId, dataClass, existingCount: totalCount, existingTotalBytes: totalBytes, pdfExtractImpl: this.pdfExtract, pdfRenderPagesImpl: this.pdfRenderPages });
          totalCount += 1 + (p.derivedAttachments?.length ?? 0);
          totalBytes += p.file.sizeBytes + (p.derivedAttachments?.reduce((s, d) => s + d.file.sizeBytes, 0) ?? 0);
          const isNativeScannedPdf =
            p.file.mimeType === 'application/pdf' && (p.file.extractedText ?? '').startsWith('[Scanned / image-only PDF');
          atts.push({ meta: p.meta, file: p.file, hasScannedPages: Boolean(p.derivedAttachments?.length) || isNativeScannedPdf });
        } catch { return { status: 422, body: { error: 'attachment_processing_failed' } }; }
      }
    }

    const targets = [
      { field: 'Subject', text: rawSubject }, { field: 'Body', text: plainBody }, ...atts.map((a) => ({ field: 'Attachment Filename', text: a.file.filename })),
      ...atts.flatMap((a, i) => { const t = a.file.mimeType !== 'application/pdf' ? a.file.dataBytes.toString('utf8').replace(/\u0000/g, '') : a.file.extractedText; return t ? [{ field: `Attachment #${i + 1}`, text: t }] : []; }),
    ];
    const sensitive = this.deps.scanFields ? this.deps.scanFields(targets) : targets.flatMap(({ field, text }) => (text ? scanSensitiveData(text).map((m) => ({ field, kind: m.kind, label: m.label, preview: m.preview })) : []));
    atts.forEach((a, i) => {
      if (a.file.mimeType === 'application/pdf' && /\[truncated at \d+ chars\]$/.test(a.file.extractedText ?? '')) sensitive.push({ field: `Attachment #${i + 1}`, kind: 'unscanned_truncated_pdf', label: 'Truncated PDF (Unscanned Tail)', preview: '' });
      if (a.hasScannedPages) sensitive.push({ field: `Attachment #${i + 1}`, kind: 'unscanned_image', label: 'Scanned PDF Page Image (Unscanned Visual Content)', preview: '' });
    });
    unscannedImages.forEach((_, i) => { sensitive.push({ field: `Image Attachment #${i + 1}`, kind: 'unscanned_image_attachment', label: 'Unscanned Image Attachment (upload in War Room)', preview: '' }); });
    const nowIso = new Date(this.nowMs()).toISOString();
    if (sensitive.length > 0) {
      const blockedJob: EmailIntakeJobRecord = { id: `emj_${randomUUID().slice(0, 10)}`, providerMessageId, councilId: null, workspaceId, senderEmail: routed.senderEmail, recipientAlias: routed.alias, replySubject: '[redacted]', inReplyTo: messageId, status: 'blocked_pii', error: `Blocked ${sensitive.length} sensitive item(s)`, createdAt: nowIso, sentAt: null };
      if (!(await this.deps.store.createEmailIntakeJobIfAbsent(blockedJob))) return { status: 200, body: { ok: true, ignored: true, reason: 'duplicate_message' } };
      if (this.apiKey) {
        const labels = [...new Set(sensitive.map((m) => `${m.label} (${m.field})`))].slice(0, 8).join(', ');
        await this.sendResend({ from: this.fromAddr, to: [blockedJob.senderEmail], subject: 'Council It · Request Blocked for Privacy', ...replyHdrs(blockedJob.inReplyTo), text: `Council It blocked your email before sending to external AI models because sensitive data was detected (${labels}).\n\nPlease review and redact in the War Room: ${this.baseUrl}`, html: `<p>Council It blocked your email before convening external AI models because sensitive data was detected (<strong>${escHtml(labels)}</strong>).</p><p>Review and redact in the <a href="${escHtml(this.baseUrl)}">War Room</a>.</p>` }).catch(() => undefined);
      }
      return { status: 202, body: { ok: true, blocked: 'sensitive_data_detected' } };
    }

    const [models, cfg] = [await this.deps.cloudSeats.getEffectiveModels(workspaceId), this.deps.cloudSeats.getConfiguredProviders()];
    const hosted: SeatConfig[] = ([
      cfg.anthropic && ['cloud-claude', 'Claude', 'anthropic', models.anthropic],
      cfg.openai && ['cloud-openai', 'OpenAI', 'openai', models.openai],
      cfg.google && ['cloud-gemini', 'Gemini', 'google', models.google],
      this.deps.cloudSeats.hasDirectXaiKey() && ['cloud-grok', 'Grok (xAI)', 'xai', this.deps.cloudSeats.getXaiModel()],
    ].filter(Boolean) as Array<[string, string, string, string]>).map(([seatId, displayName, vendor, modelId]) => ({ seatId, displayName, vendor, vendorVerified: true, modelId, wakeMode: 'byok_api', role: 'proposer', leaseSeconds: 300 }));
    const usePaidCloud = this.allowPaid && this.budgetCap > 0 && hosted.length > 0;
    const senderQuota = !access.isAdmin ? await this.deps.store.getUserQuota(routed.senderEmail) : null;
    if (usePaidCloud && (await this.deps.store.getGlobalHostedSpendLast24h()) >= this.deps.cloudSeats.getDailySpendCapUsd()) {
      return { status: 503, body: { error: 'hub_daily_spend_cap_reached' } };
    }
    let effectiveEmailCap = this.budgetCap;
    if (senderQuota && usePaidCloud) {
      const remaining = Math.max(0, senderQuota.creditCapUsd - senderQuota.spendUsd);
      if (remaining <= 0) return { status: 402, body: { error: 'quota_exhausted' } };
      effectiveEmailCap = Math.min(this.budgetCap, senderQuota.perCouncilCapUsd, remaining);
    }
    const seats: SeatConfig[] = usePaidCloud
      ? [{ seatId: 'hub-chair', displayName: 'Hub Chair', vendor: hosted[0].vendor, vendorVerified: true, modelId: hosted[0].modelId, wakeMode: 'byok_api', role: 'chair', leaseSeconds: 300 }, ...hosted]
      : [{ seatId: 'hub-chair', displayName: 'Hub Chair', vendor: 'anthropic', vendorVerified: false, modelId: 'vendor-managed', wakeMode: 'manual', role: 'chair', leaseSeconds: 900 }, ...([['claude-code', 'Claude Code', 'anthropic'], ['codex', 'Codex', 'openai'], ['antigravity', 'Antigravity', 'google']] as const).map(([seatId, displayName, vendor]) => ({ seatId, displayName, vendor, vendorVerified: true, modelId: 'vendor-managed', wakeMode: 'push_runner' as const, role: 'proposer' as const, leaseSeconds: 900 }))];
    const council = createCouncil({ id: councilId, workspaceId, title, problem, dataClass, deliberationDepth, enableWebGrounding, allowPaidCloudSeats: usePaidCloud, budgetCapUsd: effectiveEmailCap, chairSeatId: 'hub-chair', seats });
    council.attachments = atts.map((a) => a.meta);
    const job: EmailIntakeJobRecord = { id: `emj_${randomUUID().slice(0, 10)}`, providerMessageId, councilId: null, workspaceId, senderEmail: routed.senderEmail, recipientAlias: routed.alias, replySubject: stripRe(rawSubject), inReplyTo: messageId, status: 'queued', error: null, createdAt: nowIso, sentAt: null };
    if (!(await this.deps.store.createEmailIntakeJobIfAbsent(job))) return { status: 200, body: { ok: true, ignored: true, reason: 'duplicate_message' } };

    let quotaReserved = false;
    let councilCreated = false;
    try {
      if (senderQuota) {
        const reserved = await this.deps.store.reserveUserCouncilQuota({ email: routed.senderEmail, workspaceId, isPaidCloud: usePaidCloud, maxActiveCouncils: 2, maxPerHour: 5 });
        if (!reserved.ok) {
          await this.deps.store.deleteUnattachedEmailIntakeJob(job.id).catch(() => undefined);
          return { status: reserved.code.startsWith('rate_limited') ? 429 : 402, body: { error: reserved.code.startsWith('rate_limited') ? 'rate_limited' : 'quota_exhausted' } };
        }
        quotaReserved = reserved.reserved;
      }
      if (!(await this.deps.store.createCouncilIfAbsent(council, 'council.created', `email:${routed.senderEmail}`, atts.map((a) => a.file)))) throw new Error('council_id_collision');
      councilCreated = true;
      await this.deps.store.attachCouncilToEmailIntakeJob(job.id, council.id);
      await this.deps.onCouncilCreated(council);
      return { status: 202, body: { ok: true, councilId: council.id, workspaceId, status: council.status } };
    } catch (err) {
      if (!councilCreated) {
        if (quotaReserved) await this.deps.store.refundUserCouncilQuota(routed.senderEmail).catch(() => undefined);
        await this.deps.store.deleteUnattachedEmailIntakeJob(job.id).catch(() => undefined);
      } else await this.deps.store.markEmailIntakeJobStatus(job.id, 'failed', err instanceof Error ? err.message.slice(0, 200) : 'intake_failed');
      return { status: 500, body: { error: 'email_intake_failed' } };
    }
  }

  async onCouncilUpdated(council: Council): Promise<void> {
    if (!council.drafts.length || !DONE_STATUSES.has(council.status)) return;
    const job = await this.deps.store.claimEmailIntakeJobForCouncil(council.id);
    if (!job) return;
    try {
      const liveAccess = await this.deps.auth.resolveUserAccess(job.senderEmail);
      if (job.workspaceId !== council.workspaceId || !liveAccess?.allowedWorkspaces.includes(council.workspaceId)) { await this.deps.store.markEmailIntakeJobStatus(job.id, 'failed', 'sender_access_revoked'); return; }
      const projectName = council.projectId ? (await this.deps.store.getProject(council.projectId))?.name ?? null : null;
      const readout = buildCouncilReadout(council, { mode: 'executive', projectName }), pdfBuffer = await renderReadoutPdf(council, readout);
      const url = `${this.baseUrl}/?council=${encodeURIComponent(council.id)}`, draft = council.drafts[council.drafts.length - 1], excerpt = draft.markdown.trim().slice(0, 800);
      await this.sendResend({ from: this.fromAddr, to: [job.senderEmail], subject: `Re: ${job.replySubject} [Council It · ${council.id}]`, ...replyHdrs(job.inReplyTo), text: [`Council It Readout — ${council.title}`, `Status: ${council.status} (Draft v${draft.version})`, '', excerpt, '', `Open in War Room: ${url}`, 'Formatted PDF readout is attached.'].join('\n'), html: `<h2>${escHtml(council.title)}</h2><p><strong>Status:</strong> ${escHtml(council.status)} (Draft v${draft.version})</p><pre style="white-space:pre-wrap;font-family:inherit">${escHtml(excerpt)}</pre><p><a href="${escHtml(url)}">Open in War Room</a> — formatted PDF readout attached.</p>`, attachments: [{ filename: `${readout.filenameSlug}.pdf`, content: pdfBuffer.toString('base64') }] });
      await this.deps.store.markEmailIntakeJobStatus(job.id, 'sent');
    } catch (err) {
      await this.deps.store.markEmailIntakeJobStatus(job.id, 'failed', err instanceof Error ? err.message.slice(0, 200) : 'reply_failed');
    }
  }
}
