import React from 'react';
import type { Council } from '@councilit/shared';
import { Check } from 'lucide-react';

const STAGES = [
  { key: 'brief', label: 'Brief' },
  { key: 'blind', label: 'Blind R1' },
  { key: 'synth', label: 'Synthesis' },
  { key: 'critique', label: 'Critique' },
  { key: 'verdict', label: 'Verdict' },
] as const;

function getStageIndex(council: Council): number {
  switch (council.status) {
    case 'briefed':
      return 0;
    case 'round1_blind':
      return 1;
    case 'synthesizing':
      return 2;
    case 'critiquing':
    case 'revising':
      return 3;
    case 'ready_to_accept':
    case 'needs_evidence':
    case 'needs_preference':
    case 'degraded':
    case 'accepted':
    case 'killed':
      return 4;
    default:
      return 1;
  }
}

export function PhaseStepper({ council }: { council: Council }) {
  const activeIdx = getStageIndex(council);
  const allComplete = council.status === 'accepted';
  return (
    <div className="phase-stepper" aria-label="Council deliberation progress">
      {STAGES.map((stage, idx) => {
        const done = allComplete || idx < activeIdx;
        const active = !allComplete && idx === activeIdx;
        return (
          <React.Fragment key={stage.key}>
            <div className={`phase-step ${done ? 'done' : active ? 'active' : ''}`}>
              {done ? <Check size={12} /> : <span className="phase-dot" />}
              <span>{stage.label}</span>
            </div>
            {idx < STAGES.length - 1 && <div className="phase-line" />}
          </React.Fragment>
        );
      })}
    </div>
  );
}
