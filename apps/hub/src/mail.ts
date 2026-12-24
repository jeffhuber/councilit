export const DEFAULT_MAIL_FROM_ADDRESS = 'Council It <noreply@councilit.ai>';

/**
 * Returns the first non-empty trimmed sender address across candidates,
 * falling back to DEFAULT_MAIL_FROM_ADDRESS so empty env strings never break delivery.
 */
export function resolveMailFromAddress(...candidates: Array<string | undefined>): string {
  for (const candidate of candidates) {
    const trimmed = candidate?.trim();
    if (trimmed) return trimmed;
  }
  return DEFAULT_MAIL_FROM_ADDRESS;
}
