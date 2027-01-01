import { describe, expect, it } from 'vitest';
import { resolveManualChunk } from '../vite.config';

const REACT_FIXTURES = [
  '/repo/node_modules/react/index.js',
  '/repo/node_modules/react-dom/client.js',
  '/repo/node_modules/scheduler/cjs/scheduler.production.js',
  'C:\\repo\\node_modules\\react\\jsx-runtime.js',
  'C:\\repo\\node_modules\\react-dom\\cjs\\react-dom-client.production.js',
  '/repo/node_modules/.pnpm/react@19.0.0/node_modules/react/index.js?commonjs-es-import',
];

const ICON_FIXTURES = [
  '/repo/node_modules/lucide-react/dist/esm/icons/check.js',
  'C:\\repo\\node_modules\\lucide-react\\dist\\esm\\createLucideIcon.js',
  'node_modules/lucide-react/dist/esm/lucide-react.js',
];

const MARKDOWN_PACKAGES = [
  'react-markdown', 'remark-gfm', 'rehype-raw', 'unified', 'mdast-util-gfm',
  'hast-util-to-jsx-runtime', 'micromark', 'micromark-core-commonmark',
  'unist-util-visit', 'vfile', 'vfile-message', 'property-information',
  'devlop', 'bail', 'trough', 'is-plain-obj', 'comma-separated-tokens',
  'space-separated-tokens', 'decode-named-character-reference',
  'character-entities', 'character-entities-legacy',
];

const MARKDOWN_FIXTURES = [
  ...MARKDOWN_PACKAGES.map((pkg) => `/repo/node_modules/${pkg}/index.js`),
  'C:\\repo\\node_modules\\react-markdown\\lib\\index.js',
  'C:\\repo\\node_modules\\remark-gfm\\lib\\index.js',
  'C:\\repo\\node_modules\\micromark-util-character\\lib\\index.js',
];

const UNMATCHED_FIXTURES = [
  '/repo/apps/web/src/App.tsx',
  '/repo/apps/web/src/components/DecisionCanvas.tsx',
  'C:\\repo\\apps\\web\\src\\components\\react-markdown-view.tsx',
  '/repo/packages/shared/src/index.ts',
  '/repo/node_modules/react-is/index.js',
  '/repo/node_modules/micromarketing/index.js',
  '/repo/node_modules/@councilit/shared/dist/index.js',
  '\0commonjsHelpers.js',
];

describe('resolveManualChunk (M14.3l)', () => {
  it('assigns react, react-dom, and scheduler across POSIX, Windows, and pnpm paths', () => {
    for (const id of REACT_FIXTURES) {
      expect(resolveManualChunk(id)).toBe('vendor-react');
    }
  });

  it('assigns lucide-react across POSIX, Windows, and relative paths', () => {
    for (const id of ICON_FIXTURES) {
      expect(resolveManualChunk(id)).toBe('vendor-icons');
    }
  });

  it('assigns markdown and unified ecosystem packages to vendor-markdown', () => {
    for (const id of MARKDOWN_FIXTURES) {
      expect(resolveManualChunk(id)).toBe('vendor-markdown');
    }
  });

  it('returns undefined for app files, virtual helpers, and unrelated packages', () => {
    for (const id of UNMATCHED_FIXTURES) {
      expect(resolveManualChunk(id)).toBeUndefined();
    }
  });

  it('keeps chunk assignments mutually disjoint with no bucket overlap', () => {
    const reactChunks = new Set(REACT_FIXTURES.map(resolveManualChunk));
    const iconChunks = new Set(ICON_FIXTURES.map(resolveManualChunk));
    const markdownChunks = new Set(MARKDOWN_FIXTURES.map(resolveManualChunk));
    const allChunks = new Set([...reactChunks, ...iconChunks, ...markdownChunks]);

    expect([...reactChunks]).toEqual(['vendor-react']);
    expect([...iconChunks]).toEqual(['vendor-icons']);
    expect([...markdownChunks]).toEqual(['vendor-markdown']);
    expect(allChunks.size).toBe(3);
  });
});
