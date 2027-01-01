import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BottomSheet } from '../src/components/BottomSheet';
import { MobileBottomBar } from '../src/components/MobileBottomBar';

const STYLES_CSS_PATH = resolve(import.meta.dirname, '../src/styles.css');

describe('MobileBottomBar, BottomSheet & Editorial CSS Tokens (M14.2b-2)', () => {
  it('renders MobileBottomBar for composer view with Threads and active New button only', () => {
    const html = renderToStaticMarkup(
      React.createElement(MobileBottomBar, {
        activeView: 'composer',
        hasActiveCouncil: false,
        onOpenThreads: () => {},
        onNewCouncil: () => {},
      }),
    );

    expect(html).toContain('<nav class="mobile-bottom-bar no-print" aria-label="Mobile actions">');
    expect(html).toContain('Threads');
    expect(html).toContain('New');
    expect(html).toContain('aria-current="page"');
    expect(html).not.toContain('Details');
    expect(html).not.toContain('Export');
    expect(html).not.toContain('Accept');
  });

  it('renders MobileBottomBar for active council view with Details and Export actions', () => {
    const html = renderToStaticMarkup(
      React.createElement(MobileBottomBar, {
        activeView: 'council',
        hasActiveCouncil: true,
        hasInspector: true,
        onOpenThreads: () => {},
        onNewCouncil: () => {},
        onOpenInspector: () => {},
        onOpenExport: () => {},
      }),
    );

    expect(html).toContain('Threads');
    expect(html).toContain('New');
    expect(html).toContain('Details');
    expect(html).toContain('Export');
    expect(html).not.toContain('Accept');
    expect(html).not.toContain('aria-current="page"');
  });

  it('renders MobileBottomBar for ready-to-accept council with primary Accept CTA replacing Export', () => {
    const html = renderToStaticMarkup(
      React.createElement(MobileBottomBar, {
        activeView: 'council',
        hasActiveCouncil: true,
        hasInspector: true,
        canAccept: true,
        onOpenThreads: () => {},
        onNewCouncil: () => {},
        onOpenInspector: () => {},
        onOpenExport: () => {},
        onAccept: () => {},
      }),
    );

    expect(html).toContain('Details');
    expect(html).toContain('mobile-bottom-bar-btn primary');
    expect(html).toContain('Accept');
    expect(html).not.toContain('Export');
  });

  it('renders BottomSheet empty when closed and accessible dialog with header, body, and footer when open', () => {
    const closedHtml = renderToStaticMarkup(
      React.createElement(BottomSheet, {
        open: false,
        title: 'Council Details',
        onClose: () => {},
        children: React.createElement('p', null, 'Hidden body'),
      }),
    );
    expect(closedHtml).toBe('');

    const openHtml = renderToStaticMarkup(
      React.createElement(BottomSheet, {
        open: true,
        title: 'Council Details',
        subtitle: 'Cost, seats, and status',
        onClose: () => {},
        footer: React.createElement('button', { type: 'button' }, 'Done'),
        children: React.createElement('p', null, 'Inspector content'),
      }),
    );

    expect(openHtml).toContain('bottom-sheet-backdrop');
    expect(openHtml).toContain('bottom-sheet-panel');
    expect(openHtml).toContain('bottom-sheet-handle');
    expect(openHtml).toContain('role="dialog"');
    expect(openHtml).toContain('aria-modal="true"');
    expect(openHtml).toContain('aria-label="Council Details"');
    expect(openHtml).toContain('Cost, seats, and status');
    expect(openHtml).toContain('Inspector content');
    expect(openHtml).toContain('Done');
    expect(openHtml).toContain('bottom-sheet-close');
  });

  it('defines editorial tokens, vendor soft variables, mobile shell classes, print hides, and reduced-motion rules in styles.css', () => {
    const css = readFileSync(STYLES_CSS_PATH, 'utf8');

    for (const token of [
      '--vendor-anthropic-soft',
      '--vendor-openai-soft',
      '--vendor-google-soft',
      '--vendor-xai-soft',
      '--vendor-cognition-soft',
      '--vendor-ollama',
      '--vendor-ollama-soft',
      '.editorial-kicker',
      '.editorial-lead',
      '.unseal-reveal',
      '.vendor-badge',
      '.vendor-dot',
      '.mobile-bottom-bar',
      '.bottom-sheet-backdrop',
      '.bottom-sheet-panel',
      'prefers-reduced-motion',
      'env(safe-area-inset-bottom)',
    ]) {
      expect(css).toContain(token);
    }

    const printSection = css.slice(css.indexOf('@media print'));
    expect(printSection).toContain('.mobile-bottom-bar');
    expect(printSection).toContain('.bottom-sheet-backdrop');
  });
});
