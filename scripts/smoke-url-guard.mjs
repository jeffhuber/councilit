export const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

export function redactUrlForLog(rawUrl) {
  try { const u = new URL(rawUrl); return `${u.protocol}//${u.host}`; } catch { return '[invalid-url]'; }
}

export function isAllowedSmokeRequestUrl(rawUrl, allowRemote, isNavigation, expectedOrigin) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      if (parsed.username || parsed.password) return false;
      if (isNavigation && expectedOrigin && parsed.origin !== expectedOrigin) return false;
      return allowRemote || LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
    }
    return !isNavigation && (parsed.protocol === 'data:' || parsed.protocol === 'blob:');
  } catch { return false; }
}
