import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { isPrivateOrReservedIp } from './attachments.js';

export type HostLookup = (host: string) => Promise<string[]>;
export interface SafeWebhookTarget { url: URL; resolvedIp: string | null }

const defaultLookup: HostLookup = async (host) => (await dnsLookup(host, { all: true })).map((r) => r.address);

export async function resolveSafeWebhookTarget(
  raw: string,
  opts: { allowLocal?: boolean; lookupImpl?: HostLookup } = {},
): Promise<SafeWebhookTarget> {
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error('webhook_url is not a valid URL.'); }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (url.username || url.password) throw new Error('webhook_url must not embed credentials.');
  if (opts.allowLocal && (host === 'localhost' || host === '127.0.0.1') && (url.protocol === 'http:' || url.protocol === 'https:')) {
    return { url, resolvedIp: null };
  }
  if (url.protocol !== 'https:') throw new Error('webhook_url must use https://.');
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error('webhook_url must not target a private or local host.');
  }
  if (isIP(host)) {
    if (isPrivateOrReservedIp(host)) throw new Error('webhook_url must not target a private or reserved IP.');
    return { url, resolvedIp: host };
  }
  const ips = await (opts.lookupImpl ?? defaultLookup)(host).catch(() => [] as string[]);
  if (ips.length === 0 || ips.some((ip) => isPrivateOrReservedIp(ip))) {
    throw new Error('webhook_url host could not be safely resolved to a public IP.');
  }
  return { url, resolvedIp: ips[0] };
}

// Never follows redirects; public targets are pinned to the validated IP so DNS rebinding cannot redirect the POST.
export async function postWebhookNoRedirect(
  target: SafeWebhookTarget,
  headers: Record<string, string>,
  body: string,
  timeoutMs: number,
): Promise<number> {
  if (target.resolvedIp === null) {
    const res = await fetch(target.url, { method: 'POST', redirect: 'manual', headers, body, signal: AbortSignal.timeout(timeoutMs) });
    await res.body?.cancel().catch(() => undefined);
    return res.status;
  }
  const { url, resolvedIp } = target;
  return new Promise<number>((resolve, reject) => {
    const deadline = setTimeout(() => req.destroy(new Error(`webhook timed out after ${timeoutMs}ms`)), timeoutMs);
    const req = httpsRequest(
      {
        host: resolvedIp,
        port: url.port ? Number(url.port) : 443,
        path: `${url.pathname}${url.search}`,
        method: 'POST',
        servername: isIP(url.hostname.replace(/^\[|\]$/g, '')) ? undefined : url.hostname,
        headers: { ...headers, Host: url.host, 'Content-Length': String(Buffer.byteLength(body)) },
      },
      (res) => {
        clearTimeout(deadline);
        res.destroy();
        resolve(res.statusCode ?? 0);
      },
    );
    req.on('error', (err) => {
      clearTimeout(deadline);
      reject(err);
    });
    req.end(body);
  });
}
