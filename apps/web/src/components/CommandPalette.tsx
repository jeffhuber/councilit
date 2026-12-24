import React, { useEffect, useState } from 'react';
import type { Council, Project } from '@councilit/shared';
import { BarChart3, Folder, MessageSquare, Moon, Plus, Search, Settings, Sun } from 'lucide-react';

interface Props {
  open: boolean;
  onClose: () => void;
  councils: Council[];
  projects: Project[];
  theme: 'light' | 'dark';
  onSelectCouncil: (id: string) => void;
  onSelectProject: (id: string | null) => void;
  onNewCouncil: () => void;
  onOpenAnalytics: () => void;
  onOpenSettings: () => void;
  onToggleTheme: () => void;
}

interface PaletteItem {
  id: string;
  label: string;
  meta: string;
  icon: React.ReactNode;
  run: () => void;
}

export function CommandPalette(props: Props) {
  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState(0);

  useEffect(() => {
    if (props.open) {
      setQuery('');
      setCursor(0);
    }
  }, [props.open]);

  if (!props.open) return null;

  const q = query.trim().toLowerCase();
  const items: PaletteItem[] = [
    {
      id: 'act-new',
      label: 'Start a New Council',
      meta: 'Composer',
      icon: <Plus size={14} />,
      run: () => { props.onNewCouncil(); props.onClose(); },
    },
    {
      id: 'act-analytics',
      label: 'Open Model Leaderboard & Analytics',
      meta: 'View',
      icon: <BarChart3 size={14} />,
      run: () => { props.onOpenAnalytics(); props.onClose(); },
    },
    {
      id: 'act-settings',
      label: 'Settings & Diagnostics',
      meta: 'Configuration',
      icon: <Settings size={14} />,
      run: () => { props.onOpenSettings(); props.onClose(); },
    },
    {
      id: 'act-theme',
      label: `Switch to ${props.theme === 'dark' ? 'Alabaster Light' : 'Obsidian Dark'} Theme`,
      meta: 'Appearance',
      icon: props.theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />,
      run: () => { props.onToggleTheme(); props.onClose(); },
    },
    ...props.projects.map((p) => ({
      id: `prj-${p.id}`,
      label: p.name,
      meta: 'Project',
      icon: <Folder size={14} />,
      run: () => { props.onSelectProject(p.id); props.onClose(); },
    })),
    ...props.councils.map((c) => ({
      id: `c-${c.id}`,
      label: c.title,
      meta: `${c.id} · ${c.status}${c.archived ? ' · archived' : ''}`,
      icon: <MessageSquare size={14} />,
      run: () => { props.onSelectCouncil(c.id); props.onClose(); },
    })),
  ].filter((item) => !q || item.label.toLowerCase().includes(q) || item.meta.toLowerCase().includes(q));

  const boundedCursor = Math.min(cursor, Math.max(0, items.length - 1));

  return (
    <div className="modal-backdrop" onClick={props.onClose}>
      <div className="cmdk-box" onClick={(e) => e.stopPropagation()}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '12px 14px', borderBottom: '1px solid var(--border)' }}>
          <Search size={16} style={{ color: 'var(--muted)' }} />
          <input
            autoFocus
            value={query}
            onChange={(e) => { setQuery(e.target.value); setCursor(0); }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') props.onClose();
              if (e.key === 'ArrowDown') { e.preventDefault(); setCursor((c) => Math.min(items.length - 1, c + 1)); }
              if (e.key === 'ArrowUp') { e.preventDefault(); setCursor((c) => Math.max(0, c - 1)); }
              if (e.key === 'Enter' && items[boundedCursor]) { e.preventDefault(); items[boundedCursor].run(); }
            }}
            placeholder="Search councils, projects, or actions..."
            style={{ flex: 1, border: 'none', background: 'transparent', font: 'inherit', fontSize: 14, color: 'var(--ink)', outline: 'none' }}
          />
          <span className="pill" style={{ fontSize: 10.5 }}>ESC</span>
        </div>
        <div style={{ maxHeight: 340, overflowY: 'auto', padding: 6 }}>
          {items.length === 0 ? (
            <div style={{ padding: 18, textAlign: 'center', fontSize: 13, color: 'var(--muted)' }}>
              No matching councils or commands.
            </div>
          ) : (
            items.map((item, idx) => (
              <button
                key={item.id}
                type="button"
                className={`nav-item ${idx === boundedCursor ? 'active' : ''}`}
                onMouseEnter={() => setCursor(idx)}
                onClick={item.run}
              >
                <span className="nav-item-main">
                  <span style={{ color: 'var(--muted)', display: 'flex' }}>{item.icon}</span>
                  <span className="nav-item-title">{item.label}</span>
                </span>
                <span className="nav-meta">{item.meta}</span>
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
