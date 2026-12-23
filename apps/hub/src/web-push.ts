import { createCipheriv, createECDH, createPrivateKey, hkdfSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import type { WorkspaceId } from '@councilit/shared';
import { isPrivateOrReservedIp } from './attachments.js';
import type { CouncilStore, PushSubscriptionRecord } from './store.js';

export interface WebPushOptions {
  vapidPublicKey?: string; vapidPrivateKey?: string; vapidSubject?: string;
  fetchImpl?: typeof fetch; lookupImpl?: (host: string) => Promise<string[]>;
  canUserAccessWorkspace?: (email: string, workspaceId: WorkspaceId) => Promise<boolean>;
}
export interface PushNotificationPayload { title: string; body: string; url: string; }

const PUSH_TIMEOUT_MS = 8_000;
const defaultLookup = (host: string): Promise<string[]> => dnsLookup(host, { all: true }).then((rows) => rows.map((r) => r.address)).catch(() => []);

export async function validatePushEndpoint(endpoint: string, lookupImpl = defaultLookup): Promise<{ url: URL; resolvedIp: string } | null> {
  if (typeof endpoint !== 'string' || !endpoint || endpoint.length > 2048) return null;
  let u: URL; try { u = new URL(endpoint); } catch { return null; }
  if (u.protocol !== 'https:' || u.username || u.password) return null;
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || host === 'localhost' || /\.(?:localhost|local|internal)$/.test(host)) return null;
  if (isIP(host)) return isPrivateOrReservedIp(host) ? null : { url: u, resolvedIp: host };
  const ips = await lookupImpl(host).catch(() => []);
  return ips.length > 0 && !ips.some((ip) => isPrivateOrReservedIp(ip)) ? { url: u, resolvedIp: ips[0] } : null;
}

export function parseVapidPrivateKey(privateKeyRaw: string, publicKeyRaw: string): KeyObject | null {
  const priv = privateKeyRaw.trim(), pub = publicKeyRaw.trim();
  if (!priv || !pub) return null;
  try {
    let key: KeyObject;
    if (priv.includes('-----BEGIN')) key = createPrivateKey(priv);
    else {
      const privBuf = Buffer.from(priv, 'base64url');
      if (privBuf.length === 32) {
        const pubBuf = Buffer.from(pub, 'base64url');
        if (pubBuf.length !== 65 || pubBuf[0] !== 0x04) return null;
        key = createPrivateKey({ key: { kty: 'EC', crv: 'P-256', x: pubBuf.subarray(1, 33).toString('base64url'), y: pubBuf.subarray(33, 65).toString('base64url'), d: privBuf.toString('base64url') }, format: 'jwk' });
      } else key = createPrivateKey({ key: privBuf, format: 'der', type: 'pkcs8' });
    }
    return key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1' ? key : null;
  } catch { return null; }
}

export function buildVapidJwt(audience: string, subject: string, privateKey: KeyObject, nowSec = Math.floor(Date.now() / 1000)): string {
  const h = Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })).toString('base64url');
  const p = Buffer.from(JSON.stringify({ aud: audience, exp: nowSec + 12 * 3600, sub: subject })).toString('base64url');
  return `${h}.${p}.${sign('sha256', Buffer.from(`${h}.${p}`), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
}

export function encryptWebPushPayload(plaintext: Buffer, p256dhB64Url: string, authB64Url: string): Uint8Array<ArrayBuffer> | null {
  try {
    const uaPublic = Buffer.from(p256dhB64Url, 'base64url'), authSecret = Buffer.from(authB64Url, 'base64url');
    if (uaPublic.length !== 65 || uaPublic[0] !== 0x04 || authSecret.length !== 16) return null;
    const salt = randomBytes(16), local = createECDH('prime256v1'); local.generateKeys();
    const asPublic = local.getPublicKey();
    const ikm = Buffer.from(hkdfSync('sha256', local.computeSecret(uaPublic), authSecret, Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]), 32));
    const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
    const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
    const cipher = createCipheriv('aes-128-gcm', cek, nonce), rs = Buffer.alloc(4); rs.writeUInt32BE(4096, 0);
    const ct = Buffer.concat([cipher.update(Buffer.concat([plaintext, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
    return new Uint8Array(Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, ct]));
  } catch { return null; }
}

function postPinnedHttps(url: URL, resolvedIp: string, headers: Record<string, string>, body?: Uint8Array): Promise<number> {
  return new Promise((resolve, reject) => {
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const req = httpsRequest({ host: resolvedIp, port: url.port ? Number(url.port) : 443, path: `${url.pathname}${url.search}`, method: 'POST', ...(isIP(host) ? {} : { servername: host }), headers: { Host: url.host, ...headers, ...(body ? { 'Content-Length': String(body.byteLength) } : {}) }, timeout: PUSH_TIMEOUT_MS }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
    req.on('timeout', () => req.destroy(new Error('Web Push request timed out'))).on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

export class WebPushService {
  private readonly publicKey: string | null; private readonly privateKey: KeyObject | null; private readonly subject: string;
  private readonly fetchImpl?: typeof fetch; private readonly lookupImpl: (host: string) => Promise<string[]>;
  private readonly canUserAccessWorkspace?: (email: string, workspaceId: WorkspaceId) => Promise<boolean>;

  constructor(private readonly store: CouncilStore, options: WebPushOptions = {}) {
    const rawPub = (options.vapidPublicKey ?? process.env.VAPID_PUBLIC_KEY ?? '').trim(), rawPriv = (options.vapidPrivateKey ?? process.env.VAPID_PRIVATE_KEY ?? '').trim(), rawSub = (options.vapidSubject ?? process.env.VAPID_SUBJECT ?? 'mailto:noreply@councilit.ai').trim();
    const pubBuf = rawPub ? Buffer.from(rawPub, 'base64url') : Buffer.alloc(0);
    const parsedPriv = /^(mailto:|https:\/\/)/i.test(rawSub) && pubBuf.length === 65 && pubBuf[0] === 0x04 ? parseVapidPrivateKey(rawPriv, rawPub) : null;
    this.publicKey = parsedPriv ? rawPub : null; this.privateKey = parsedPriv; this.subject = rawSub;
    this.fetchImpl = options.fetchImpl; this.lookupImpl = options.lookupImpl ?? defaultLookup; this.canUserAccessWorkspace = options.canUserAccessWorkspace;
  }

  isConfigured(): boolean { return Boolean(this.publicKey && this.privateKey); }
  getPublicKey(): string | null { return this.publicKey; }
  validateEndpoint(endpoint: string): Promise<{ url: URL; resolvedIp: string } | null> { return validatePushEndpoint(endpoint, this.lookupImpl); }

  async sendToSubscription(sub: PushSubscriptionRecord, payload: PushNotificationPayload): Promise<{ ok: boolean; status: number; removed?: boolean }> {
    if (!this.publicKey || !this.privateKey) return { ok: false, status: 0 };
    const validated = await this.validateEndpoint(sub.endpoint);
    if (!validated) return { ok: false, status: 0 };
    const jwt = buildVapidJwt(validated.url.origin, this.subject, this.privateKey);
    const safePayload = { title: payload.title.slice(0, 80), body: payload.body.slice(0, 240), url: payload.url.slice(0, 512) };
    const encrypted = encryptWebPushPayload(Buffer.from(JSON.stringify(safePayload), 'utf8'), sub.p256dh, sub.authSecret);
    const headers: Record<string, string> = { TTL: '3600', Authorization: `vapid t=${jwt}, k=${this.publicKey}`, ...(encrypted ? { 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream' } : { 'Content-Length': '0' }) };
    const status = this.fetchImpl
      ? (await this.fetchImpl(validated.url.toString(), { method: 'POST', headers, body: encrypted ?? undefined, redirect: 'error', signal: AbortSignal.timeout(PUSH_TIMEOUT_MS) })).status
      : await postPinnedHttps(validated.url, validated.resolvedIp, headers, encrypted ?? undefined);
    if (status === 404 || status === 410) { await this.store.deletePushSubscription(sub.endpoint); return { ok: false, status, removed: true }; }
    return { ok: status >= 200 && status < 300, status };
  }

  async notifyWorkspace(workspaceId: WorkspaceId, payload: PushNotificationPayload): Promise<{ sent: number; failed: number; removed: number }> {
    if (!this.isConfigured()) return { sent: 0, failed: 0, removed: 0 };
    const subs = await this.store.listPushSubscriptionsForWorkspace(workspaceId), allowed: PushSubscriptionRecord[] = [];
    let sent = 0, failed = 0, removed = 0;
    for (const s of subs) {
      if (this.canUserAccessWorkspace && !(await this.canUserAccessWorkspace(s.userEmail, workspaceId))) { await this.store.deletePushSubscription(s.endpoint); removed += 1; continue; }
      allowed.push(s);
    }
    for (const r of await Promise.allSettled(allowed.map((s) => this.sendToSubscription(s, payload)))) {
      if (r.status === 'fulfilled' && r.value.ok) sent += 1; else { failed += 1; if (r.status === 'fulfilled' && r.value.removed) removed += 1; }
    }
    return { sent, failed, removed };
  }
}
