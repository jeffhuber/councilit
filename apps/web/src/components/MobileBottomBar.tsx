import React from 'react';
import { Check, Download, MessageSquare, PanelRight, Plus } from 'lucide-react';

export interface MobileBottomBarProps {
  activeView: 'composer' | 'council' | 'analytics' | 'settings';
  hasActiveCouncil: boolean;
  canAccept?: boolean;
  hasInspector?: boolean;
  onOpenThreads: () => void;
  onNewCouncil: () => void;
  onOpenInspector?: () => void;
  onOpenExport?: () => void;
  onAccept?: () => void;
}

export function MobileBottomBar({
  activeView,
  hasActiveCouncil,
  canAccept = false,
  hasInspector = false,
  onOpenThreads,
  onNewCouncil,
  onOpenInspector,
  onOpenExport,
  onAccept,
}: MobileBottomBarProps) {
  const showDetails = Boolean(hasActiveCouncil && hasInspector && onOpenInspector);
  const showAccept = Boolean(hasActiveCouncil && canAccept && onAccept);
  const showExport = Boolean(!showAccept && hasActiveCouncil && onOpenExport);

  return (
    <nav className="mobile-bottom-bar no-print" aria-label="Mobile actions">
      <button type="button" className="mobile-bottom-bar-btn" onClick={onOpenThreads}>
        <MessageSquare size={18} aria-hidden="true" />
        <span>Threads</span>
      </button>
      <button
        type="button"
        className={`mobile-bottom-bar-btn${activeView === 'composer' ? ' active' : ''}`}
        aria-current={activeView === 'composer' ? 'page' : undefined}
        onClick={onNewCouncil}
      >
        <Plus size={18} aria-hidden="true" />
        <span>New</span>
      </button>
      {showDetails ? (
        <button type="button" className="mobile-bottom-bar-btn" onClick={onOpenInspector}>
          <PanelRight size={18} aria-hidden="true" />
          <span>Details</span>
        </button>
      ) : null}
      {showAccept ? (
        <button type="button" className="mobile-bottom-bar-btn primary" onClick={onAccept}>
          <Check size={18} aria-hidden="true" />
          <span>Accept</span>
        </button>
      ) : null}
      {showExport ? (
        <button type="button" className="mobile-bottom-bar-btn" onClick={onOpenExport}>
          <Download size={18} aria-hidden="true" />
          <span>Export</span>
        </button>
      ) : null}
    </nav>
  );
}
