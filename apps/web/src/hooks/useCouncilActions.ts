import { useState, type Dispatch, type FormEvent, type MutableRefObject, type SetStateAction } from 'react';
import type { Council, OutcomeRetroRating, SensitiveMatch, WorkspaceId } from '@councilit/shared';
import type { GoogleDocConflict } from '../components/ShareExportModal';

export interface SteerPiiState {
  councilId: string;
  message: string;
  matches: Array<{ field: string; kind: SensitiveMatch['kind']; label: string; preview: string }>;
}

export interface ShareModalState {
  mode: 'share' | 'conflict';
  councilId: string;
  conflict?: GoogleDocConflict;
}

export interface UseCouncilActionsParams {
  activeCouncil: Council | null;
  displayedDraft: Council['drafts'][number] | null;
  viewingLatestDraft: boolean;
  canAcceptActiveDraft: boolean;
  workspace: WorkspaceId;
  workspaceRef: MutableRefObject<WorkspaceId>;
  selectedIdRef: MutableRefObject<string | null>;
  authHeaders: Record<string, string>;
  ownerKey: string;
  steerText: string;
  setSteerText: Dispatch<SetStateAction<string>>;
  setSteerPiiState: Dispatch<SetStateAction<SteerPiiState | null>>;
  setNotice: Dispatch<SetStateAction<string | null>>;
  setExportOpen: Dispatch<SetStateAction<boolean>>;
  setMobileExportSheetOpen: Dispatch<SetStateAction<boolean>>;
  setShareModal: Dispatch<SetStateAction<ShareModalState | null>>;
  safeHttpsUrl: (raw?: string | null) => string | null;
  loadData: () => Promise<void>;
}

export function useCouncilActions(params: UseCouncilActionsParams) {
  const {
    activeCouncil, displayedDraft, viewingLatestDraft, canAcceptActiveDraft,
    workspace, workspaceRef, selectedIdRef, authHeaders, ownerKey, steerText,
    setSteerText, setSteerPiiState, setNotice, setExportOpen, setMobileExportSheetOpen, setShareModal,
    safeHttpsUrl, loadData,
  } = params;
  const [gdocBusy, setGdocBusy] = useState(false);

  const handleUnseal = async () => {
    if (!activeCouncil) return;
    const reqWorkspace = workspace;
    const res = await fetch(`/api/councils/${activeCouncil.id}/unseal`, { method: 'POST', headers: authHeaders, credentials: 'include' });
    if (workspaceRef.current !== reqWorkspace) return;
    if (res.ok) {
      const data = (await res.json().catch(() => ({}))) as { wakeResults?: Array<{ ok?: boolean; detail?: string }> };
      const failed = (Array.isArray(data.wakeResults) ? data.wakeResults : []).filter((w) => w.ok === false);
      setNotice(
        failed.length > 0
          ? `Round 1 unsealed, but chair wake reported: ${failed[0].detail ?? 'delivery failed'}.`
          : 'Round 1 unsealed; Chair synthesis woken.',
      );
      await loadData();
    } else {
      const err = (await res.json().catch(() => ({}))) as { error?: string };
      setNotice(err.error ?? 'Could not unseal Round 1.');
    }
  };

  const submitSteer = async (message: string, acknowledgeSensitiveData = false) => {
    if (!activeCouncil || !message.trim()) return;
    const reqWorkspace = workspace;
    const reqCouncilId = activeCouncil.id;
    const trimmed = message.trim();
    const res = await fetch(`/api/councils/${reqCouncilId}/steer`, {
      method: 'POST',
      headers: authHeaders,
      credentials: 'include',
      body: JSON.stringify({ message: trimmed, ...(acknowledgeSensitiveData ? { acknowledgeSensitiveData: true } : {}) }),
    });
    if (workspaceRef.current !== reqWorkspace) return;
    if (res.ok) {
      setSteerText('');
      setSteerPiiState(null);
      setNotice('Steering constraint locked; brief revision incremented.');
      await loadData();
    } else if (res.status === 422) {
      const err = (await res.json().catch(() => ({}))) as {
        error?: string;
        matches?: Array<{ field: string; kind: SensitiveMatch['kind']; label: string; preview: string }>;
      };
      if (err.error === 'sensitive_data_detected' && Array.isArray(err.matches)) {
        setSteerPiiState({ councilId: reqCouncilId, message: trimmed, matches: err.matches });
      } else {
        setNotice(err.error ?? 'Steer rejected.');
      }
    } else {
      const err = (await res.json().catch(() => ({}))) as { error?: string };
      setNotice(err.error ?? 'Steer failed.');
    }
  };

  const handleSteer = async (e: FormEvent) => {
    e.preventDefault();
    await submitSteer(steerText);
  };

  const handleAccept = async () => {
    if (!activeCouncil || !displayedDraft || !viewingLatestDraft || !canAcceptActiveDraft) return;
    const reqWorkspace = workspace;
    const res = await fetch(`/api/councils/${activeCouncil.id}/accept`, {
      method: 'POST',
      headers: authHeaders,
      credentials: 'include',
      body: JSON.stringify({ draftHash: displayedDraft.draftHash }),
    });
    if (workspaceRef.current !== reqWorkspace) return;
    if (res.ok) {
      setNotice(`Accepted Draft v${displayedDraft.version} (text-only approval recorded).`);
      await loadData();
    } else {
      const err = (await res.json().catch(() => ({}))) as { error?: string };
      setNotice(err.error ?? 'Accept rejected.');
    }
  };

  const handleBlindVote = async (seatId: string) => {
    if (!activeCouncil) return;
    const reqWorkspace = workspace;
    const res = await fetch(`/api/councils/${activeCouncil.id}/blind-vote`, {
      method: 'POST',
      headers: authHeaders,
      credentials: 'include',
      body: JSON.stringify({ winningSeatId: seatId }),
    });
    if (res.ok && workspaceRef.current === reqWorkspace) {
      setNotice('Blind vote recorded in Model Leaderboard.');
      await loadData();
    }
  };

  const handleRecordRetro = async (rating: OutcomeRetroRating, notes: string) => {
    if (!activeCouncil) return;
    const reqWorkspace = workspace;
    try {
      const res = await fetch(`/api/councils/${activeCouncil.id}/retro`, {
        method: 'POST',
        headers: authHeaders,
        credentials: 'include',
        body: JSON.stringify({ rating, ...(notes.trim() ? { notes: notes.trim() } : {}) }),
      });
      if (workspaceRef.current !== reqWorkspace) return;
      if (res.ok) {
        setNotice('Outcome retrospective saved.');
        await loadData();
      } else {
        const err = (await res.json().catch(() => ({}))) as { error?: string };
        setNotice(err.error ?? 'Could not save outcome retro.');
      }
    } catch {
      if (workspaceRef.current === reqWorkspace) setNotice('Unable to reach Council It Hub API.');
    }
  };

  const handleVerifyCrux = async () => {
    if (!activeCouncil) return;
    const reqWorkspace = workspace;
    try {
      const res = await fetch(`/api/councils/${activeCouncil.id}/verify-crux`, {
        method: 'POST',
        headers: authHeaders,
        credentials: 'include',
        body: JSON.stringify({}),
      });
      if (workspaceRef.current !== reqWorkspace) return;
      if (res.ok) {
        setNotice('Live web search enabled; Chair is verifying the decisive crux.');
        await loadData();
      } else {
        const err = (await res.json().catch(() => ({}))) as { error?: string };
        setNotice(err.error ?? 'Could not start live web verification.');
      }
    } catch {
      if (workspaceRef.current === reqWorkspace) setNotice('Unable to reach Council It Hub API.');
    }
  };

  const handleDownloadExport = async (format: 'md' | 'pdf', mode: 'executive' | 'dossier') => {
    if (!activeCouncil) return;
    setExportOpen(false);
    setMobileExportSheetOpen(false);
    const res = await fetch(`/api/councils/${activeCouncil.id}/export.${format}?mode=${mode}`, {
      headers: ownerKey ? { Authorization: `Bearer ${ownerKey}` } : {},
      credentials: 'include',
    });
    if (!res.ok) {
      setNotice(`Export failed (${res.status}).`);
      return;
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${activeCouncil.id.toLowerCase()}-${mode}.${format}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  const handleCopyBrief = async () => {
    if (!activeCouncil) return;
    setExportOpen(false);
    setMobileExportSheetOpen(false);
    const res = await fetch(`/api/councils/${activeCouncil.id}/export.md?mode=executive`, {
      headers: ownerKey ? { Authorization: `Bearer ${ownerKey}` } : {},
      credentials: 'include',
    });
    if (res.ok) {
      await navigator.clipboard.writeText(await res.text());
      setNotice('Executive Brief copied to clipboard.');
    }
  };

  const handleExportGoogleDoc = async (exportMode?: 'create_new', targetCouncilId?: string) => {
    const councilId = targetCouncilId ?? activeCouncil?.id;
    if (!councilId) return;
    setExportOpen(false); setMobileExportSheetOpen(false); setGdocBusy(true);
    const reqWorkspace = workspace, hadDoc = Boolean(activeCouncil?.id === councilId && activeCouncil.googleDoc);
    try {
      const res = await fetch(`/api/councils/${encodeURIComponent(councilId)}/export/google-doc`, {
        method: 'POST', headers: authHeaders, credentials: 'include', body: JSON.stringify(exportMode ? { mode: exportMode } : {}),
      });
      const b = (await res.json().catch(() => ({}))) as { url?: string; docUrl?: string; docId?: string; diffSummary?: string; error?: string; message?: string; googleDoc?: { url?: string } };
      if (workspaceRef.current !== reqWorkspace || selectedIdRef.current !== councilId) return;
      if (res.status === 409 && (!b.error || b.error === 'google_doc_revision_conflict')) {
        setShareModal({ mode: 'conflict', councilId, conflict: { message: b.message, docUrl: b.docUrl ?? b.url ?? activeCouncil?.googleDoc?.url, docId: b.docId, diffSummary: b.diffSummary } }); return;
      }
      if (!res.ok) {
        const msg = res.status === 503
          ? (b.message ?? 'Google Docs export is not connected yet. Connect it in Settings → Ambient Intake & Integrations.')
          : (b.message ?? b.error ?? `Google Docs export failed (HTTP ${res.status}).`);
        if (exportMode === 'create_new') throw new Error(msg);
        setNotice(msg); return;
      }
      setShareModal(null);
      const docUrl = safeHttpsUrl(b.url ?? b.docUrl ?? b.googleDoc?.url);
      if (docUrl) window.open(docUrl, '_blank', 'noopener,noreferrer');
      setNotice(exportMode === 'create_new' ? 'Exported as new Google Doc copy.' : hadDoc ? 'Linked Google Doc updated.' : 'Exported to Google Docs.');
      await loadData();
    } catch (err) {
      if (exportMode === 'create_new') throw err;
      if (workspaceRef.current === reqWorkspace && selectedIdRef.current === councilId) setNotice('Network error exporting to Google Docs.');
    } finally { setGdocBusy(false); }
  };

  return {
    gdocBusy, handleUnseal, submitSteer, handleSteer, handleAccept, handleBlindVote,
    handleRecordRetro, handleVerifyCrux, handleDownloadExport, handleCopyBrief, handleExportGoogleDoc,
  };
}
