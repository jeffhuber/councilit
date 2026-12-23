import type { PrecheckResult } from './types.js';

const URL_REGEX = /https?:\/\/[^\s)>"']+/g;
const PRICE_REGEX = /\$\s?\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?/g;

export function extractUrls(text: string): string[] {
  const matches = text.match(URL_REGEX) ?? [];
  return Array.from(new Set(matches.map((u) => u.replace(/[.,;:]+$/, ''))));
}

export function extractPrices(text: string): number[] {
  const matches = text.match(PRICE_REGEX) ?? [];
  return matches
    .map((m) => Number(m.replace(/[$,\s]/g, '')))
    .filter((n) => Number.isFinite(n));
}

export type UrlVerifier = (url: string) => Promise<boolean>;

export async function runDeterministicPrecheck(
  text: string,
  citedUrls: string[],
  verifier?: UrlVerifier,
): Promise<PrecheckResult> {
  const urls = Array.from(new Set([...citedUrls, ...extractUrls(text)]));
  const prices = extractPrices(text);
  const warnings: string[] = [];
  let urlsPassed = 0;

  for (const url of urls) {
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        warnings.push(`Unsupported URL protocol: ${url}`);
        continue;
      }
      if (verifier) {
        const ok = await verifier(url);
        if (ok) {
          urlsPassed += 1;
        } else {
          warnings.push(`Cited URL failed verification: ${url}`);
        }
      } else {
        urlsPassed += 1;
      }
    } catch {
      warnings.push(`Malformed URL: ${url}`);
    }
  }

  return {
    urlsChecked: urls.length,
    urlsPassed,
    pricesParsed: prices.length,
    warnings,
  };
}

export function runSyncPrecheck(text: string, citedUrls: string[]): PrecheckResult {
  const urls = Array.from(new Set([...citedUrls, ...extractUrls(text)]));
  const prices = extractPrices(text);
  const warnings: string[] = [];
  let urlsPassed = 0;
  for (const url of urls) {
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        urlsPassed += 1;
      } else {
        warnings.push(`Unsupported URL protocol: ${url}`);
      }
    } catch {
      warnings.push(`Malformed URL: ${url}`);
    }
  }
  return {
    urlsChecked: urls.length,
    urlsPassed,
    pricesParsed: prices.length,
    warnings,
  };
}
