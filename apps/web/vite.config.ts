import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const REACT_PACKAGES = new Set(['react', 'react-dom', 'scheduler']);

const MARKDOWN_PACKAGES = new Set([
  'react-markdown', 'unified', 'micromark', 'vfile', 'property-information',
  'devlop', 'bail', 'trough', 'is-plain-obj', 'comma-separated-tokens',
  'space-separated-tokens', 'decode-named-character-reference', 'character-entities',
]);

const MARKDOWN_PREFIXES = [
  'remark-', 'rehype-', 'mdast-', 'hast-',
  'micromark-', 'unist-', 'vfile-', 'character-entities-',
];

function extractNodeModulePackage(id: string): string | undefined {
  const normalized = id.replace(/\\/g, '/');
  const marker = '/node_modules/';
  const markerIndex = normalized.lastIndexOf(marker);
  const packagePath =
    markerIndex !== -1
      ? normalized.slice(markerIndex + marker.length)
      : normalized.startsWith('node_modules/')
        ? normalized.slice('node_modules/'.length)
        : undefined;
  if (!packagePath) return undefined;

  const cleanPath = packagePath.split(/[?#]/, 1)[0] ?? '';
  const [first, second] = cleanPath.split('/');
  if (!first) return undefined;
  if (first.startsWith('@')) return second ? `${first}/${second}` : undefined;
  return first;
}

export function resolveManualChunk(id: string): string | undefined {
  const pkg = extractNodeModulePackage(id);
  if (!pkg) return undefined;
  if (REACT_PACKAGES.has(pkg)) return 'vendor-react';
  if (pkg === 'lucide-react') return 'vendor-icons';
  if (
    MARKDOWN_PACKAGES.has(pkg) ||
    MARKDOWN_PREFIXES.some((prefix) => pkg.startsWith(prefix))
  ) {
    return 'vendor-markdown';
  }
  return undefined;
}

export default defineConfig({
  plugins: [react()],
  build: {
    rollupOptions: {
      output: {
        manualChunks: resolveManualChunk,
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://localhost:8787',
      '/auth': 'http://localhost:8787',
      '/health': 'http://localhost:8787',
    },
  },
});
