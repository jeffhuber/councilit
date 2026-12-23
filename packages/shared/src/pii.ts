export type SensitiveKind = 'private_key' | 'aws_key' | 'api_token' | 'ssn' | 'credit_card';

export interface SensitiveMatch {
  kind: SensitiveKind;
  label: string;
  preview: string;
  start: number;
  end: number;
}

interface RawMatch { kind: SensitiveKind; raw: string; start: number; end: number; }

const LABELS: Record<SensitiveKind, string> = {
  private_key: 'Private Key',
  aws_key: 'AWS Access Key',
  api_token: 'API Token',
  ssn: 'US SSN',
  credit_card: 'Credit Card',
};

const PRIORITY: Record<SensitiveKind, number> = {
  private_key: 0, api_token: 1, aws_key: 2, ssn: 3, credit_card: 4,
};

function passesLuhn(digits: string): boolean {
  if (digits.length < 13 || digits.length > 19 || /^0+$/.test(digits)) return false;
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (d < 0 || d > 9) return false;
    if (dbl) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

function maskPreview(kind: SensitiveKind, raw: string): string {
  if (kind === 'private_key') return '-----BEGIN *** PRIVATE KEY-----';
  if (kind === 'aws_key') return `${raw.slice(0, 4)}***...`;
  if (kind === 'ssn') return `***-**-${raw.slice(-4)}`;
  if (kind === 'credit_card') return `****-****-****-${raw.replace(/[ -]/g, '').slice(-4)}`;
  if (raw.startsWith('sk-ant-')) return 'sk-ant-***...';
  if (raw.startsWith('sk-proj-')) return 'sk-proj-***...';
  if (raw.startsWith('sk-')) return 'sk-***...';
  if (raw.startsWith('xox')) return `${raw.slice(0, 5)}***...`;
  return `${raw.slice(0, 4)}***...`;
}

export function scanSensitiveData(text: string): SensitiveMatch[] {
  if (!text) return [];
  const rawMatches: RawMatch[] = [];

  // 1. PEM private keys (O(N) bounded scan: consumes full block or incomplete key body lines)
  const pemBeginRe = /-----BEGIN ([A-Z0-9 ]{0,24}PRIVATE KEY)-----/g;
  let noMoreDashes = false;
  for (let m = pemBeginRe.exec(text); m !== null; m = pemBeginRe.exec(text)) {
    const start = m.index;
    let end = start + m[0].length;
    let closed = false;
    if (!noMoreDashes) {
      const nextDash = text.indexOf('-----', end);
      if (nextDash === -1) {
        noMoreDashes = true;
      } else {
        const expectedEnd = `-----END ${m[1]}-----`;
        if (text.startsWith(expectedEnd, nextDash)) {
          end = nextDash + expectedEnd.length;
          closed = true;
        }
      }
    }
    if (!closed) {
      // Fail closed on truncated PEM blocks (including RFC 1421 encrypted PEM with blank line after DEK-Info): consume to next BEGIN or EOF.
      const nextBegin = text.indexOf('-----BEGIN ', end);
      end = nextBegin !== -1 ? nextBegin : text.length;
    }
    pemBeginRe.lastIndex = end;
    rawMatches.push({ kind: 'private_key', raw: text.slice(start, end), start, end });
  }

  // 2. AWS access key IDs
  const awsRe = /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g;
  for (let m = awsRe.exec(text); m !== null; m = awsRe.exec(text)) {
    rawMatches.push({ kind: 'aws_key', raw: m[0], start: m.index, end: m.index + m[0].length });
  }

  // 3. API tokens (Anthropic, OpenAI, GitHub classic + fine-grained, Slack)
  const tokenRe = /\b(?:sk-ant-[A-Za-z0-9_-]{20,}|sk-(?:proj-)?[A-Za-z0-9_-]{20,}|github_pat_[A-Za-z0-9_]{20,}|(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{12,})/g;
  for (let m = tokenRe.exec(text); m !== null; m = tokenRe.exec(text)) {
    rawMatches.push({ kind: 'api_token', raw: m[0], start: m.index, end: m.index + m[0].length });
  }

  // 4. US Social Security Numbers
  const ssnRe = /\b(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b/g;
  for (let m = ssnRe.exec(text); m !== null; m = ssnRe.exec(text)) {
    const start = m.index;
    const end = start + m[0].length;
    if ((start > 0 && /[A-Za-z0-9-]/.test(text[start - 1])) || (end < text.length && /[A-Za-z0-9-]/.test(text[end]))) continue;
    rawMatches.push({ kind: 'ssn', raw: m[0], start, end });
  }

  // 5. Credit card numbers (13–19 digits: contiguous, 4-4-4-4, or 4-6-5 Amex + strict Luhn)
  const cardRe = /\b(?:[2-6]\d{3}(?:[ -]\d{4}){3}|3[47]\d{2}[ -]\d{6}[ -]\d{5}|[2-6]\d{12,18})\b/g;
  for (let m = cardRe.exec(text); m !== null; m = cardRe.exec(text)) {
    const raw = m[0];
    const start = m.index;
    const end = start + raw.length;
    if ((start > 0 && /[A-Za-z0-9_-]/.test(text[start - 1])) || (end < text.length && /[A-Za-z0-9_-]/.test(text[end]))) continue;
    const hasSpace = raw.includes(' ');
    const hasDash = raw.includes('-');
    const digits = raw.replace(/[ -]/g, '');
    if (!(hasSpace && hasDash) && passesLuhn(digits)) {
      rawMatches.push({ kind: 'credit_card', raw, start, end });
    } else if (hasSpace || hasDash) {
      const nextSep = raw.search(/[ -]/);
      if (nextSep > 0) cardRe.lastIndex = start + nextSep + 1;
    }
  }

  rawMatches.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start) || PRIORITY[a.kind] - PRIORITY[b.kind]);
  const result: SensitiveMatch[] = [];
  let lastEnd = -1;
  for (const m of rawMatches) {
    if (m.start < lastEnd) continue;
    lastEnd = m.end;
    result.push({ kind: m.kind, label: LABELS[m.kind], preview: maskPreview(m.kind, m.raw), start: m.start, end: m.end });
  }
  return result;
}

export function redactSensitiveData(text: string): { redacted: string; count: number } {
  const matches = scanSensitiveData(text);
  if (matches.length === 0) return { redacted: text, count: 0 };
  const parts: string[] = [];
  let cursor = 0;
  for (const m of matches) {
    if (m.start > cursor) parts.push(text.slice(cursor, m.start));
    parts.push(`[REDACTED:${m.kind.toUpperCase()}]`);
    cursor = m.end;
  }
  if (cursor < text.length) parts.push(text.slice(cursor));
  return { redacted: parts.join(''), count: matches.length };
}
