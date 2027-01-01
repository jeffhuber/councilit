import React, { useEffect, useMemo, useState } from 'react';
import type { Council } from '@councilit/shared';
import { bindDesignArtifactHtml } from '@councilit/shared/design';
import { Code2, Download, Eye, FileCode2, Maximize2, Monitor, Smartphone, Tablet, X } from 'lucide-react';

const VISION_SET = new Set<string>(['image/jpeg', 'image/png', 'image/webp']);

async function downloadAuthenticatedFile(url: string, filename: string, ownerKey: string): Promise<boolean> {
  try {
    const res = await fetch(url, {
      headers: ownerKey ? { Authorization: `Bearer ${ownerKey}` } : {},
      credentials: 'include',
    });
    if (!res.ok) return false;
    const blob = await res.blob();
    const objUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = objUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(objUrl);
    return true;
  } catch {
    return false;
  }
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.onerror = () => reject(new Error('Failed to read attachment blob'));
    reader.readAsDataURL(blob);
  });
}

export function useCouncilImageBindings(council: Council, ownerKey: string): Map<string, string> {
  const [dataUris, setDataUris] = useState<Map<string, string>>(new Map());
  const attKey = (council.attachments ?? []).map((a) => a.id).join(',');

  useEffect(() => {
    const imageAtts = (council.attachments ?? []).filter((a) => VISION_SET.has(a.mimeType));
    if (imageAtts.length === 0) {
      setDataUris(new Map());
      return;
    }
    const ctrl = new AbortController();
    let active = true;
    const headers: Record<string, string> = ownerKey ? { Authorization: `Bearer ${ownerKey}` } : {};
    Promise.all(
      imageAtts.map(async (att) => {
        try {
          const res = await fetch(`/api/councils/${council.id}/attachments/${att.id}`, {
            headers,
            credentials: 'include',
            signal: ctrl.signal,
          });
          if (!res.ok) return [att.id, ''] as const;
          const uri = await blobToDataUrl(await res.blob());
          return [att.id, uri] as const;
        } catch {
          return [att.id, ''] as const;
        }
      }),
    ).then((pairs) => {
      if (!active) return;
      const next = new Map<string, string>();
      for (const [id, uri] of pairs) {
        if (uri.startsWith('data:image/')) next.set(id, uri);
      }
      setDataUris(next);
    });
    return () => {
      active = false;
      ctrl.abort();
    };
  }, [council.id, attKey, ownerKey]);

  return dataUris;
}

export function AttachmentsStrip({
  council,
  imageUris,
  ownerKey,
  onOpenAttachment,
}: {
  council: Council;
  imageUris: Map<string, string>;
  ownerKey: string;
  onOpenAttachment?: (attachmentId: string) => void;
}) {
  const atts = council.attachments ?? [];
  if (atts.length === 0) return null;

  const downloadAttachment = async (attId: string, filename: string) => {
    await downloadAuthenticatedFile(`/api/councils/${council.id}/attachments/${attId}`, filename, ownerKey);
  };

  return (
    <div className="card-subtle">
      <div style={{ fontSize: 11, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.05em', color: 'var(--muted)', marginBottom: 8 }}>
        Attached Reference Evidence ({atts.length})
      </div>
      <div className="attach-strip">
        {atts.map((att, idx) => {
          const thumb = imageUris.get(att.id);
          return (
            <button
              key={att.id}
              type="button"
              className="attach-thumb-card"
              onClick={() => (onOpenAttachment ? onOpenAttachment(att.id) : void downloadAttachment(att.id, att.filename))}
              title={onOpenAttachment ? `Inspect ${att.filename}` : `Download ${att.filename}`}
            >
              {thumb ? (
                <img src={thumb} alt={att.filename} className="attach-thumb-img" />
              ) : (
                <div className="attach-thumb-icon">
                  <FileCode2 size={18} />
                </div>
              )}
              <div style={{ minWidth: 0, textAlign: 'left' }}>
                <div className="attach-thumb-name">
                  <span className="pill" style={{ padding: '0 5px', fontSize: 10, marginRight: 5 }}>#{idx + 1}</span>
                  {att.filename}
                </div>
                <div style={{ fontSize: 11, color: 'var(--muted)', fontFamily: 'var(--font-mono)' }}>
                  {(att.sizeBytes / 1024).toFixed(0)} KB{att.exifStripped ? ' · EXIF stripped' : ''}
                </div>
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
}

interface FrameProps {
  council: Council;
  artifactHtml: string;
  label: string;
  seatId?: string;
  exportQuery?: string;
  imageUris: Map<string, string>;
  ownerKey: string;
}

export function DesignArtifactFrame({ council, artifactHtml, label, seatId, exportQuery, imageUris, ownerKey }: FrameProps) {
  const [viewport, setViewport] = useState<'desktop' | 'tablet' | 'mobile'>('desktop');
  const [mode, setMode] = useState<'preview' | 'code'>('preview');
  const [fullscreen, setFullscreen] = useState(false);

  const { srcdoc, bindError } = useMemo(() => {
    const bindings = (council.attachments ?? []).flatMap((att, idx) => {
      if (att.restrictedSeats && (!seatId || !att.restrictedSeats.includes(seatId))) return [];
      const dataUri = imageUris.get(att.id);
      return [{ index: att.restrictedSeats ? undefined : idx + 1, id: att.id, filename: att.filename, dataUri }];
    });
    try {
      return { srcdoc: bindDesignArtifactHtml(artifactHtml, bindings), bindError: null as string | null };
    } catch (err) {
      return { srcdoc: '', bindError: err instanceof Error ? err.message : 'Unable to render prototype.' };
    }
  }, [artifactHtml, council.attachments, imageUris, seatId]);

  const handleDownload = async () => {
    if (!exportQuery) return;
    await downloadAuthenticatedFile(
      `/api/councils/${council.id}/export.html${exportQuery}`,
      `${council.id.toLowerCase()}-${label.toLowerCase().replace(/[^a-z0-9-]+/g, '-')}.html`,
      ownerKey,
    );
  };

  const frameWidth = viewport === 'mobile' ? 390 : viewport === 'tablet' ? 768 : '100%';

  const renderStage = (tall: boolean) => (
    <div className="design-frame-stage" style={{ minHeight: tall ? '78vh' : 520 }}>
      {bindError ? (
        <div style={{ padding: 20, color: 'var(--danger)', fontSize: 13 }}>{bindError}</div>
      ) : mode === 'code' ? (
        <pre className="design-code-view"><code>{artifactHtml}</code></pre>
      ) : (
        <iframe
          title={`Interactive prototype: ${label}`}
          sandbox=""
          referrerPolicy="no-referrer"
          srcDoc={srcdoc}
          className="design-iframe"
          style={{ width: frameWidth, minWidth: viewport === 'desktop' ? 0 : frameWidth, height: tall ? '76vh' : 520 }}
        />
      )}
    </div>
  );

  return (
    <>
      <div className="design-frame-shell">
        <div className="design-frame-toolbar no-print">
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, fontWeight: 600 }}>
            <span className="pill pill-accent">Interactive Prototype</span>
            <span style={{ color: 'var(--muted)' }}>{label}</span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
            <button type="button" className={`btn btn-sm ${viewport === 'desktop' ? 'btn-primary' : 'btn-ghost'}`} onClick={() => setViewport('desktop')} title="Desktop width">
              <Monitor size={13} />
            </button>
            <button type="button" className={`btn btn-sm ${viewport === 'tablet' ? 'btn-primary' : 'btn-ghost'}`} onClick={() => setViewport('tablet')} title="Tablet width (768px)">
              <Tablet size={13} />
            </button>
            <button type="button" className={`btn btn-sm ${viewport === 'mobile' ? 'btn-primary' : 'btn-ghost'}`} onClick={() => setViewport('mobile')} title="Mobile width (390px)">
              <Smartphone size={13} />
            </button>
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => setMode((m) => (m === 'preview' ? 'code' : 'preview'))}>
              {mode === 'preview' ? <><Code2 size={13} /> HTML</> : <><Eye size={13} /> Preview</>}
            </button>
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => setFullscreen(true)} title="Expand fullscreen">
              <Maximize2 size={13} />
            </button>
            {exportQuery && (
              <button type="button" className="btn btn-sm" onClick={() => void handleDownload()}>
                <Download size={13} /> .html
              </button>
            )}
          </div>
        </div>
        {renderStage(false)}
      </div>

      {fullscreen && (
        <div className="design-modal-backdrop" onClick={() => setFullscreen(false)}>
          <div className="design-modal-panel" onClick={(e) => e.stopPropagation()}>
            <div className="design-frame-toolbar">
              <strong style={{ fontSize: 13.5 }}>{council.title} — {label}</strong>
              <button type="button" className="btn btn-sm" onClick={() => setFullscreen(false)}>
                <X size={14} /> Close
              </button>
            </div>
            {renderStage(true)}
          </div>
        </div>
      )}
    </>
  );
}
