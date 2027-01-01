export interface VendorTheme {
  label: string;
  colorVar: string;
  softBg: string;
  dotColor: string;
}

const VENDOR_RULES: Array<[RegExp, string, string, string?]> = [
  [/anthropic|claude/, 'Anthropic', 'var(--vendor-anthropic)'],
  [/openai|gpt|codex/, 'OpenAI', 'var(--vendor-openai)'],
  [/google|gemini|antigravity/, 'Google', 'var(--vendor-google)'],
  [/xai|grok/, 'xAI', 'var(--vendor-xai)'],
  [/cognition|devin/, 'Cognition', 'var(--vendor-cognition)'],
  [/ollama/, 'Ollama', 'var(--warn)', 'var(--warn-bg)'],
];

export function getVendorTheme(vendor: string): VendorTheme {
  const v = (vendor || '').trim().toLowerCase();
  const hit = VENDOR_RULES.find(([re]) => re.test(v));
  const [, label, colorVar, softBg] = hit ?? [null, 'Custom', 'var(--muted)', 'var(--surface-subtle)'];
  return {
    label,
    colorVar,
    softBg: softBg ?? `color-mix(in srgb, ${colorVar} 12%, transparent)`,
    dotColor: colorVar,
  };
}
