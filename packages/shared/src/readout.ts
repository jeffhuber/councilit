import type { AssuranceLevel, Council } from './types.js';
import { getAssuranceSummary, getCouncilSpentUsd } from './protocol.js';

export type ReadoutMode = 'executive' | 'dossier';

export interface ReadoutOptions {
  mode?: ReadoutMode;
  projectName?: string | null;
  generatedAt?: string;
}

export interface CouncilReadout {
  filenameSlug: string;
  mode: ReadoutMode;
  title: string;
  markdown: string;
}

const STATUS_LABELS: Record<Council['status'], string> = {
  briefed: 'Briefed',
  round1_blind: 'Blind Round 1 (Sealed)',
  synthesizing: 'Synthesizing Draft',
  critiquing: 'Peer Critique',
  revising: 'Chair Revising',
  ready_to_accept: 'Ready to Accept',
  needs_evidence: 'Needs Evidence',
  needs_preference: 'Needs Owner Preference',
  degraded: 'Degraded Quorum',
  accepted: 'Accepted',
  killed: 'Closed',
};

const ASSURANCE_LABELS: Record<AssuranceLevel, string> = {
  verified_council: 'Verified Council (>= 2 verified vendors)',
  hybrid_council: 'Hybrid Council (>= 2 verified vendors + external/unverified input)',
  externally_deliberated_chair_reviewed: 'Externally Deliberated, Chair-Reviewed (unverified quorum)',
  advisory_insufficient_quorum: 'Advisory (Insufficient Verified Quorum)',
};

function sanitizeSlug(raw: string): string {
  const clean = raw.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
  return clean || 'council';
}

export function buildCouncilReadout(council: Council, options: ReadoutOptions = {}): CouncilReadout {
  const mode: ReadoutMode = options.mode === 'dossier' ? 'dossier' : 'executive';
  const latestDraft = council.drafts[council.drafts.length - 1] ?? null;
  const draftSuperseded = Boolean(latestDraft && latestDraft.briefRevision < council.briefRevision);
  const generatedAt = options.generatedAt ?? council.updatedAt;
  const spentUsd = getCouncilSpentUsd(council);
  const assurance = getAssuranceSummary(council);
  const vendors = [...new Set(council.seats.map((s) => s.vendor))].sort();
  const hasActiveSealed = council.status === 'round1_blind' || council.contributions.some((c) => c.sealed && !c.stale);
  const sealedFindingIds = new Set(
    council.contributions.filter((c) => c.sealed).flatMap((c) => c.findings.map((f) => f.id)),
  );
  const visibleFindings = hasActiveSealed ? [] : council.findings.filter((f) => !sealedFindingIds.has(f.id));

  const lines: string[] = [
    `# ${council.title}`,
    '',
    `> **Council It ${mode === 'dossier' ? 'Full Dossier' : 'Executive Brief'}**`,
    '',
    '| Field | Value |',
    '| :--- | :--- |',
    `| Council ID | \`${council.id}\` |`,
    `| Workspace | ${council.workspaceId}${options.projectName ? ` / ${options.projectName}` : ''} |`,
    `| Status | ${STATUS_LABELS[council.status] ?? council.status} |`,
    `| Assurance | ${ASSURANCE_LABELS[assurance.assuranceLevel]} (${assurance.verifiedVendorCount} verified vendors${assurance.unverifiedContributionCount > 0 ? `, ${assurance.unverifiedContributionCount} unverified/relayed` : ''}) |`,
    `| Draft | ${
      latestDraft
        ? `v${latestDraft.version} (\`${latestDraft.draftHash}\`)${draftSuperseded ? ` — superseded by brief rev ${council.briefRevision}` : ''}`
        : 'Pending synthesis'
    } |`,
    `| Brief Revision | rev ${council.briefRevision} (Round ${council.round}/${council.maxRounds}) |`,
    `| Participating Vendors | ${vendors.join(', ')} |`,
    ...(council.allowPaidCloudSeats || spentUsd > 0 ? [`| Cloud Spend | $${spentUsd.toFixed(4)} / $${council.budgetCapUsd.toFixed(2)} cap |`] : []),
    `| Updated | ${generatedAt} |`,
    '',
    '## Problem Statement',
    '',
    council.problem.trim(),
    '',
  ];

  if (council.constraints.length > 0) {
    lines.push('## Locked Constraints', '', ...council.constraints.map((c) => `- ${c}`), '');
  }

  if (council.attachments && council.attachments.length > 0) {
    lines.push(
      '## Attached Evidence',
      '',
      ...council.attachments.map(
        (a, idx) =>
          `- **#${idx + 1} ${a.filename}** (\`${a.mimeType}\`, ${(a.sizeBytes / 1024).toFixed(1)} KB${a.exifStripped ? ', EXIF stripped' : ''})`,
      ),
      '',
    );
  }

  lines.push(
    latestDraft
      ? `## Decision Memo (Draft v${latestDraft.version}${draftSuperseded ? ` — Superseded, Brief Rev ${latestDraft.briefRevision}` : ''})`
      : '## Decision Memo',
    '',
  );
  if (latestDraft) {
    if (draftSuperseded) {
      lines.push(`> **Notice:** This draft was synthesized for brief rev ${latestDraft.briefRevision}; current brief is rev ${council.briefRevision}.`, '');
    }
    lines.push(latestDraft.markdown.trim(), '', '## What Could Change the Decision', '', latestDraft.whatCouldChange.trim(), '');
  } else {
    lines.push('_Deliberation is in progress — no Chair synthesis draft has been published yet._', '');
  }

  if (visibleFindings.length > 0) {
    lines.push('## Dispositions Ledger (P0-P2)', '');
    for (const f of visibleFindings) {
      lines.push(`- **[${f.severity} · ${f.status.toUpperCase()}]** ${f.summary} _(by ${f.seatId} / ${f.vendor})_`, `  - Evidence: ${f.evidence}`);
      if (f.dispositionReason) lines.push(`  - Disposition: ${f.dispositionReason}`);
    }
    lines.push('');
  }

  if (council.accepted) {
    lines.push(
      '## Acceptance Record',
      '',
      `- **Draft Approved:** v${council.accepted.draftVersion} (\`${council.accepted.draftHash}\`)`,
      `- **Accepted By:** ${council.accepted.ownerId}`,
      `- **Accepted At:** ${council.accepted.acceptedAt}`,
      '- **Scope:** `text_only_no_external_action` (approves exact text only; does not authorize spending, sending, booking, or merging).',
      '',
    );
  }

  if (mode === 'dossier') {
    const proposals = council.contributions.filter((c) => c.kind === 'proposal' && !c.stale);
    lines.push('## Independent Round 1 Proposals', '');
    if (proposals.length === 0) {
      lines.push('_No active Round 1 proposals recorded yet._', '');
    } else {
      for (const p of proposals) {
        if (p.sealed) {
          lines.push(
            `### ${council.anonMap[p.seatId] ?? 'Sealed Proposal'} (Sealed)`,
            '',
            '_Proposal content is server-sealed while Blind Round 1 is active._',
            '',
          );
        } else {
          const safeClaimed = p.externalMetadata?.claimedParticipant && !p.externalMetadata.claimedParticipant.includes('@')
            ? p.externalMetadata.claimedParticipant
            : undefined;
          const provTag =
            p.provenance === 'relayed_by_orchestrator'
              ? ` [Relayed · Non-Quorum${safeClaimed ? ` · claimed: ${safeClaimed}` : ''}]`
              : p.vendorVerified === false
                ? ' [Unverified · Non-Quorum]'
                : '';
          lines.push(`### ${p.seatId} (${p.vendor} / ${p.modelId})${provTag}`, '', `**Takeaway:** ${p.summary}`, '', p.body.trim(), '');
        }
      }
    }

    if (council.drafts.length > 1) {
      lines.push('## Draft Revision History', '', ...council.drafts.map((d) => `- **v${d.version}** (\`${d.draftHash}\`, rev ${d.briefRevision}, ${d.createdAt}): ${d.versionNote}`), '');
    }

    const visibleTrace = council.handoffTrace.filter(
      (t) => !t.detail.startsWith('hosted_claim:') && !t.detail.startsWith('hosted_release:'),
    );
    if (hasActiveSealed) {
      lines.push('## Protocol Audit Trace', '', '_Protocol audit trace is withheld while Blind Round 1 is sealed._', '');
    } else if (visibleTrace.length > 0) {
      lines.push('## Protocol Audit Trace', '', ...visibleTrace.map((t) => `- \`${t.createdAt}\` · R${t.round} · **${t.seatId}** (${t.stage}): ${t.detail}`), '');
    }
  }

  return {
    filenameSlug: `${sanitizeSlug(council.id)}-${mode}`,
    mode,
    title: council.title,
    markdown: `${lines.join('\n').trim()}\n`,
  };
}
