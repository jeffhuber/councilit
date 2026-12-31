import React, { useState } from 'react';
import type { Council, Project, ProjectColor, WorkspaceId } from '@councilit/shared';
import { Archive, ArchiveRestore, BarChart3, FolderPlus, LogOut, Moon, PanelLeftClose, Plus, Search, Settings, Sun, Trash2, Users } from 'lucide-react';

export function formatWorkspaceLabel(id: WorkspaceId): string {
  return id.replace(/_+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

const PROJECT_COLORS: ProjectColor[] = ['terracotta', 'slate', 'forest', 'amber', 'plum', 'stone'];

interface Props {
  collapsed: boolean;
  onToggleCollapse: () => void;
  workspace: WorkspaceId;
  allowedWorkspaces: WorkspaceId[];
  onChangeWorkspace: (ws: WorkspaceId) => void;
  projects: Project[];
  activeProjectId: string | null; // null = all, 'unassigned' = unassigned, or project.id
  onSelectProject: (id: string | null) => void;
  onCreateProject: (input: { name: string; color: ProjectColor; defaultConstraints: string[] }) => Promise<void>;
  onDeleteProject: (id: string) => Promise<void>;
  councils: Council[];
  selectedCouncilId: string | null;
  activeView: 'composer' | 'council' | 'analytics' | 'settings';
  onSelectCouncil: (id: string) => void;
  onToggleArchive?: (id: string, archived: boolean) => Promise<void>;
  archivingIds?: Record<string, boolean>;
  onNewCouncil: () => void;
  onOpenAnalytics: () => void;
  onOpenSettings: () => void;
  onOpenCmdK: () => void;
  runnerOnline: boolean;
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
  userEmail: string;
  isAdmin?: boolean;
  powerUserMode?: boolean;
  onOpenAccess?: () => void;
  onSignOut: () => void;
}

export function Sidebar(props: Props) {
  const [creatingProj, setCreatingProj] = useState(false);
  const [projName, setProjName] = useState('');
  const [projColor, setProjColor] = useState<ProjectColor>('terracotta');
  const [projConstraints, setProjConstraints] = useState('');
  const [showArchived, setShowArchived] = useState(false);
  const powerUserMode = props.powerUserMode ?? true;
  const showWorkspaceSwitcher = powerUserMode || props.allowedWorkspaces.length > 1;

  const activeCouncils = props.councils.filter((c) => !c.archived);
  const archivedCouncils = props.councils.filter((c) => Boolean(c.archived));
  const scopedCouncils = showArchived ? archivedCouncils : activeCouncils;

  const visibleCouncils = scopedCouncils.filter((c) => {
    if (props.activeProjectId === null) return true;
    if (props.activeProjectId === 'unassigned') return !c.projectId;
    return c.projectId === props.activeProjectId;
  });

  const handleProjectSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!projName.trim()) return;
    try {
      await props.onCreateProject({
        name: projName.trim(),
        color: projColor,
        defaultConstraints: projConstraints.split('\n').map((l) => l.trim()).filter(Boolean),
      });
      setProjName('');
      setProjConstraints('');
      setCreatingProj(false);
    } catch {
      // Keep form state intact so user can correct and retry
    }
  };

  return (
    <aside className={`studio-sidebar ${props.collapsed ? 'collapsed' : ''}`}>
      <div className="sidebar-head">
        <div className="brand-mark">
          <span className="brand-dot" />
          Council It
        </div>
        <div style={{ display: 'flex', gap: 4 }}>
          <button type="button" className="btn btn-ghost btn-icon" title="Search (⌘K)" onClick={props.onOpenCmdK}>
            <Search size={15} />
          </button>
          <button type="button" className="btn btn-ghost btn-icon" title="Collapse sidebar" onClick={props.onToggleCollapse}>
            <PanelLeftClose size={15} />
          </button>
        </div>
      </div>

      <div style={{ padding: '0 12px 10px', display: 'flex', flexDirection: 'column', gap: 8 }}>
        {showWorkspaceSwitcher && (
          <select
            className="select"
            aria-label="Workspace"
            style={{ padding: '7px 10px', fontSize: 13 }}
            value={props.workspace}
            onChange={(e) => props.onChangeWorkspace(e.target.value as WorkspaceId)}
          >
            {props.allowedWorkspaces.map((ws) => (
              <option key={ws} value={ws}>
                {formatWorkspaceLabel(ws)}
              </option>
            ))}
          </select>
        )}

        <button type="button" className="btn btn-primary" style={{ width: '100%', justifyContent: 'center' }} onClick={props.onNewCouncil}>
          <Plus size={15} />
          New Council
        </button>
      </div>

      <div className="sidebar-scroll">
        <div>
          <div className="sidebar-section-label">
            <span>Projects</span>
            <button
              type="button"
              className="btn btn-ghost btn-icon"
              style={{ width: 22, height: 22 }}
              title="New Project"
              onClick={() => setCreatingProj((v) => !v)}
            >
              <FolderPlus size={13} />
            </button>
          </div>

          {creatingProj && (
            <form onSubmit={handleProjectSubmit} className="card-subtle" style={{ margin: '6px 4px 8px', display: 'flex', flexDirection: 'column', gap: 8 }}>
              <input
                className="input"
                style={{ padding: '6px 8px', fontSize: 12.5 }}
                placeholder="Project name (e.g. Home Remodel)"
                value={projName}
                onChange={(e) => setProjName(e.target.value)}
                autoFocus
              />
              <textarea
                className="textarea"
                rows={2}
                style={{ padding: '6px 8px', fontSize: 12 }}
                placeholder="Default constraints (optional, 1 per line)"
                value={projConstraints}
                onChange={(e) => setProjConstraints(e.target.value)}
              />
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <div style={{ display: 'flex', gap: 5 }}>
                  {PROJECT_COLORS.map((col) => (
                    <button
                      key={col}
                      type="button"
                      aria-label={`Color ${col}`}
                      onClick={() => setProjColor(col)}
                      style={{
                        width: 16,
                        height: 16,
                        borderRadius: '50%',
                        background: `var(--proj-${col})`,
                        border: projColor === col ? '2px solid var(--ink)' : '1px solid transparent',
                        cursor: 'pointer',
                      }}
                    />
                  ))}
                </div>
                <button type="submit" className="btn btn-primary btn-sm">
                  Add
                </button>
              </div>
            </form>
          )}

          <div style={{ display: 'flex', flexDirection: 'column', gap: 2, marginTop: 4 }}>
            <button
              type="button"
              className={`nav-item ${props.activeProjectId === null ? 'active' : ''}`}
              onClick={() => props.onSelectProject(null)}
            >
              <span className="nav-item-main">
                <span className="proj-dot" style={{ background: 'var(--muted)' }} />
                <span className="nav-item-title">All Councils</span>
              </span>
              <span className="nav-meta">{scopedCouncils.length}</span>
            </button>

            {props.projects.map((p) => {
              const count = scopedCouncils.filter((c) => c.projectId === p.id).length;
              return (
                <div key={p.id} style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
                  <button
                    type="button"
                    className={`nav-item ${props.activeProjectId === p.id ? 'active' : ''}`}
                    onClick={() => props.onSelectProject(p.id)}
                  >
                    <span className="nav-item-main">
                      <span className="proj-dot" style={{ background: `var(--proj-${p.color})` }} />
                      <span className="nav-item-title">{p.name}</span>
                    </span>
                    <span className="nav-meta">{count}</span>
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-icon"
                    style={{ width: 24, height: 24, flexShrink: 0 }}
                    title={`Delete ${p.name}`}
                    onClick={() => {
                      if (window.confirm(`Delete project "${p.name}"? Councils inside will remain unassigned.`)) {
                        void props.onDeleteProject(p.id);
                      }
                    }}
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
              );
            })}
          </div>
        </div>

        <div>
          <div className="sidebar-section-label">
            <span>{showArchived ? 'Archived' : 'Threads'}</span>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              {(archivedCouncils.length > 0 || showArchived) && (
                <button
                  type="button"
                  className="btn btn-ghost"
                  style={{ padding: '1px 6px', fontSize: 11, height: 20 }}
                  onClick={() => setShowArchived((v) => !v)}
                >
                  {showArchived ? `Active (${activeCouncils.length})` : `Archived (${archivedCouncils.length})`}
                </button>
              )}
              <span className="nav-meta">{visibleCouncils.length}</span>
            </div>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 2, marginTop: 4 }}>
            {visibleCouncils.length === 0 ? (
              <div style={{ padding: '8px 10px', fontSize: 12.5, color: 'var(--muted)' }}>
                {showArchived ? 'No archived councils here.' : 'No councils here yet.'}
              </div>
            ) : (
              visibleCouncils.map((c) => {
                const isSelected = props.activeView === 'council' && c.id === props.selectedCouncilId;
                const isArchived = Boolean(c.archived);
                const statusDot =
                  c.status === 'accepted' || c.status === 'ready_to_accept'
                    ? 'var(--ok)'
                    : c.status === 'degraded' || c.status === 'needs_evidence' || c.status === 'needs_preference'
                      ? 'var(--warn)'
                      : 'var(--accent)';
                return (
                  <div key={c.id} style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
                    <button
                      type="button"
                      className={`nav-item ${isSelected ? 'active' : ''}`}
                      onClick={() => props.onSelectCouncil(c.id)}
                    >
                      <span className="nav-item-main">
                        <span className="proj-dot" style={{ background: statusDot }} />
                        <span className="nav-item-title">{c.title}</span>
                      </span>
                      <span className="nav-meta">
                        {c.drafts.length > 0 ? `v${c.drafts.length}` : `R${c.round}`}
                      </span>
                    </button>
                    {props.onToggleArchive && (
                      <button
                        type="button"
                        className="btn btn-ghost btn-icon"
                        style={{ width: 24, height: 24, flexShrink: 0 }}
                        disabled={Boolean(props.archivingIds?.[c.id])}
                        title={isArchived ? `Unarchive ${c.title}` : `Archive ${c.title}`}
                        aria-label={isArchived ? `Unarchive ${c.title}` : `Archive ${c.title}`}
                        onClick={() => void props.onToggleArchive?.(c.id, !isArchived)}
                      >
                        {isArchived ? <ArchiveRestore size={12} /> : <Archive size={12} />}
                      </button>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </div>
      </div>

      <div className="sidebar-footer">
        {powerUserMode && (
          <button
            type="button"
            className={`nav-item ${props.activeView === 'analytics' ? 'active' : ''}`}
            onClick={props.onOpenAnalytics}
          >
            <span className="nav-item-main">
              <BarChart3 size={14} />
              <span>Model Leaderboard</span>
            </span>
          </button>
        )}

        <button
          type="button"
          className={`nav-item ${props.activeView === 'settings' ? 'active' : ''}`}
          onClick={props.onOpenSettings}
        >
          <span className="nav-item-main">
            <Settings size={14} />
            <span>{powerUserMode ? 'Settings & Diagnostics' : 'Settings'}</span>
          </span>
        </button>

        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '2px 6px' }}>
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: 12, fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {props.userEmail}
            </div>
            {powerUserMode && (
              <div style={{ fontSize: 11, color: 'var(--muted)', display: 'flex', alignItems: 'center', gap: 5 }}>
                <span className="proj-dot" style={{ width: 6, height: 6, background: props.runnerOnline ? 'var(--ok)' : 'var(--muted)' }} />
                {props.runnerOnline ? 'Local Runner online' : 'Cloud Ready'}
              </div>
            )}
          </div>
          <div style={{ display: 'flex', gap: 2 }}>
            {props.isAdmin && props.onOpenAccess && (
              <button type="button" className="btn btn-ghost btn-icon" title="People & Workspace Access" onClick={props.onOpenAccess}>
                <Users size={14} />
              </button>
            )}
            <button type="button" className="btn btn-ghost btn-icon" title="Toggle Light/Dark theme" onClick={props.onToggleTheme}>
              {props.theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />}
            </button>
            <button type="button" className="btn btn-ghost btn-icon" title="Sign out" onClick={props.onSignOut}>
              <LogOut size={14} />
            </button>
          </div>
        </div>
      </div>
    </aside>
  );
}
