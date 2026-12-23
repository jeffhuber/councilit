import PDFDocument from 'pdfkit';
import type { Council, CouncilReadout } from '@councilit/shared';

const CHAR_MAP: Record<string, string> = {
  '\u2014': ' -- ', '\u2013': '-', '\u2018': "'", '\u2019': "'", '\u201c': '"', '\u201d': '"',
  '\u2026': '...', '\u2022': '*', '\u00b7': ' | ', '\u2192': '->', '\u2264': '<=', '\u2265': '>=',
  '\u2260': '!=', '\u2248': '~', '\u2713': '[ok]', '\u20ac': 'EUR ',
};

function sanitizePdfText(input: string): string {
  return input
    .replace(/[\u2013\u2014\u2018\u2019\u201c\u201d\u2022\u2026\u00b7\u2192\u2264\u2265\u2260\u2248\u2713\u20ac]/g, (ch) => CHAR_MAP[ch] ?? ch)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\x09\x0a\x0d\x20-\x7e\xa0-\xff]/g, '?');
}

function stripInlineMarkdown(line: string): string {
  // Strictly O(N) single-pass delimiter stripping (no nested/quadratic backtracking regexes).
  return sanitizePdfText(line.replaceAll('**', '').replaceAll('__', '').replaceAll('`', '')).trim();
}

const MAX_PDF_CHARS = 60_000;
const MAX_PDF_LINES = 1_200;
const MAX_LINE_CHARS = 2_000;
const MAX_TITLE_CHARS = 300;
const MAX_PDF_PAGES = 30;

export async function renderReadoutPdf(council: Council, readout: CouncilReadout): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const safeTitle = sanitizePdfText(readout.title).slice(0, MAX_TITLE_CHARS);
    const doc = new PDFDocument({
      size: 'LETTER',
      margins: { top: 56, bottom: 56, left: 56, right: 56 },
      bufferPages: true,
      info: {
        Title: safeTitle,
        Author: 'Council It',
        Subject: `Council It ${readout.mode === 'dossier' ? 'Full Dossier' : 'Executive Brief'} (${council.id})`,
      },
    });

    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('error', reject);
    doc.on('end', () => resolve(Buffer.concat(chunks)));

    const ink = '#1A1917';
    const muted = '#6E6A63';
    const accent = '#C86A3B';
    const ruleColor = '#E2DDD5';
    const contentWidth = doc.page.width - doc.page.margins.left - doc.page.margins.right;

    // Editorial header band
    doc.fillColor(accent).font('Helvetica-Bold').fontSize(8.5)
      .text(`COUNCIL IT  |  ${readout.mode === 'dossier' ? 'FULL DOSSIER' : 'EXECUTIVE BRIEF'}  |  ${sanitizePdfText(council.id)}`, {
        characterSpacing: 0.8,
      });
    doc.moveDown(0.35);
    doc.fillColor(ink).font('Times-Bold').fontSize(20).text(safeTitle);
    doc.moveDown(0.3);
    doc.strokeColor(accent).lineWidth(1.5).moveTo(doc.page.margins.left, doc.y).lineTo(doc.page.margins.left + 64, doc.y).stroke();
    doc.moveDown(0.75);

    const boundedMarkdown =
      readout.markdown.length > MAX_PDF_CHARS ? readout.markdown.slice(0, MAX_PDF_CHARS) : readout.markdown;
    const allLines = boundedMarkdown.split('\n');
    const truncated = readout.markdown.length > MAX_PDF_CHARS || allLines.length > MAX_PDF_LINES;
    const lines = allLines.slice(0, MAX_PDF_LINES);
    let hitPageCap = false;
    let inCodeBlock = false;
    let skippedFirstH1 = false;

    for (const rawInputLine of lines) {
      if (doc.bufferedPageRange().count >= MAX_PDF_PAGES) {
        hitPageCap = true;
        break;
      }
      const rawLine = rawInputLine.length > MAX_LINE_CHARS ? `${rawInputLine.slice(0, MAX_LINE_CHARS)}...` : rawInputLine;
      const trimmed = rawLine.trim();

      if (trimmed.startsWith('```')) {
        inCodeBlock = !inCodeBlock;
        doc.moveDown(0.25);
        continue;
      }
      if (inCodeBlock) {
        doc.fillColor('#33302B').font('Courier').fontSize(8.5).text(sanitizePdfText(rawLine), { indent: 12, lineGap: 2 });
        continue;
      }
      if (!trimmed) {
        doc.moveDown(0.35);
        continue;
      }
      if (!skippedFirstH1 && trimmed.startsWith('# ')) {
        skippedFirstH1 = true;
        continue;
      }
      if (trimmed === '---' || trimmed === '***') {
        doc.strokeColor(ruleColor).lineWidth(0.75).moveTo(doc.page.margins.left, doc.y).lineTo(doc.page.margins.left + contentWidth, doc.y).stroke();
        doc.moveDown(0.5);
        continue;
      }
      if (trimmed.startsWith('## ')) {
        doc.moveDown(0.4);
        doc.fillColor(ink).font('Times-Bold').fontSize(13.5).text(stripInlineMarkdown(trimmed.slice(3)));
        doc.strokeColor(ruleColor).lineWidth(0.6).moveTo(doc.page.margins.left, doc.y + 2).lineTo(doc.page.margins.left + contentWidth, doc.y + 2).stroke();
        doc.moveDown(0.45);
        continue;
      }
      if (trimmed.startsWith('### ')) {
        doc.moveDown(0.3);
        doc.fillColor(ink).font('Helvetica-Bold').fontSize(10.5).text(stripInlineMarkdown(trimmed.slice(4)));
        doc.moveDown(0.2);
        continue;
      }
      if (trimmed.startsWith('> ')) {
        doc.fillColor(muted).font('Times-Italic').fontSize(10).text(stripInlineMarkdown(trimmed.slice(2)), { indent: 12, lineGap: 2 });
        continue;
      }
      if (trimmed.startsWith('|')) {
        const cells = trimmed.replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => stripInlineMarkdown(c));
        const isSeparator = cells.length > 0 && cells.every((c) => /^:?-+:?$/.test(c));
        if (isSeparator) continue;
        if (cells.length >= 2) {
          doc.fillColor(ink).font('Helvetica-Bold').fontSize(9).text(`${cells[0]}: `, { continued: true, lineGap: 2 });
          doc.fillColor(muted).font('Helvetica').fontSize(9).text(cells.slice(1).join(' | '), { lineGap: 2 });
        } else if (cells.length === 1 && cells[0]) {
          doc.fillColor(ink).font('Helvetica').fontSize(9).text(cells[0], { lineGap: 2 });
        }
        continue;
      }
      if (/^[-*]\s+/.test(trimmed)) {
        const indent = rawLine.startsWith('  ') ? 24 : 10;
        doc.fillColor(ink).font('Helvetica').fontSize(9.5).text(`- ${stripInlineMarkdown(trimmed.replace(/^[-*]\s+/, ''))}`, { indent, lineGap: 2.5 });
        continue;
      }
      doc.fillColor(ink).font('Helvetica').fontSize(10).text(stripInlineMarkdown(trimmed), { lineGap: 3 });
    }

    if (truncated || hitPageCap) {
      doc.moveDown(0.5);
      doc.fillColor(muted).font('Helvetica-Oblique').fontSize(9)
        .text('[Readout truncated to protect PDF export limits; download the .md readout for the complete transcript.]');
    }

    // Page footers (temporarily zero bottom margin so footer text never triggers an extra blank page)
    const latestDraft = council.drafts[council.drafts.length - 1];
    const footerLeft = sanitizePdfText(`Council It | ${council.id}${latestDraft ? ` | v${latestDraft.version} (${latestDraft.draftHash})` : ''}`);
    const range = doc.bufferedPageRange();
    for (let i = 0; i < range.count; i++) {
      doc.switchToPage(range.start + i);
      const savedBottom = doc.page.margins.bottom;
      doc.page.margins.bottom = 0;
      const y = doc.page.height - 34;
      doc.fillColor(muted).font('Helvetica').fontSize(8)
        .text(footerLeft, doc.page.margins.left, y, { width: contentWidth * 0.7, lineBreak: false });
      doc.text(`Page ${i + 1} of ${range.count}`, doc.page.margins.left + contentWidth * 0.7, y, {
        width: contentWidth * 0.3,
        align: 'right',
        lineBreak: false,
      });
      doc.page.margins.bottom = savedBottom;
    }

    doc.end();
  });
}
