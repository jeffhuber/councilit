import { accessSync, constants as fsConstants, statSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { connect as netConnect } from 'node:net';
import { delimiter, join } from 'node:path';
import { connect as tlsConnect } from 'node:tls';

const OLLAMA_HOST = process.env.COUNCIL_OLLAMA_HOST ?? 'http://127.0.0.1:11434';
const MAX_OLLAMA_RESPONSE_BYTES = 10 * 1024 * 1024;
export const SAFE_MODEL_SLUG_RE = /^[a-zA-Z0-9._:-]{1,120}$/;

export interface OllamaImageInput {
  bytes: Buffer;
}

export type OllamaPostImpl = (
  origin: string,
  path: string,
  payload: Record<string, unknown>,
  timeoutMs: number,
) => Promise<{ status: number; body: string }>;

export function isExecutableInPath(binName: string, pathEnv: string = process.env.PATH ?? ''): boolean {
  if (!binName || binName.includes('/') || binName.includes('\\')) return false;
  for (const dir of pathEnv.split(delimiter)) {
    const cleanDir = dir.trim();
    if (!cleanDir) continue;
    try {
      const candidate = join(cleanDir, binName);
      if (statSync(candidate).isFile()) { accessSync(candidate, fsConstants.X_OK); return true; }
    } catch { /* not present or not executable */ }
  }
  return false;
}

// Fail closed to numeric loopback IPs only (never hostname lookup) so /etc/hosts or DNS cannot route Ollama off-host.
export function validateLoopbackOllamaHost(rawHost: string): string {
  let url: URL;
  try {
    url = new URL(rawHost.trim());
  } catch {
    throw new Error(`Invalid COUNCIL_OLLAMA_HOST '${rawHost}'.`);
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) {
    throw new Error('COUNCIL_OLLAMA_HOST must be a plain loopback http/https URL without credentials.');
  }
  const host = url.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== '::1' && host !== '[::1]') {
    throw new Error(`Refusing non-loopback Ollama host '${url.hostname}' (use 127.0.0.1 or [::1]).`);
  }
  return url.origin;
}

// Reject remote-routed Ollama cloud model tags (e.g. `:cloud`, `-cloud`) so Ollama seats stay strictly local.
export function validateLocalOllamaModel(modelId: string): string {
  const trimmed = modelId.trim();
  if (!SAFE_MODEL_SLUG_RE.test(trimmed)) {
    throw new Error(`Invalid Ollama model slug '${trimmed}'.`);
  }
  if (/(?:^|[:/._-])cloud(?:$|[:/._-])/i.test(trimmed)) {
    throw new Error(`Refusing cloud-routed Ollama model tag '${trimmed}'.`);
  }
  return trimmed;
}

// Direct raw-socket loopback HTTP(S): bypasses HTTP_PROXY/HTTPS_PROXY/NODE_USE_ENV_PROXY and enforces a total wall-clock deadline + bounded body size.
function requestLoopback(
  origin: string,
  method: 'GET' | 'POST',
  path: string,
  bodyBuf: Buffer | null,
  timeoutMs: number,
  maxBytes = MAX_OLLAMA_RESPONSE_BYTES,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const url = new URL(path, origin);
    const ip = url.hostname.replace(/^\[|\]$/g, '');
    const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
    const reqFn = url.protocol === 'https:' ? httpsRequest : httpRequest;
    let settled = false;
    const finish = (err: Error | null, value?: { status: number; body: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer);
      if (err) reject(err);
      else resolve(value!);
    };
    const req = reqFn(
      {
        agent: false,
        protocol: url.protocol,
        hostname: ip,
        port,
        path: url.pathname,
        method,
        headers: bodyBuf ? { 'Content-Type': 'application/json', 'Content-Length': String(bodyBuf.length) } : {},
        createConnection: () => (url.protocol === 'https:' ? tlsConnect({ host: ip, port }) : netConnect({ host: ip, port })),
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > maxBytes) {
            req.destroy(new Error(`Local Ollama response exceeded ${maxBytes} bytes.`));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => finish(null, { status: res.statusCode ?? 0, body: Buffer.concat(chunks, total).toString('utf8') }));
        res.on('error', (err) => finish(err));
      },
    );
    const deadlineTimer = setTimeout(() => {
      req.destroy(new Error(`Local Ollama request timed out after ${timeoutMs}ms.`));
    }, Math.max(1, timeoutMs));
    req.on('error', (err) => finish(err));
    if (bodyBuf) req.end(bodyBuf);
    else req.end();
  });
}

function postLoopbackJson(
  origin: string,
  path: string,
  payload: Record<string, unknown>,
  timeoutMs: number,
  maxBytes = MAX_OLLAMA_RESPONSE_BYTES,
): Promise<{ status: number; body: string }> {
  return requestLoopback(origin, 'POST', path, Buffer.from(JSON.stringify(payload), 'utf8'), timeoutMs, maxBytes);
}

export async function probeLocalCapabilities(options?: {
  pathEnv?: string;
  ollamaHost?: string;
  fetchTagsImpl?: (origin: string, timeoutMs: number) => Promise<{ status: number; body: string }>;
}): Promise<{ claude: boolean; agy: boolean; codex: boolean; ollama: boolean; ollamaModels: string[] }> {
  const claude = isExecutableInPath('claude', options?.pathEnv);
  const agy = isExecutableInPath('agy', options?.pathEnv);
  const codex = isExecutableInPath('codex', options?.pathEnv);
  let ollama = false;
  const ollamaModels: string[] = [];
  try {
    const origin = validateLoopbackOllamaHost(options?.ollamaHost ?? OLLAMA_HOST);
    const fetchTags = options?.fetchTagsImpl ?? ((o, ms) => requestLoopback(o, 'GET', '/api/tags', null, ms, 256 * 1024));
    const res = await fetchTags(origin, 1_500);
    if (res.status >= 200 && res.status < 300) {
      const parsed = JSON.parse(res.body) as { models?: unknown };
      if (parsed && typeof parsed === 'object' && Array.isArray(parsed.models)) {
        ollama = true;
        const seen = new Set<string>();
        for (const entry of parsed.models) {
          if (ollamaModels.length >= 30) break;
          const rec = entry && typeof entry === 'object' ? (entry as { name?: unknown; model?: unknown }) : null;
          const rawName = typeof rec?.name === 'string' ? rec.name : typeof rec?.model === 'string' ? rec.model : '';
          if (!rawName.trim()) continue;
          try {
            const localModel = validateLocalOllamaModel(rawName);
            if (!seen.has(localModel)) { seen.add(localModel); ollamaModels.push(localModel); }
          } catch { /* filter remote/cloud or invalid tags */ }
        }
      }
    }
  } catch { ollama = false; }
  return { claude, agy, codex, ollama, ollamaModels };
}

export async function runOllamaTurn(
  modelId: string,
  prompt: string,
  timeoutMs: number,
  images: ReadonlyArray<OllamaImageInput> = [],
  options?: { host?: string; postImpl?: OllamaPostImpl },
): Promise<string> {
  const origin = validateLoopbackOllamaHost(options?.host ?? OLLAMA_HOST);
  const localModel = validateLocalOllamaModel(modelId);
  const postFn = options?.postImpl ?? postLoopbackJson;
  const deadlineMs = Date.now() + timeoutMs;

  // Verify resolved model manifest via /api/show so local aliases pointing to remote/cloud models fail closed.
  const showRes = await postFn(origin, '/api/show', { name: localModel }, Math.min(timeoutMs, 10_000));
  if (showRes.status < 200 || showRes.status >= 300) {
    throw new Error(`Local Ollama /api/show failed (HTTP ${showRes.status}) for model '${localModel}'.`);
  }
  let showJson: unknown;
  try {
    showJson = JSON.parse(showRes.body);
  } catch {
    throw new Error(`Local Ollama /api/show returned malformed JSON for model '${localModel}'.`);
  }
  if (!showJson || typeof showJson !== 'object' || Array.isArray(showJson)) {
    throw new Error(`Local Ollama /api/show returned non-object manifest for model '${localModel}'.`);
  }
  const manifest = showJson as { remote_host?: unknown; remote_model?: unknown; modelfile?: unknown };
  if (
    manifest.remote_host != null &&
    String(manifest.remote_host).trim().length > 0
  ) {
    throw new Error(`Refusing Ollama model '${localModel}' backed by a remote/cloud endpoint.`);
  }
  if (
    manifest.remote_model != null &&
    String(manifest.remote_model).trim().length > 0
  ) {
    throw new Error(`Refusing Ollama model '${localModel}' backed by a remote/cloud endpoint.`);
  }
  if (typeof manifest.modelfile !== 'string' || !manifest.modelfile.trim()) {
    throw new Error(`Local Ollama /api/show missing modelfile for model '${localModel}'; failing closed.`);
  }
  if (/^FROM\s+\S*(?:[:/._-])cloud(?:$|[:/._-\s])/im.test(manifest.modelfile)) {
    throw new Error(`Refusing Ollama model '${localModel}' backed by a remote/cloud endpoint.`);
  }

  const remainingMs = deadlineMs - Date.now();
  if (remainingMs <= 0) {
    throw new Error(`Local Ollama turn lease expired before /api/chat for model '${localModel}'.`);
  }
  const res = await postFn(
    origin,
    '/api/chat',
    {
      model: localModel,
      stream: false,
      format: 'json',
      messages: [
        {
          role: 'user',
          content: prompt,
          ...(images.length > 0 ? { images: images.map((img) => img.bytes.toString('base64')) } : {}),
        },
      ],
    },
    remainingMs,
  );
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`Local Ollama HTTP ${res.status} for model '${localModel}'.`);
  }
  const json = JSON.parse(res.body) as { message?: { content?: unknown }; response?: unknown };
  const content =
    typeof json.message?.content === 'string'
      ? json.message.content
      : typeof json.response === 'string'
        ? json.response
        : '';
  return content.trim();
}
