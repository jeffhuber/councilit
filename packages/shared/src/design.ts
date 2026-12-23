import { defaultTreeAdapter, html as htmlNs, parse, serialize, type DefaultTreeAdapterTypes } from 'parse5';

export const MAX_DESIGN_ARTIFACT_HTML_CHARS = 120_000;
export const MAX_BOUND_ARTIFACT_HTML_CHARS = 24 * 1024 * 1024;
export const MAX_ARTIFACT_PLACEHOLDER_BINDINGS = 24;

// Zero-script strict CSP: allows CSS3 @keyframes/3D/:checked animations + static SVG + embedded data: images while blocking all JS and network exfiltration.
export const DESIGN_SANDBOX_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'none'; img-src data:; font-src data:; base-uri 'none'; form-action 'none';";

export interface DesignAttachmentBinding {
  index?: number;
  id: string;
  filename: string;
  dataUri?: string;
}

// Strict element allowlist: pure layout, typography, CSS :checked/<details> toggles, <img>, <style>, and static SVG geometry.
// Excludes all navigation (<a>, <form>, <meta>, <base>, <link>), scripting, embedding, and SVG SMIL (<set>, <animate*>, <use>, <foreignobject>).
const ALLOWED_ELEMENTS = new Set([
  'html', 'head', 'title', 'style', 'body', 'main', 'header', 'footer', 'section', 'article', 'aside', 'nav',
  'div', 'span', 'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'dl', 'dt', 'dd',
  'figure', 'figcaption', 'blockquote', 'pre', 'code', 'strong', 'em', 'b', 'i', 'small', 'mark', 'br', 'hr',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'details', 'summary', 'label', 'input', 'button', 'img',
  'svg', 'g', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'text', 'tspan',
  'defs', 'lineargradient', 'radialgradient', 'stop', 'clippath', 'mask', 'pattern', 'filter', 'fedropshadow', 'fegaussianblur',
]);
const FORBIDDEN_ATTRS = new Set(['href', 'xlink:href', 'srcdoc', 'action', 'formaction', 'ping', 'srcset', 'poster', 'data']);
const PLACEHOLDER_EXACT_RE = /^(?:\{\{\s*attachment:(\d+)\s*\}\}|attachment:(att_[a-zA-Z0-9_-]+))$/i;

export function normalizeArtifactHtml(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > MAX_DESIGN_ARTIFACT_HTML_CHARS) {
    throw new Error(`artifactHtml exceeds maximum length of ${MAX_DESIGN_ARTIFACT_HTML_CHARS} characters.`);
  }
  return trimmed;
}

function makeMeta(attrs: Array<{ name: string; value: string }>): DefaultTreeAdapterTypes.Element {
  return defaultTreeAdapter.createElement('meta', htmlNs.NS.HTML, attrs);
}

// WHATWG HTML5 strict allowlist sanitizer & placeholder binder: strips non-allowlisted tags/links/SMIL/handlers, binds placeholders strictly on <img> src, and injects byte-0 CSP.
export function bindDesignArtifactHtml(rawHtml: string, attachments: DesignAttachmentBinding[] = []): string {
  if (rawHtml.length > MAX_DESIGN_ARTIFACT_HTML_CHARS) {
    throw new Error(`artifactHtml exceeds maximum length of ${MAX_DESIGN_ARTIFACT_HTML_CHARS} characters.`);
  }
  const byIndex = new Map<string, string>();
  const byId = new Map<string, string>();
  for (const att of attachments) {
    if (!att.dataUri || !att.dataUri.startsWith('data:image/')) continue;
    if (att.index !== undefined) byIndex.set(String(att.index), att.dataUri);
    byId.set(att.id, att.dataUri);
  }

  let bindingsUsed = 0;
  let totalChars = rawHtml.length;
  const doc = parse(rawHtml);

  const sanitizeChildren = (parent: DefaultTreeAdapterTypes.ParentNode): void => {
    const kept: DefaultTreeAdapterTypes.ChildNode[] = [];
    for (const child of parent.childNodes) {
      if (defaultTreeAdapter.isCommentNode(child)) continue;
      if (defaultTreeAdapter.isElementNode(child)) {
        const tag = child.tagName.toLowerCase();
        if (!ALLOWED_ELEMENTS.has(tag)) continue;

        const cleanAttrs: typeof child.attrs = [];
        for (const attr of child.attrs) {
          const name = attr.name.toLowerCase();
          if (name.startsWith('on') || FORBIDDEN_ATTRS.has(name)) continue;
          if (tag === 'input' && name === 'type') {
            const inputType = attr.value.trim().toLowerCase();
            if (inputType !== 'checkbox' && inputType !== 'radio') {
              cleanAttrs.push({ ...attr, value: 'checkbox' });
              continue;
            }
          }
          if (tag === 'img' && name === 'src') {
            const val = attr.value.trim();
            const m = PLACEHOLDER_EXACT_RE.exec(val);
            if (m) {
              const dataUri = m[1] !== undefined ? byIndex.get(m[1]) : m[2] !== undefined ? byId.get(m[2]) : undefined;
              if (dataUri) {
                bindingsUsed += 1;
                totalChars += dataUri.length - val.length;
                if (bindingsUsed > MAX_ARTIFACT_PLACEHOLDER_BINDINGS || totalChars > MAX_BOUND_ARTIFACT_HTML_CHARS) {
                  throw new Error('artifactHtml placeholder expansion exceeds safety limits.');
                }
                cleanAttrs.push({ ...attr, value: dataUri });
                continue;
              }
            }
            if (!val.startsWith('data:image/')) continue;
          } else if (name === 'src') {
            continue;
          }
          cleanAttrs.push(attr);
        }
        child.attrs = cleanAttrs;
        sanitizeChildren(child);
      }
      kept.push(child);
    }
    parent.childNodes = kept;
  };

  sanitizeChildren(doc);

  const htmlEl = doc.childNodes.find(
    (n): n is DefaultTreeAdapterTypes.Element => defaultTreeAdapter.isElementNode(n) && n.tagName.toLowerCase() === 'html',
  );
  const headEl = htmlEl?.childNodes.find(
    (n): n is DefaultTreeAdapterTypes.Element => defaultTreeAdapter.isElementNode(n) && n.tagName.toLowerCase() === 'head',
  );
  if (headEl) {
    const injected = [
      makeMeta([{ name: 'charset', value: 'utf-8' }]),
      makeMeta([{ name: 'viewport', value: 'width=device-width,initial-scale=1' }]),
      makeMeta([{ name: 'http-equiv', value: 'Content-Security-Policy' }, { name: 'content', value: DESIGN_SANDBOX_CSP }]),
    ];
    for (const m of injected) m.parentNode = headEl;
    headEl.childNodes = [...injected, ...headEl.childNodes];
  }
  const serialized = serialize(doc);
  return /^\s*<!doctype\s+html/i.test(serialized) ? serialized : `<!doctype html>${serialized}`;
}

export function buildDesignExportFilename(councilId: string, label: string): string {
  const slug = `${councilId}-${label}`
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return `${slug || 'council-prototype'}.html`;
}
