import { useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import type { Council, Project, ProjectColor, WorkspaceId } from '@councilit/shared';
import type { CouncilSubTab } from '../components/DecisionCanvas';
import type { StudioActiveView } from '../components/StudioTopbar';

export interface UseStudioDataParams {
  activeCouncil: Council | null;
  activeProjectId: string | null;
  workspace: WorkspaceId;
  workspaceRef: MutableRefObject<WorkspaceId>;
  authHeaders: Record<string, string>;
  setCouncils: Dispatch<SetStateAction<Council[]>>;
  setSelectedId: Dispatch<SetStateAction<string | null>>;
  setSelectedDraftIdx: Dispatch<SetStateAction<number | null>>;
  setActiveView: Dispatch<SetStateAction<StudioActiveView>>;
  setSubTab: Dispatch<SetStateAction<CouncilSubTab>>;
  setActiveProjectId: Dispatch<SetStateAction<string | null>>;
  setNotice: Dispatch<SetStateAction<string | null>>;
  loadData: () => Promise<void>;
}

export function useStudioData(params: UseStudioDataParams) {
  const {
    activeCouncil, activeProjectId, workspace, workspaceRef, authHeaders,
    setCouncils, setSelectedId, setSelectedDraftIdx, setActiveView, setSubTab, setActiveProjectId, setNotice, loadData,
  } = params;
  const [archivingIds, setArchivingIds] = useState<Record<string, boolean>>({});
  const archivingIdsRef = useRef<Set<string>>(new Set());

  const handleCreateCouncil = async (payload: Record<string, unknown>) => {
    const reqWorkspace = workspace;
    const rawAttachments = Array.isArray(payload.attachments)
      ? (payload.attachments as Array<{ filename: string; mimeType: string; contentBase64: string }>)
      : [];
    const totalB64Bytes = rawAttachments.reduce((s, a) => s + a.contentBase64.length, 0);
    const useStagedUpload = rawAttachments.length > 8 || totalB64Bytes > 9_000_000;
    const initialBody = useStagedUpload ? { ...payload, attachments: undefined, deferStart: true } : payload;
    const res = await fetch('/api/councils', {
      method: 'POST',
      headers: authHeaders,
      credentials: 'include',
      body: JSON.stringify(initialBody),
    });
    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as {
        error?: string;
        message?: string;
        acknowledgmentHash?: string;
        matches?: Array<{ field: string; kind: string; label: string; preview: string }>;
      };
      const thrown = new Error(err.message ?? err.error ?? 'Failed to convene council.') as Error & {
        code?: string;
        acknowledgmentHash?: string;
        matches?: Array<{ field: string; kind: string; label: string; preview: string }>;
      };
      if (err.error) thrown.code = err.error;
      if (typeof err.acknowledgmentHash === 'string') thrown.acknowledgmentHash = err.acknowledgmentHash;
      if (Array.isArray(err.matches)) thrown.matches = err.matches;
      throw thrown;
    }
    const data = (await res.json()) as { council: Council };
    if (useStagedUpload && rawAttachments.length > 0) {
      const batches: Array<typeof rawAttachments> = [];
      let cur: typeof rawAttachments = [];
      let curBytes = 0;
      for (const att of rawAttachments) {
        if (cur.length >= 8 || (cur.length > 0 && curBytes + att.contentBase64.length > 9_000_000)) {
          batches.push(cur);
          cur = [];
          curBytes = 0;
        }
        cur.push(att);
        curBytes += att.contentBase64.length;
      }
      if (cur.length > 0) batches.push(cur);
      for (const batch of batches) {
        const upRes = await fetch(`/api/councils/${encodeURIComponent(data.council.id)}/evidence`, {
          method: 'POST',
          headers: authHeaders,
          credentials: 'include',
          body: JSON.stringify({
            attachments: batch,
            ...(typeof payload.acknowledgmentHash === 'string' ? { acknowledgmentHash: payload.acknowledgmentHash } : {}),
          }),
        });
        const upBody = (await upRes.json().catch(() => null)) as {
          added?: unknown[];
          error?: string;
          message?: string;
          acknowledgmentHash?: string;
          matches?: Array<{ field: string; kind: string; label: string; preview: string }>;
        } | null;
        if (!upRes.ok || !upBody || !Array.isArray(upBody.added)) {
          const thrown = new Error(upBody?.message ?? upBody?.error ?? 'Failed to upload evidence batch.') as Error & {
            code?: string;
            acknowledgmentHash?: string;
            matches?: Array<{ field: string; kind: string; label: string; preview: string }>;
          };
          if (upBody?.error) thrown.code = upBody.error;
          if (typeof upBody?.acknowledgmentHash === 'string') thrown.acknowledgmentHash = upBody.acknowledgmentHash;
          if (Array.isArray(upBody?.matches)) thrown.matches = upBody.matches;
          throw thrown;
        }
      }
      const launchRes = await fetch(`/api/councils/${encodeURIComponent(data.council.id)}/launch`, {
        method: 'POST',
        headers: authHeaders,
        credentials: 'include',
      });
      const launchBody = (await launchRes.json().catch(() => null)) as { council?: Council; error?: string } | null;
      if (!launchRes.ok || !launchBody?.council?.id) {
        throw new Error(launchBody?.error ?? 'Failed to launch council after uploading evidence.');
      }
    }
    if (workspaceRef.current !== reqWorkspace) return;
    setSelectedId(data.council.id);
    setSelectedDraftIdx(null);
    setActiveView('council');
    setSubTab('canvas');
    setNotice(`Council ${data.council.id} convened in Blind Round 1.`);
    await loadData();
  };

  const handleCreateProject = async (input: { name: string; color: ProjectColor; defaultConstraints: string[] }) => {
    const reqWorkspace = workspace;
    const res = await fetch('/api/projects', {
      method: 'POST',
      headers: authHeaders,
      credentials: 'include',
      body: JSON.stringify({ workspaceId: reqWorkspace, ...input }),
    });
    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as { error?: string };
      const msg = err.error ?? 'Failed to create project.';
      if (workspaceRef.current === reqWorkspace) setNotice(msg);
      throw new Error(msg);
    }
    const { project } = (await res.json()) as { project: Project };
    if (workspaceRef.current !== reqWorkspace) return;
    setActiveProjectId(project.id);
    await loadData();
  };

  const handleDeleteProject = async (id: string) => {
    const reqWorkspace = workspace;
    const res = await fetch(`/api/projects/${id}`, { method: 'DELETE', headers: authHeaders, credentials: 'include' });
    if (res.ok && workspaceRef.current === reqWorkspace) {
      if (activeProjectId === id) setActiveProjectId(null);
      await loadData();
    }
  };

  const handleMoveProject = async (projectId: string | null) => {
    if (!activeCouncil) return;
    const reqWorkspace = workspace;
    const res = await fetch(`/api/councils/${activeCouncil.id}/project`, {
      method: 'PATCH',
      headers: authHeaders,
      credentials: 'include',
      body: JSON.stringify({ projectId }),
    });
    if (res.ok && workspaceRef.current === reqWorkspace) await loadData();
  };

  const handleToggleArchive = async (councilId: string, archived: boolean) => {
    if (archivingIdsRef.current.has(councilId)) return;
    const reqWorkspace = workspace;
    archivingIdsRef.current.add(councilId);
    setArchivingIds((prev) => ({ ...prev, [councilId]: true }));
    try {
      const res = await fetch(`/api/councils/${encodeURIComponent(councilId)}/archive`, {
        method: 'PATCH',
        headers: authHeaders,
        credentials: 'include',
        body: JSON.stringify({ archived }),
      });
      if (workspaceRef.current !== reqWorkspace) return;
      if (res.ok) {
        await loadData();
      } else {
        const err = (await res.json().catch(() => ({}))) as { error?: string };
        setNotice(err.error ?? `Could not ${archived ? 'archive' : 'unarchive'} council.`);
      }
    } catch {
      if (workspaceRef.current === reqWorkspace) {
        setNotice(`Could not ${archived ? 'archive' : 'unarchive'} council due to a network error.`);
      }
    } finally {
      archivingIdsRef.current.delete(councilId);
      setArchivingIds((prev) => {
        const next = { ...prev };
        delete next[councilId];
        return next;
      });
    }
  };

  const handleFollowUp = async (question: string): Promise<boolean> => {
    if (!activeCouncil) return false;
    const payload: Record<string, unknown> = {
      question,
      allowPaidCloudSeats: Boolean(activeCouncil.allowPaidCloudSeats),
      ...(activeCouncil.allowPaidCloudSeats ? { budgetCapUsd: activeCouncil.budgetCapUsd } : {}),
    };
    const sendFollowUp = (bodyObj: Record<string, unknown>) =>
      fetch(`/api/councils/${encodeURIComponent(activeCouncil.id)}/follow-up`, {
        method: 'POST',
        headers: authHeaders,
        credentials: 'include',
        body: JSON.stringify(bodyObj),
      });
    try {
      let res = await sendFollowUp(payload);
      let body = (await res.json().catch(() => ({}))) as {
        council?: Council;
        inheritedAttachmentCount?: number;
        error?: string;
        message?: string;
        acknowledgmentHash?: string;
        matches?: Array<{ field: string; label: string; preview: string }>;
      };
      if (res.status === 422 && body.error === 'sensitive_data_detected' && body.acknowledgmentHash) {
        const preview = (body.matches ?? []).slice(0, 3).map((m) => `${m.label} in ${m.field}`).join(', ');
        if (window.confirm(`Sensitive data detected (${preview || 'check brief/evidence'}). Send follow-up anyway?`)) {
          res = await sendFollowUp({ ...payload, acknowledgmentHash: body.acknowledgmentHash });
          body = (await res.json().catch(() => ({}))) as typeof body;
        } else {
          setNotice('Follow-up cancelled so you can edit or redact sensitive content.');
          return false;
        }
      }
      if (!res.ok || !body.council) {
        setNotice(body.message || body.error || `Follow-up failed (${res.status}).`);
        return false;
      }
      const created = body.council;
      setCouncils((prev) => [created, ...prev.filter((c) => c.id !== created.id)]);
      setSelectedId(created.id);
      setActiveView('council');
      setSelectedDraftIdx(null);
      setSubTab('canvas');
      setNotice(`Started follow-up council ${created.id} (inherited ${body.inheritedAttachmentCount ?? 0} file(s)).`);
      return true;
    } catch {
      setNotice('Follow-up failed (network error). Please retry.');
      return false;
    }
  };

  return {
    archivingIds, handleCreateCouncil, handleCreateProject, handleDeleteProject,
    handleMoveProject, handleToggleArchive, handleFollowUp,
  };
}
