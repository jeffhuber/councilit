import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type Express, type Request, type Response } from 'express';

export const HUB_VERSION = (() => {
  try {
    const pkg = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8')) as { version?: unknown };
    if (typeof pkg.version === 'string' && pkg.version.trim()) return pkg.version.trim();
  } catch { /* fallback below */ }
  return '0.4.0';
})();
import {
  acceptDraft,
  askOwner,
  buildEvidenceManifest,
  closeBlindRound,
  computeCouncilDelta,
  createCouncil,
  DEFAULT_HOSTED_CLOUD_BUDGET_CAP_USD,
  ExternalContributionMetadataSchema,
  formatDecisionMemoryContext,
  getAssuranceSummary,
  getOllamaModelFamily,
  getVisibleViewForSeat,
  isAssignmentCurrentlyActive,
  isConcreteOllamaFamily,
  isSeatVendorVerified,
  launchBriefedCouncil,
  MAX_ATTACHMENTS_PER_COUNCIL,
  MAX_COUNCIL_ATTACHMENTS_BYTES,
  MAX_HOSTED_CLOUD_BUDGET_CAP_USD,
  normalizeVendor,
  openThoroughCritiqueRound,
  proposeDraft,
  ProtocolError,
  recallDecisionMemory,
  recordOrchestratorHandoff,
  recoverChairAssignment,
  recoverFailedProposers,
  retireExpiredAssignments,
  scanSensitiveData,
  sha256,
  steerCouncil,
  submitContribution,
  WorkspaceIdSchema,
  type Council,
  type CouncilAttachment,
  type CreateCouncilInput,
  type DispositionInput,
  type ExternalContributionMetadata,
  type FindingInput,
  type HostedProviderSource,
  type ModelVendor,
  type WorkspaceId,
} from '@councilit/shared';
import { isTruncatedPdfText, isVisionImageMime, prepareAttachmentUpload, type StoredAttachmentFile } from './attachments.js';
import { addEvidenceBatchToCouncil, cloneUnrestrictedEvidenceFromParent, removeEvidenceFromCouncil } from './routes/evidence.js';
import type { AuthContext, HubAuthService } from './auth.js';
import {
  assessChairReadiness,
  buildChairSeatForSelector,
  buildCouncilCompletionContract,
  buildDecisionRef,
  resolveAutonomousPanelAndChair,
  type AutonomousPanelPreset,
  type ResolvedPanelPreset,
} from './byoo.js';
import { applyProjectDefaults, type ChairTokenReadiness, type CouncilStore } from './store.js';
import type { RunnerStatus, WakeDispatcher } from './wakes.js';

export const SEP3415_CATALOG = [
  {
    type: 'council.round_opened',
    description: 'Fired when a blind Round 1 or critique round opens for assigned seats.',
  },
  {
    type: 'council.steered',
    description: 'Fired when the owner updates constraints and increments brief_revision.',
  },
  {
    type: 'council.draft_ready',
    description: 'Fired when the Chair publishes a new synthesis draft version.',
  },
  {
    type: 'council.closed',
    description: 'Fired when the owner accepts a draft or closes the council.',
  },
];

const MCP_TOOLS = [
  {
    name: 'council_capabilities',
    title: 'Discover Workspace Capabilities',
    description: 'Read-only discovery of available autonomous panels, online runner CLIs/Ollama models, configured hosted cloud providers, and Chair options for this workspace.',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceId: {
          type: 'string',
          pattern: '^[a-z0-9](?:[a-z0-9]|_[a-z0-9])*$',
          maxLength: 32,
          description: 'Optional target workspace slug (global admin only; defaults to authenticated workspace).',
        },
        chairSeatId: {
          type: 'string',
          description: 'Optional external Chair seat ID to inspect token readiness for (e.g. devin-council-bot).',
        },
      },
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      openWorldHint: false,
      destructiveHint: false,
      idempotentHint: true,
    },
  },
  {
    name: 'council_inbox',
    title: 'List Active Councils & Portable Human Inbox',
    description: 'List active councils, pending assignments, open owner questions, blockers, and canonical War Room URLs.',
    inputSchema: {
      type: 'object',
      properties: {
        include_archived: { type: 'boolean', description: 'Include archived councils (default false).' },
        needs_attention_only: { type: 'boolean', description: 'Return only councils needing owner action or blocked on Chair auth/leases.' },
      },
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      openWorldHint: false,
      destructiveHint: false,
      idempotentHint: true,
    },
  },
  {
    name: 'council_read',
    title: 'Read Council Brief & Delta',
    description:
      'Briefs-first read: returns pinned brief, active assignment, latest draft, and compact 1-line delta summaries since your cursor. Peer posts are tagged untrusted_peer_data.',
    inputSchema: {
      type: 'object',
      properties: {
        council_id: { type: 'string', description: 'Unique council ID (e.g. CI-PILOT-SUV).' },
        since_cursor: { type: 'number', description: 'Optional cursor number to fetch only newer items.' },
      },
      required: ['council_id'],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      openWorldHint: false,
      destructiveHint: false,
      idempotentHint: true,
    },
  },
  {
    name: 'council_open',
    title: 'Open Specific Contributions',
    description: 'Fetch full bodies of specific visible contribution IDs on demand.',
    inputSchema: {
      type: 'object',
      properties: {
        council_id: { type: 'string', description: 'Unique council ID.' },
        contribution_ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'List of visible contribution IDs to fetch in full.',
        },
      },
      required: ['council_id', 'contribution_ids'],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      openWorldHint: false,
      destructiveHint: false,
      idempotentHint: true,
    },
  },
  {
    name: 'council_wait',
    title: 'Wait for New Council Events',
    description: 'Cursor-aware long-poll returning as soon as new visible events arrive (max 50s for ChatGPT compatibility).',
    inputSchema: {
      type: 'object',
      properties: {
        council_id: { type: 'string', description: 'Unique council ID.' },
        since_cursor: { type: 'number', description: 'Cursor to wait after.' },
        timeout_seconds: { type: 'number', maximum: 50, description: 'Maximum seconds to wait (1 to 50).' },
      },
      required: ['council_id'],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      openWorldHint: false,
      destructiveHint: false,
      idempotentHint: true,
    },
  },
  {
    name: 'council_post',
    title: 'Post Proposal, Critique, or Sign-Off',
    description: 'Submit an attributed proposal, P0/P1/P2 critique, sign_off, or answer bound to expected_brief_revision.',
    inputSchema: {
      type: 'object',
      properties: {
        council_id: { type: 'string', description: 'Unique council ID.' },
        assignment_id: {
          type: 'string',
          description:
            'Active assignment ID to bind this submission to. Recommended for all turns; required when targeting a specific turn or alongside/instead of expected_draft_hash when critiquing, signing off, or attaching findings on an existing draft.',
        },
        expected_brief_revision: { type: 'number', description: 'Current brief_revision this submission targets.' },
        expected_draft_hash: {
          type: 'string',
          description:
            'Current latest draft_hash. Required (unless assignment_id is supplied) on multi-draft councils for critique/sign_off, required (unless assignment_id is supplied) when attaching findings to an existing draft via answer, and required on verified answers upgrading a degraded draft.',
        },
        kind: { type: 'string', enum: ['proposal', 'critique', 'sign_off', 'answer'], description: 'Contribution type (required unless external_entries is supplied).' },
        summary: { type: 'string', description: 'Concise 1-line summary of the submission (required unless external_entries is supplied).' },
        body: { type: 'string', description: 'Full markdown body of the proposal, critique, or answer (required unless external_entries is supplied).' },
        provenance: {
          type: 'string',
          enum: ['relayed_by_orchestrator', 'unverified_direct'],
          description: 'Optional non-quorum provenance when relaying externally gathered deliberation (never counts toward verified vendor quorum).',
        },
        external_metadata: {
          type: 'object',
          description: 'Optional provenance metadata (sourceOrchestrator, sourceHarness, claimedParticipant, claimedModel, observedModel, originalTimestamp, sourceRef).',
        },
        external_entries: {
          type: 'array',
          maxItems: 12,
          description: 'Optional batch of externally gathered proposals/critiques/answers relayed by an authorized owner/orchestrator (always vendorVerified=false, non-quorum).',
          items: {
            type: 'object',
            properties: {
              kind: { type: 'string', enum: ['proposal', 'critique', 'answer'] },
              summary: { type: 'string' },
              body: { type: 'string' },
              findings: { type: 'array' },
              external_metadata: { type: 'object' },
            },
            required: ['kind', 'summary', 'body'],
            additionalProperties: false,
          },
        },
        acknowledgment_hash: {
          type: 'string',
          description: 'Exact SHA-256 acknowledgmentHash returned by a prior SENSITIVE_DATA_DETECTED error when intentionally relaying external text containing credentials/PII.',
        },
        artifact_html: {
          type: 'string',
          description: 'Optional self-contained zero-JS HTML5+CSS3+SVG interactive prototype (for ui_design councils).',
        },
        findings: {
          type: 'array',
          description: 'Structured P0/P1/P2 findings for critiques.',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              severity: { type: 'string', enum: ['P0', 'P1', 'P2'] },
              summary: { type: 'string' },
              evidence: { type: 'string' },
              proposedFix: { type: 'string' },
              citedUrls: { type: 'array', items: { type: 'string' } },
            },
            required: ['severity', 'summary', 'evidence', 'proposedFix'],
            additionalProperties: false,
          },
        },
      },
      required: ['council_id', 'expected_brief_revision'],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      openWorldHint: false,
      destructiveHint: false,
      idempotentHint: false,
    },
  },
  {
    name: 'council_propose_draft',
    title: 'Publish Synthesis Draft (Chair)',
    description:
      'Chair-only single-writer update of the living synthesis draft, enforcing Quorate anti-whitewashing disposition rules. Subsequent drafts on the same brief_revision require assignment_id or expected_draft_hash; refreshed or recovered chair leases require assignment_id.',
    inputSchema: {
      type: 'object',
      properties: {
        council_id: { type: 'string', description: 'Unique council ID.' },
        assignment_id: {
          type: 'string',
          description:
            'Active chair assignment ID to bind this draft to. Required whenever multiple chair leases exist for the same brief_revision and draft (e.g., after lease refresh or synthesis recovery), and required alongside or instead of expected_draft_hash on subsequent drafts within the same brief_revision.',
        },
        expected_brief_revision: { type: 'number', description: 'Current brief_revision.' },
        expected_draft_hash: {
          type: ['string', 'null'],
          description:
            'Current latest draft hash (or null before v1). Required (unless assignment_id is supplied) for subsequent drafts within the same brief_revision.',
        },
        markdown: { type: 'string', description: 'Complete updated living synthesis markdown.' },
        artifact_html: {
          type: 'string',
          description: 'Optional self-contained zero-JS HTML5+CSS3+SVG interactive prototype (for ui_design councils).',
        },
        what_could_change: { type: 'string', description: 'Explicit falsifiers or what could change this recommendation.' },
        version_note: { type: 'string', description: 'Short changelog for this draft version.' },
        dispositions: {
          type: 'array',
          description: 'Explicit accept/reject disposition for every open P0/P1/P2 finding.',
          items: {
            type: 'object',
            properties: {
              findingId: { type: 'string' },
              decision: { type: 'string', enum: ['accepted', 'rejected'] },
              reason: { type: 'string' },
              preservedSeverity: { type: 'string', enum: ['P0', 'P1', 'P2'] },
            },
            required: ['findingId', 'decision', 'reason'],
            additionalProperties: false,
          },
        },
        gate_outcome_hint: { type: 'string', enum: ['ready_to_accept', 'needs_evidence', 'needs_preference'] },
        open_critique_round: { type: 'boolean' },
      },
      required: ['council_id', 'expected_brief_revision', 'markdown', 'what_could_change', 'version_note'],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      openWorldHint: false,
      destructiveHint: false,
      idempotentHint: false,
    },
  },
  {
    name: 'council_ask_owner',
    title: 'Queue Question for Owner',
    description: 'Add a structured decision, approval, or clarification item to the owner Needs You queue.',
    inputSchema: {
      type: 'object',
      properties: {
        council_id: { type: 'string', description: 'Unique council ID.' },
        question: { type: 'string', description: 'Specific question or decision needed from the owner.' },
        action_type: { type: 'string', enum: ['decision', 'approval', 'clarification', 'external_action_proposal'] },
      },
      required: ['council_id', 'question'],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      openWorldHint: false,
      destructiveHint: false,
      idempotentHint: false,
    },
  },
  {
    name: 'council_start',
    title: 'Start New Council (Owner)',
    description: 'Owner-only front-door tool to convene a new council from any agent app.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Optional custom council ID (no colons).' },
        workspaceId: { type: 'string', pattern: '^[a-z0-9](?:[a-z0-9]|_[a-z0-9])*$', maxLength: 32, description: 'Target workspace slug (default: personal).' },
        projectId: { type: 'string', description: 'Optional workspace-scoped project ID.' },
        title: { type: 'string', description: 'Short council title.' },
        problem: { type: 'string', description: 'Locked problem statement and context.' },
        category: { type: 'string', enum: ['consumer', 'code_review', 'hardware', 'strategy', 'ui_design', 'general'] },
        dataClass: { type: 'string', enum: ['public', 'personal_nonsensitive', 'confidential'] },
        mode: { type: 'string', enum: ['live', 'overnight'] },
        deliberationDepth: { type: 'string', enum: ['quick', 'thorough'] },
        maxRounds: { type: 'number', minimum: 1, maximum: 6 },
        quorumCount: { type: 'number', minimum: 1 },
        budgetCapUsd: { type: 'number', minimum: 0, description: 'Per-council budget cap in USD (default $10, hard max $50 when allowPaidCloudSeats=true).' },
        allowPaidCloudSeats: { type: 'boolean', description: 'Explicit opt-in for hosted cloud API seats (default $10, hard max $50/council cap).' },
        enableWebGrounding: { type: 'boolean', description: 'Opt-in live web search grounding for hosted cloud seats (strictly disabled on confidential councils).' },
        defer_start: { type: 'boolean', description: 'If true, creates the council in briefed state without waking seats so large evidence sets can be uploaded via council_evidence before calling action="launch".' },
        includeDecisionMemory: { type: 'boolean', description: 'Opt-in deterministic recall of prior accepted decisions in this workspace/project attached as read-only decision-memory.txt evidence.' },
        attachments: {
          type: 'array',
          maxItems: 200,
          description: 'Optional multimodal evidence attachments (up to 200 files/council, max 50 MB/file, 250 MB council total; single MCP request <=72 MB): JPEG/PNG/WebP photos (EXIF stripped, up to 3200px), native PDFs (stored & delivered natively without Hub rasterization caps; subject to upstream provider limits), HTML/SVG/MD/TXT/CSS/JSON/CSV/YAML/code. Optional tier ("required"|"supporting") and sourceRef.',
          items: {
            type: 'object',
            properties: {
              filename: { type: 'string' },
              mimeType: { type: 'string' },
              contentBase64: { type: 'string' },
              tier: { type: 'string', enum: ['required', 'supporting'] },
              sourceRef: {
                type: 'object',
                properties: {
                  type: { type: 'string', enum: ['upload', 'url', 'github'] },
                  repo: { type: 'string' },
                  commitSha: { type: 'string' },
                  path: { type: 'string' },
                  url: { type: 'string' },
                },
                required: ['type'],
              },
            },
            required: ['filename', 'mimeType', 'contentBase64'],
          },
        },
        constraints: { type: 'array', items: { type: 'string' } },
        evaluationCriteria: { type: 'array', items: { type: 'string' } },
        acknowledge_sensitive_data: { type: 'boolean', description: 'Set true only after reviewing and explicitly acknowledging sensitive credentials/PII in caller-authored fields (when projectId, attachments, or includeDecisionMemory is set, use acknowledgment_hash instead).' },
        acknowledgment_hash: { type: 'string', description: 'Exact SHA-256 acknowledgmentHash returned by a prior SENSITIVE_DATA_DETECTED error when overriding sensitive data in recalled Decision Memory or project defaults.' },
        panel: {
          type: 'string',
          enum: ['auto', 'runner_cli', 'hosted_cloud', 'offline_ollama', 'manual'],
          description: 'Autonomous panel preset when seats is omitted (default auto: runner_cli -> offline_ollama -> hosted_cloud only if allowPaidCloudSeats=true -> manual fail-closed).',
        },
        chair: {
          type: 'string',
          description: 'Optional Chair selector: auto, hub-chair, runner_cli, ollama, or an explicit seat ID (e.g. devin-council-bot).',
        },
        chairSeatId: { type: 'string', description: 'Chair seat ID (used when providing explicit seats[] or overriding Chair).' },
        idempotency_key: { type: 'string', description: 'Optional idempotency key (<= 120 chars) so retries return the existing council without duplicate dispatch.' },
        orchestrator: { type: 'string', description: 'Optional advisory label of the initiating orchestrator (e.g. t3-code, claude-duet, grok-bot).' },
        parent_council_id: { type: 'string', description: 'Optional prior council ID in the same workspace to inherit its decision summary and unrestricted Evidence Library files without re-uploading.' },
        seats: {
          type: 'array',
          description: 'Optional custom seat configurations.',
          items: {
            type: 'object',
            properties: {
              seatId: { type: 'string' },
              displayName: { type: 'string' },
              vendor: { type: 'string' },
              modelId: { type: 'string' },
              wakeMode: {
                type: 'string',
                enum: [
                  'push_runner',
                  'push_webhook',
                  'push_devin_api',
                  'push_sep3415',
                  'inbox_email',
                  'heartbeat',
                  'byok_api',
                  'manual',
                ],
              },
              role: { type: 'string', enum: ['chair', 'proposer', 'critic', 'verifier'] },
              leaseSeconds: { type: 'number' },
            },
            required: ['seatId', 'displayName', 'vendor', 'wakeMode'],
            additionalProperties: false,
          },
        },
      },
      required: ['title', 'problem'],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      openWorldHint: false,
      destructiveHint: false,
      idempotentHint: false,
    },
  },
  {
    name: 'council_steer',
    title: 'Steer Council Constraints (Owner)',
    description: 'Owner-only live steering: updates constraints, increments brief_revision, resets prior sign-offs, and wakes seats.',
    inputSchema: {
      type: 'object',
      properties: {
        council_id: { type: 'string', description: 'Unique council ID.' },
        message: { type: 'string', description: 'Authoritative constraint update or steering directive.' },
        expected_brief_revision: { type: 'number', description: 'Optional CAS guard: rejects stale steers with STALE_BRIEF_REVISION if brief_revision changed.' },
        target_seat_id: { type: 'string', description: 'Optional specific seat to direct the steer to.' },
        acknowledge_sensitive_data: { type: 'boolean', description: 'Set true only after explicitly acknowledging sensitive credentials/PII.' },
      },
      required: ['council_id', 'message'],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      openWorldHint: false,
      destructiveHint: false,
      idempotentHint: false,
    },
  },
  {
    name: 'council_accept',
    title: 'Accept Draft by Hash (Owner)',
    description: 'Owner-only explicit acceptance bound to an exact draft_hash (approves text only, no external action).',
    inputSchema: {
      type: 'object',
      properties: {
        council_id: { type: 'string', description: 'Unique council ID.' },
        draft_hash: { type: 'string', description: 'Exact draft_hash being approved.' },
      },
      required: ['council_id', 'draft_hash'],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      openWorldHint: false,
      destructiveHint: false,
      idempotentHint: true,
    },
  },
  {
    name: 'council_unseal',
    title: 'Unseal Blind Round 1 (Owner)',
    description: 'Owner-only action to close Blind Round 1 early and advance to Chair synthesis.',
    inputSchema: {
      type: 'object',
      properties: {
        council_id: { type: 'string', description: 'Unique council ID.' },
      },
      required: ['council_id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, openWorldHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'council_recover',
    title: 'Recover Stalled Chair or Failed Proposers (Owner)',
    description: 'Owner-only non-destructive recovery: retries/reassigns the Chair or retries failed Round 1 proposers without incrementing brief_revision, duplicating spend, or discarding sealed proposals.',
    inputSchema: {
      type: 'object',
      properties: {
        council_id: { type: 'string' },
        action: { type: 'string', enum: ['retry_assignment', 'reassign_chair', 'retry_proposers', 'open_critique'] },
        chair: { type: 'string', description: 'Target Chair when action=reassign_chair: hub-chair, runner_cli, ollama, or explicit seat ID.' },
        seat_ids: { type: 'array', items: { type: 'string' }, description: 'Optional subset of failed Round 1 proposer seat IDs to retry when action=retry_proposers (defaults to all failed/timed-out proposers).' },
        expected_brief_revision: { type: 'number' },
        allow_paid_cloud_seats: { type: 'boolean', description: 'Explicit opt-in when switching a non-paid council to hub-chair.' },
        budget_cap_usd: { type: 'number', description: 'Optional positive USD spend cap (<= $50) to set when enabling hub-chair or to raise an existing paid council cap during retry_assignment / retry_proposers / open_critique.' },
      },
      required: ['council_id', 'action'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, openWorldHint: false, destructiveHint: true, idempotentHint: false },
  },
  {
    name: 'council_handoff',
    title: 'Hand Off External Synthesis to Chair (Owner)',
    description: 'Owner-only idempotent transfer of external synthesis, disagreements, and critiques to the authenticated Chair without impersonating the Chair.',
    inputSchema: {
      type: 'object',
      properties: {
        council_id: { type: 'string' },
        expected_brief_revision: { type: 'number' },
        idempotency_key: { type: 'string' },
        preliminary_synthesis: { type: 'string' },
        disagreements: { type: 'array', items: { type: 'string' } },
        external_critiques: { type: 'array', items: { type: 'string' } },
        recommended_next_action: { type: 'string' },
        source_orchestrator: { type: 'string' },
        acknowledgment_hash: { type: 'string', description: 'Exact SHA-256 acknowledgmentHash when intentionally handing off text with sensitive credentials/PII.' },
      },
      required: ['council_id', 'expected_brief_revision', 'idempotency_key', 'preliminary_synthesis'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, openWorldHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'council_evidence',
    title: 'Manage Council Evidence Library',
    description: 'Inspect, incrementally upload (up to 200 files/council, 50 MB/file, 250 MB total, native PDFs & sharp photos), read paginated text extracts (up to 64k chars/chunk), remove (while briefed), or launch a staged council.',
    inputSchema: {
      type: 'object',
      properties: {
        council_id: { type: 'string' },
        action: { type: 'string', enum: ['list', 'add', 'read', 'remove', 'launch'] },
        attachments: {
          type: 'array',
          maxItems: 20,
          description: 'Attachments to add when action="add" (JPEG/PNG/WebP auto-normalized <=3200px + EXIF stripped, native PDF, HTML/SVG/MD/TXT/CSS/JSON/CSV/YAML/code).',
          items: {
            type: 'object',
            properties: {
              filename: { type: 'string' },
              mimeType: { type: 'string' },
              contentBase64: { type: 'string' },
              tier: { type: 'string', enum: ['required', 'supporting'] },
              sourceRef: { type: 'object' },
            },
            required: ['filename', 'mimeType', 'contentBase64'],
          },
        },
        attachment_id: { type: 'string', description: 'Target attachment ID for action="read" or action="remove".' },
        offset: { type: 'number', minimum: 0, description: 'Character offset for paginated action="read" (default 0).' },
        limit: { type: 'number', minimum: 1, maximum: 64000, description: 'Max characters to return for action="read" (default 12000, max 64000).' },
        acknowledgment_hash: { type: 'string', description: 'Exact SHA-256 acknowledgmentHash returned by a prior SENSITIVE_DATA_DETECTED error.' },
      },
      required: ['council_id', 'action'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, openWorldHint: false, destructiveHint: true, idempotentHint: false },
  },
];

// OAuth-issued tokens carry an approver-typed seat name, so (like owner tokens) they need council:vendor_verified to act as a verified seat.
function requiresVendorAttestation(auth: AuthContext): boolean {
  return auth.isOwner || auth.scopes.includes('council:oauth');
}

function canUpgradeUnverifiedSeat(
  council: Council,
  existing: Council['seats'][number],
  auth: AuthContext,
): boolean {
  const existingVendor = normalizeVendor(existing.vendor);
  const authVendor = normalizeVendor(auth.vendor);
  if (auth.isGlobalAdmin || !auth.scopes.includes('council:vendor_verified') || authVendor === 'custom') {
    return false;
  }
  return existingVendor === 'custom' || (existingVendor === authVendor && !isSeatVendorVerified(council, existing));
}

function hasSeatVerifiedData(council: Council, existing: Council['seats'][number]): boolean {
  return (
    isSeatVendorVerified(council, existing) ||
    council.contributions.some((c) => !c.stale && c.seatId === existing.seatId && c.vendorVerified === true) ||
    council.drafts.some((d) => d.chairSeatId === existing.seatId && d.chairVendorVerified === true)
  );
}

function hasUnverifiedSeatCollision(council: Council, auth: AuthContext): boolean {
  if (auth.isGlobalAdmin || !requiresVendorAttestation(auth)) return false;
  const existing = council.seats.find((s) => s.seatId === auth.seatId);
  if (!existing) return false;
  if (canUpgradeUnverifiedSeat(council, existing, auth)) return false;
  if (hasSeatVerifiedData(council, existing) && !auth.scopes.includes('council:vendor_verified')) return true;
  return normalizeVendor(existing.vendor) !== normalizeVendor(auth.vendor);
}

function collisionAliasSeatId(auth: AuthContext): string | null {
  return auth.tokenId ? `oauth_alias:${auth.tokenId}` : null;
}

function aliasMatchesToken(council: Council, seat: Council['seats'][number], auth: AuthContext): boolean {
  const normAuthVendor = normalizeVendor(auth.vendor);
  const attested = auth.scopes.includes('council:vendor_verified') && normAuthVendor !== 'custom';
  if (attested) {
    return normalizeVendor(seat.vendor) === normAuthVendor && isSeatVendorVerified(council, seat);
  }
  return normalizeVendor(seat.vendor) === 'custom' && !isSeatVendorVerified(council, seat);
}

function resolvePostSeat(council: Council, auth: AuthContext): { seatId: string; isCollisionAlias: boolean } {
  if (hasUnverifiedSeatCollision(council, auth)) {
    const aliasId = collisionAliasSeatId(auth);
    if (aliasId) {
      const existingAlias = council.seats.find((s) => s.seatId === aliasId);
      if (existingAlias && !aliasMatchesToken(council, existingAlias, auth)) {
        throw new ProtocolError('VENDOR_MISMATCH', `Cannot bind OAuth token to mismatched seat '${aliasId}'.`);
      }
      return { seatId: aliasId, isCollisionAlias: true };
    }
  }
  return { seatId: auth.seatId, isCollisionAlias: false };
}

export function resolveReadSeat(council: Council, auth: AuthContext): { seatId: string; allowUnseatedObserver: boolean } {
  if (hasUnverifiedSeatCollision(council, auth)) {
    const aliasId = collisionAliasSeatId(auth);
    if (aliasId) {
      const existingAlias = council.seats.find((s) => s.seatId === aliasId);
      if (existingAlias && aliasMatchesToken(council, existingAlias, auth)) {
        return { seatId: aliasId, allowUnseatedObserver: false };
      }
    }
    return { seatId: `observer:${auth.tokenId ?? auth.seatId}`, allowUnseatedObserver: true };
  }
  if (council.seats.some((s) => s.seatId === auth.seatId)) {
    return { seatId: auth.seatId, allowUnseatedObserver: false };
  }
  if (auth.isGlobalAdmin) {
    return { seatId: auth.seatId, allowUnseatedObserver: true };
  }
  if (auth.isOwner) {
    return { seatId: auth.seatId, allowUnseatedObserver: true };
  }
  return { seatId: auth.seatId, allowUnseatedObserver: false };
}

function assertSeatVendorMatches(council: Council, auth: AuthContext, mode: 'read' | 'write' = 'write'): void {
  if (auth.isGlobalAdmin) return;
  const existing = council.seats.find((s) => s.seatId === auth.seatId);
  if (!existing) return;
  const authVendor = normalizeVendor(auth.vendor);
  const existingVendor = normalizeVendor(existing.vendor);
  if (
    mode === 'write' &&
    requiresVendorAttestation(auth) &&
    hasSeatVerifiedData(council, existing) &&
    !auth.scopes.includes('council:vendor_verified')
  ) {
    throw new ProtocolError('VENDOR_MISMATCH', `Unattested OAuth token cannot write as vendor-verified seat '${existing.seatId}'.`);
  }
  if (existingVendor !== authVendor) {
    // Preserve access for legacy non-owner seat tokens issued without an explicit vendor ('custom').
    // contributionVendorVerified / chairVendorVerified still require a non-custom verified vendor match.
    if (!requiresVendorAttestation(auth) && authVendor === 'custom') return;
    // Allow legacy custom seats to transition to an owner-attested vendor.
    if (canUpgradeUnverifiedSeat(council, existing, auth)) return;
    if (mode === 'read' && auth.isOwner) return;
    throw new ProtocolError('VENDOR_MISMATCH', `Authenticated vendor '${authVendor}' does not match seated '${existing.seatId}'.`);
  }
}

function upgradeLegacyCustomSeatWithRollback(council: Council, auth: AuthContext): (() => void) | null {
  if (auth.isGlobalAdmin) return null;
  const existing = council.seats.find((s) => s.seatId === auth.seatId);
  if (!existing) return null;
  if (!canUpgradeUnverifiedSeat(council, existing, auth)) return null;

  const prevVendor = existing.vendor;
  const prevVendorVerified = existing.vendorVerified;
  const metrics = council.seatMetrics[existing.seatId];
  const prevMetricsVendor = metrics?.vendor;
  const pinnedContribs: Council['contributions'] = [];
  const pinnedDrafts: Council['drafts'] = [];

  for (const c of council.contributions) {
    if (c.seatId === existing.seatId && c.vendorVerified === undefined) {
      c.vendorVerified = false;
      pinnedContribs.push(c);
    }
  }
  for (const d of council.drafts) {
    if (d.chairSeatId === existing.seatId && d.chairVendorVerified === undefined) {
      d.chairVendorVerified = false;
      pinnedDrafts.push(d);
    }
  }

  const authVendor = normalizeVendor(auth.vendor);
  existing.vendor = authVendor;
  existing.vendorVerified = true;
  if (metrics) metrics.vendor = authVendor;

  return () => {
    existing.vendor = prevVendor;
    existing.vendorVerified = prevVendorVerified;
    if (metrics && prevMetricsVendor !== undefined) metrics.vendor = prevMetricsVendor;
    for (const c of pinnedContribs) c.vendorVerified = undefined;
    for (const d of pinnedDrafts) d.chairVendorVerified = undefined;
  };
}

function ensureOwnerSeatIfNeeded(
  council: Council,
  auth: AuthContext,
  targetSeatId = auth.seatId,
  isCollisionAlias = false,
  initialCursor = 0,
): (() => void) | null {
  if (!isCollisionAlias) {
    assertSeatVendorMatches(council, auth);
  }
  if (auth.isGlobalAdmin) return null;
  const existing = council.seats.find((s) => s.seatId === targetSeatId);
  if (existing) {
    if (isCollisionAlias) {
      if (!aliasMatchesToken(council, existing, auth)) {
        throw new ProtocolError('VENDOR_MISMATCH', `Cannot bind OAuth token to mismatched seat '${targetSeatId}'.`);
      }
      return null;
    }
    return upgradeLegacyCustomSeatWithRollback(council, auth);
  }
  if (!auth.isOwner) return null;
  if (!targetSeatId || (!isCollisionAlias && targetSeatId.includes(':'))) {
    throw new ProtocolError('INVALID_SEAT_ID', 'Seat ID must be non-empty and must not contain ":".');
  }

  const normAuthVendor = normalizeVendor(auth.vendor);
  const tokenAttestsVendor = auth.scopes.includes('council:vendor_verified') && normAuthVendor !== 'custom';
  const authVendor = isCollisionAlias ? (tokenAttestsVendor ? normAuthVendor : 'custom') : normAuthVendor;
  const nextIdx = Object.keys(council.anonMap).length;
  const letter = String.fromCharCode(65 + (nextIdx % 26));
  council.seats.push({
    seatId: targetSeatId,
    displayName: isCollisionAlias
      ? tokenAttestsVendor
        ? `${auth.seatId} (${authVendor})`
        : `${auth.seatId} (unverified)`
      : targetSeatId,
    vendor: authVendor,
    vendorVerified: tokenAttestsVendor,
    modelId: auth.modelId,
    wakeMode: 'manual',
    role: 'proposer',
    leaseSeconds: 600,
  });
  council.seatCursors[targetSeatId] = initialCursor;
  council.anonMap[targetSeatId] = `Proposal ${letter}`;
  council.seatMetrics[targetSeatId] = {
    councilId: council.id,
    seatId: targetSeatId,
    vendor: authVendor,
    modelId: auth.modelId,
    category: council.category,
    wakeMode: 'manual',
    latencyMs: null,
    costUsd: 0,
    costAcus: 0,
    timedOut: false,
    citationsChecked: 0,
    citationsPassed: 0,
    p0Raised: 0,
    p0Accepted: 0,
    p1Raised: 0,
    p1Accepted: 0,
    soloCatches: 0,
    blindWinner: false,
  };
  return () => {
    council.seats = council.seats.filter((s) => s.seatId !== targetSeatId);
    delete council.seatCursors[targetSeatId];
    delete council.anonMap[targetSeatId];
    delete council.seatMetrics[targetSeatId];
  };
}

export function checkRoomScope(auth: AuthContext, council: Council, mode: 'read' | 'write' | 'post' | 'owner_control' = 'write'): void {
  if (!auth.isGlobalAdmin && auth.seatId.includes(':')) {
    throw new ProtocolError('INVALID_SEAT_ID', 'Authenticated seat ID must not contain ":".');
  }
  if (council.workspaceId !== auth.workspaceId && !auth.isGlobalAdmin) {
    throw new ProtocolError('FORBIDDEN_WORKSPACE', 'Token is not authorized for this workspace.');
  }
  if (auth.councilId && auth.councilId !== council.id) {
    throw new ProtocolError('FORBIDDEN_ROOM', 'Room-scoped token cannot access other councils.');
  }
  if (auth.councilId === null && !auth.isOwner && auth.scopes.includes('council:chair') && council.chairSeatId !== auth.seatId) {
    throw new ProtocolError('FORBIDDEN_ROOM', 'Chair token is restricted to councils it chairs.');
  }
  if (!auth.isOwner && !council.seats.some((s) => s.seatId === auth.seatId)) {
    throw new ProtocolError('FORBIDDEN_SEAT', `Seat '${auth.seatId}' is not seated on council ${council.id}.`);
  }
  if (auth.assignmentId) {
    const bound = council.assignments.find((a) => a.id === auth.assignmentId && a.seatId === auth.seatId);
    const chairDegradedOk = council.status === 'degraded' && auth.scopes.includes('council:chair') && auth.seatId === council.chairSeatId && (bound?.phase === 'synthesizing' || bound?.phase === 'revising');
    if (!bound || (bound.phase !== council.status && !chairDegradedOk) || bound.briefRevision !== council.briefRevision || !isAssignmentCurrentlyActive(council, bound)) {
      throw new ProtocolError('FORBIDDEN_ASSIGNMENT', 'Ephemeral turn token assignment is no longer active.');
    }
  }
  if (mode === 'post' && hasUnverifiedSeatCollision(council, auth) && collisionAliasSeatId(auth)) {
    return;
  }
  if (mode !== 'owner_control') {
    assertSeatVendorMatches(council, auth, mode === 'read' ? 'read' : 'write');
  }
}

export function mountMcpEndpoint(
  app: Express,
  deps: {
    store: CouncilStore;
    auth: HubAuthService;
    wakes: WakeDispatcher;
    publicBaseUrl: string;
    warRoomBaseUrl?: string;
    getWorkspaceCapabilities?: (workspaceId: WorkspaceId) => {
      runner: RunnerStatus;
      hostedProviders: Record<ModelVendor, boolean>;
      hostedProviderSources: Record<ModelVendor, HostedProviderSource>;
      xaiConfigured?: boolean;
      xaiAutoEnabled?: boolean;
      xaiModel?: string;
    };
    onCouncilMutated: (council: Council) => void;
    onHostedCloudTrigger?: (council: Council) => void;
    onAcceptedRubricTrigger?: (council: Council) => void;
    waitForUpdate: (councilId: string, timeoutMs: number) => Promise<void>;
    withCouncilLock?: <T>(councilId: string, fn: () => Promise<T>) => Promise<T>;
    pdfExtractImpl?: (buf: Buffer) => Promise<string>;
    pdfRenderPagesImpl?: (buf: Buffer) => Promise<Buffer[]>;
  },
): void {
  const mcpJsonParser = express.json({ limit: '72mb' });
  const parseMcpJson = (req: Request, res: Response): Promise<boolean> =>
    new Promise((resolve) => {
      if (req.body !== undefined) { resolve(true); return; }
      mcpJsonParser(req, res, (err) => {
        if (!err) { resolve(true); return; }
        const status = typeof (err as { status?: unknown }).status === 'number' ? (err as { status: number }).status : 400;
        res.status(status).json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: err instanceof Error ? err.message : 'Invalid JSON payload' } });
        resolve(false);
      });
    });
  const runLocked = <T>(councilId: string, fn: () => Promise<T>): Promise<T> =>
    deps.withCouncilLock ? deps.withCouncilLock(councilId, fn) : fn();
  const observerCursors = new Map<string, number>();
  const observerCursorKey = (councilId: string, auth: AuthContext): string =>
    `${councilId}:${auth.tokenId ?? auth.seatId}`;
  const setObserverCursor = (key: string, cursor: number): void => {
    if (observerCursors.size >= 2000 && !observerCursors.has(key)) {
      const oldest = observerCursors.keys().next().value;
      if (oldest !== undefined) observerCursors.delete(oldest);
    }
    observerCursors.set(key, cursor);
  };
  const safeDispatchWake = async (event: Parameters<WakeDispatcher['dispatch']>[0]) => {
    try {
      return await deps.wakes.dispatch(event);
    } catch {
      return [];
    }
  };
  const mutateCouncilCas = async <T>(
    councilId: string,
    eventType: string,
    actorSeatId: string | ((council: Council) => string),
    mutate: (council: Council) => T,
    resolveConsumeTokenId?: (value: T) => string | undefined,
  ): Promise<{ council: Council; value: T }> =>
    runLocked(councilId, async () => {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const council = await deps.store.getCouncil(councilId);
        if (!council) throw new ProtocolError('NOT_FOUND', 'Council not found.');
        const prevUpdatedAt = council.updatedAt;
        const prevNextCursor = council.nextCursor;
        if (council.paused && !council.pausedAt) council.pausedAt = prevUpdatedAt;
        const value = mutate(council);
        const resolvedActor = typeof actorSeatId === 'function' ? actorSeatId(council) : actorSeatId;
        const saved = await deps.store.saveCouncilIfUnchanged(
          council,
          prevUpdatedAt,
          prevNextCursor,
          eventType,
          resolvedActor,
          resolveConsumeTokenId?.(value),
        );
        if (saved) {
          deps.onCouncilMutated(council);
          return { council, value };
        }
      }
      throw new ProtocolError('CONCURRENT_MODIFICATION', 'Council was modified concurrently; please retry.');
    });
  // Support GET / DELETE on /mcp cleanly per MCP Streamable HTTP spec
  app.get('/mcp', (_req: Request, res: Response) => {
    res.status(405).setHeader('Allow', 'POST, DELETE').json({ error: 'method_not_allowed', message: 'Use POST /mcp for Streamable HTTP JSON-RPC.' });
  });
  app.delete('/mcp', (_req: Request, res: Response) => {
    res.status(200).json({ ok: true });
  });

  app.post('/mcp', async (req: Request, res: Response) => {
    const authCtx = await deps.auth.authenticateRequest(req);
    if (!authCtx) {
      res
        .status(401)
        .setHeader('WWW-Authenticate', `Bearer resource_metadata="${deps.publicBaseUrl}/.well-known/oauth-protected-resource"`)
        .json({ error: 'unauthorized', message: 'Valid OAuth 2.1 or per-seat Bearer token required.' });
      return;
    }
    if (!(await parseMcpJson(req, res))) return;

    const rpc = req.body ?? {};
    const hasId = rpc.id !== undefined && rpc.id !== null;
    const id = rpc.id ?? null;
    const method = String(rpc.method ?? '');
    const params = (rpc.params ?? {}) as Record<string, unknown>;
    const toolLabel = method === 'tools/call' ? ` tool=${String(params.name ?? '')}` : '';
    console.log(`[mcp] seat=${authCtx.seatId} method=${method}${toolLabel} ua="${String(req.headers['user-agent'] ?? '').slice(0, 60)}"`);

    const incomingSessionId = req.header('mcp-session-id');
    const sessionId = incomingSessionId || (method === 'initialize' ? `ci_sess_${randomUUID().slice(0, 12)}` : undefined);
    if (sessionId) {
      res.setHeader('Mcp-Session-Id', sessionId);
    }

    // MCP Streamable HTTP: JSON-RPC notifications (e.g. notifications/initialized) MUST return 202 Accepted with empty body
    if (!hasId || method.startsWith('notifications/')) {
      res.status(202).end();
      return;
    }

    const acceptHeader = String(req.headers.accept ?? '');
    const wantsSseOnly = acceptHeader.includes('text/event-stream') && !acceptHeader.includes('application/json');
    const sendRpc = (payload: unknown) => {
      if (wantsSseOnly) {
        res.status(200);
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('X-Accel-Buffering', 'no');
        res.end(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
        return;
      }
      res.status(200).json(payload);
    };

    const ok = (result: unknown) => sendRpc({ jsonrpc: '2.0', id, result });
    const fail = (code: number, message: string, data?: unknown) =>
      sendRpc({ jsonrpc: '2.0', id, error: { code, message, data } });

    try {
      if (method === 'ping') {
        ok({});
        return;
      }

      if (method === 'initialize') {
        const clientVersion = typeof params.protocolVersion === 'string' ? params.protocolVersion : '2025-03-26';
        ok({
          protocolVersion: clientVersion,
          serverInfo: { name: 'councilit-hub', version: HUB_VERSION },
          capabilities: {
            tools: { listChanged: false },
            experimental: {
              events: { version: 'SEP-3415', delivery: ['webhook'] },
            },
          },
        });
        return;
      }

      if (method === 'resources/list') {
        ok({ resources: [] });
        return;
      }

      if (method === 'prompts/list') {
        ok({ prompts: [] });
        return;
      }

      if (method === 'tools/list') {
        ok({ tools: MCP_TOOLS });
        return;
      }

      // SEP-3415 MCP Events Extension
      if (method === 'events/list') {
        ok({ events: SEP3415_CATALOG });
        return;
      }

      if (method === 'events/subscribe') {
        if (authCtx.assignmentId) {
          throw new ProtocolError('FORBIDDEN_ASSIGNMENT', 'Ephemeral turn tokens cannot manage event subscriptions.');
        }
        const webhookUrl = String(params.webhook_url ?? '');
        const eventTypes = Array.isArray(params.event_types) ? params.event_types.map(String) : ['*'];
        const rawCouncilId = typeof params.council_id === 'string' ? params.council_id.trim() : '';
        const councilId = rawCouncilId || authCtx.councilId;
        if (authCtx.councilId && councilId !== authCtx.councilId) {
          throw new ProtocolError('FORBIDDEN_ROOM', 'Room-scoped token cannot subscribe to other councils.');
        }
        if (!councilId && !authCtx.isOwner) {
          throw new ProtocolError('FORBIDDEN_ROOM', 'Non-owner tokens must specify an authorized council_id.');
        }
        let targetWorkspaceId = authCtx.workspaceId;
        if (councilId) {
          const targetCouncil = await deps.store.getCouncil(councilId);
          if (!targetCouncil) throw new ProtocolError('NOT_FOUND', 'Council not found.');
          checkRoomScope(authCtx, targetCouncil, authCtx.isOwner ? 'owner_control' : 'write');
          targetWorkspaceId = targetCouncil.workspaceId;
        }
        try {
          await deps.wakes.validateWebhookUrl(webhookUrl);
        } catch {
          fail(-32602, 'webhook_url must be a public https:// URL (http://localhost only on a local dev Hub).');
          return;
        }
        const subSeatId = authCtx.isGlobalAdmin ? 'owner' : authCtx.seatId;
        const sub = {
          id: `sub_${randomUUID().slice(0, 10)}`,
          workspaceId: targetWorkspaceId,
          councilId: councilId ?? null,
          seatId: subSeatId,
          tokenId: authCtx.tokenId ?? null,
          isAdmin: authCtx.isGlobalAdmin,
          eventTypes,
          webhookUrl,
          signingSecret: String(params.signing_secret ?? `whsec_${randomBytes(18).toString('base64url')}`),
          active: true,
          createdAt: new Date().toISOString(),
        };
        await deps.store.saveSubscription(sub);
        ok({ subscription_id: sub.id, signing_secret: sub.signingSecret, event_types: sub.eventTypes });
        return;
      }

      if (method === 'events/unsubscribe') {
        if (authCtx.assignmentId) {
          throw new ProtocolError('FORBIDDEN_ASSIGNMENT', 'Ephemeral turn tokens cannot manage event subscriptions.');
        }
        const subId = String(params.subscription_id ?? '');
        if (!authCtx.isGlobalAdmin) {
          const subs = await deps.store.listSubscriptions(undefined, authCtx.workspaceId);
          const target = subs.find((s) => s.id === subId);
          if (!target) {
            ok({ unsubscribed: false });
            return;
          }
          if (!authCtx.isOwner && target.seatId !== authCtx.seatId) {
            throw new ProtocolError('FORBIDDEN_SEAT', 'Cannot delete another seat subscription.');
          }
          if (target.councilId === null) {
            const isOwnLegacyChairSub =
              authCtx.councilId === null &&
              authCtx.scopes.includes('council:chair') &&
              target.seatId === authCtx.seatId;
            if (!authCtx.isOwner && !isOwnLegacyChairSub) {
              throw new ProtocolError('FORBIDDEN_ROOM', 'Non-owner tokens cannot delete workspace-wide subscriptions.');
            }
          } else {
            const targetCouncil = await deps.store.getCouncil(target.councilId);
            if (targetCouncil) {
              checkRoomScope(authCtx, targetCouncil, authCtx.isOwner ? 'owner_control' : 'write');
            } else if (!authCtx.isOwner) {
              throw new ProtocolError('FORBIDDEN_ROOM', 'Token cannot delete subscription for inaccessible council.');
            }
          }
        }
        const deleted = await deps.store.deleteSubscription(subId, {
          workspaceId: authCtx.workspaceId,
          councilId: authCtx.councilId,
          seatId: authCtx.seatId,
          isOwner: authCtx.isOwner,
          isGlobalAdmin: authCtx.isGlobalAdmin,
        });
        ok({ unsubscribed: deleted });
        return;
      }

      if (method !== 'tools/call') {
        fail(-32601, `Unsupported MCP method '${method}'.`);
        return;
      }

      const toolName = String(params.name ?? '');
      const args = (params.arguments ?? {}) as Record<string, unknown>;

      const toolResult = (payload: unknown) =>
        ok({ content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] });

      if (toolName === 'council_capabilities') {
        if (authCtx.councilId !== null) {
          throw new ProtocolError('FORBIDDEN_ROOM', 'Room-scoped token cannot inspect workspace capabilities.');
        }
        let requestedWs: WorkspaceId | undefined;
        if (args.workspaceId !== undefined) {
          if (typeof args.workspaceId !== 'string' || !args.workspaceId.trim()) {
            throw new ProtocolError('INVALID_WORKSPACE', 'workspaceId must be a valid workspace slug.');
          }
          const parsedWs = WorkspaceIdSchema.safeParse(args.workspaceId.trim());
          if (!parsedWs.success) {
            throw new ProtocolError('INVALID_WORKSPACE', 'workspaceId must be a valid workspace slug.');
          }
          requestedWs = parsedWs.data;
        }
        if (!authCtx.isGlobalAdmin && requestedWs && requestedWs !== authCtx.workspaceId) {
          throw new ProtocolError('FORBIDDEN_WORKSPACE', 'Token cannot inspect capabilities of another workspace.');
        }
        const targetWorkspace = (authCtx.isGlobalAdmin ? (requestedWs ?? authCtx.workspaceId) : authCtx.workspaceId) as WorkspaceId;
        const cap = deps.getWorkspaceCapabilities?.(targetWorkspace) ?? {
          runner: { online: false, version: null, hostname: null, connectedAt: null, capabilities: null },
          hostedProviders: { anthropic: false, openai: false, google: false },
          hostedProviderSources: { anthropic: 'none' as const, openai: 'none' as const, google: 'none' as const },
        };
        const clis = cap.runner.capabilities
          ? {
              claude: Boolean(cap.runner.capabilities.claude),
              agy: Boolean(cap.runner.capabilities.agy),
              codex: Boolean(cap.runner.capabilities.codex),
              ollama: Boolean(cap.runner.capabilities.ollama),
            }
          : { claude: false, agy: false, codex: false, ollama: false };
        const ollamaModels = cap.runner.online && cap.runner.capabilities ? [...cap.runner.capabilities.ollamaModels] : [];
        const distinctOllamaFamilies = [
          ...new Set(ollamaModels.map((m) => getOllamaModelFamily(m)).filter(isConcreteOllamaFamily)),
        ];
        const runnerCliCount = [clis.claude, clis.agy, clis.codex].filter(Boolean).length;
        const hostedCount = Object.values(cap.hostedProviders).filter(Boolean).length + (cap.xaiAutoEnabled ? 1 : 0);
        const runnerCliReady = cap.runner.online && runnerCliCount >= 2;
        const offlineOllamaReady = cap.runner.online && clis.ollama && distinctOllamaFamilies.length >= 2;
        const hostedCloudReady = hostedCount >= 2;
        const availablePanels: Array<'runner_cli' | 'offline_ollama' | 'hosted_cloud' | 'manual'> = [
          ...(runnerCliReady ? (['runner_cli'] as const) : []),
          ...(offlineOllamaReady ? (['offline_ollama'] as const) : []),
          ...(hostedCloudReady ? (['hosted_cloud'] as const) : []),
          'manual',
        ];
        const recommendedPanel = runnerCliReady ? 'runner_cli' : offlineOllamaReady ? 'offline_ollama' : 'manual';
        const hasDevinWebhook = Boolean(deps.wakes.resolveDevinWebhook(targetWorkspace));
        const hasGrokWebhook = deps.wakes.hasGrokWebhook(targetWorkspace);
        const chairOptions: string[] = [
          ...(cap.runner.online && runnerCliCount >= 1 ? ['runner_cli'] : []),
          ...(cap.runner.online && clis.ollama && ollamaModels.length >= 1 ? ['ollama'] : []),
          ...(hostedCount >= 1 ? ['hub-chair'] : []),
          ...(hasDevinWebhook ? ['devin-council-bot'] : []),
          'manual',
        ];
        const authVendor = normalizeVendor(authCtx.vendor);
        const vendorVerified =
          !authCtx.isGlobalAdmin &&
          authVendor !== 'custom' &&
          (!requiresVendorAttestation(authCtx) || authCtx.scopes.includes('council:vendor_verified'));
        const chairTokenHealth: Record<string, ChairTokenReadiness> = {};
        const seatsToProbe = new Set<string>();
        if (hasDevinWebhook) seatsToProbe.add('devin-council-bot');
        if (typeof args.chairSeatId === 'string' && args.chairSeatId.trim() && !args.chairSeatId.includes(':')) {
          seatsToProbe.add(args.chairSeatId.trim());
        }
        for (const sId of seatsToProbe) {
          chairTokenHealth[sId] = await deps.store.getChairTokenReadiness(targetWorkspace, sId);
        }
        toolResult({
          workspaceId: targetWorkspace,
          warRoomBaseUrl: (deps.warRoomBaseUrl ?? deps.publicBaseUrl).replace(/\/+$/, ''),
          authenticatedAs: {
            seatId: authCtx.seatId,
            vendor: authVendor,
            isOwner: authCtx.isOwner,
            vendorVerified,
          },
          runner: {
            online: cap.runner.online,
            clis,
            ollamaModels,
            distinctOllamaFamilies,
          },
          hostedCloud: {
            providers: cap.hostedProviders,
            sources: cap.hostedProviderSources,
            ...(cap.xaiConfigured ? { xaiConfigured: true, xaiAutoEnabled: Boolean(cap.xaiAutoEnabled), xaiModel: cap.xaiModel ?? 'grok-4' } : {}),
            availableCount: hostedCount,
            requiresOptIn: true,
            defaultBudgetCapUsd: DEFAULT_HOSTED_CLOUD_BUDGET_CAP_USD,
            maxBudgetCapUsd: MAX_HOSTED_CLOUD_BUDGET_CAP_USD,
          },
          webhooks: { devin: hasDevinWebhook, grok: hasGrokWebhook },
          chairTokenHealth,
          availablePanels,
          recommendedPanel,
          chairOptions,
        });
        return;
      }

      if (toolName === 'council_inbox') {
        const includeArchived = args.include_archived === true;
        const needsAttentionOnly = args.needs_attention_only === true;
        const warRoomOrigin = (deps.warRoomBaseUrl ?? deps.publicBaseUrl).replace(/\/+$/, '');
        const all = await deps.store.listCouncils(authCtx.workspaceId);
        const capCache = new Map<string, ReturnType<NonNullable<typeof deps.getWorkspaceCapabilities>>>();
        const getRuntimeCaps = (wsId: Council['workspaceId']) => {
          let cap = capCache.get(wsId);
          if (!cap) {
            cap = deps.getWorkspaceCapabilities?.(wsId) ?? {
              runner: { online: false, version: null, hostname: null, connectedAt: null, capabilities: null },
              hostedProviders: { anthropic: false, openai: false, google: false },
              hostedProviderSources: { anthropic: 'none' as const, openai: 'none' as const, google: 'none' as const },
            };
            capCache.set(wsId, cap);
          }
          return { runner: cap.runner, hostedProviders: cap.hostedProviders, xaiConfigured: cap.xaiConfigured, hasDevinWebhook: Boolean(deps.wakes.resolveDevinWebhook(wsId)) };
        };
        const accessible = all.filter((c) => {
          if (!includeArchived && c.archived) return false;
          try {
            checkRoomScope(authCtx, c, 'read');
            return true;
          } catch {
            return false;
          }
        });
        const visible = [];
        for (const c of accessible) {
          const readSeat = resolveReadSeat(c, authCtx);
          const chairSeat = c.seats.find((s) => s.seatId === c.chairSeatId);
          const chairTokenStatus =
            authCtx.isOwner && chairSeat && chairSeat.wakeMode !== 'byok_api' && chairSeat.wakeMode !== 'push_runner'
              ? await deps.store.getChairTokenReadiness(c.workspaceId, c.chairSeatId, {
                  councilId: c.id,
                  requiredVendor: chairSeat.vendorVerified && chairSeat.vendor !== 'custom' ? chairSeat.vendor : null,
                })
              : undefined;
          const completion = buildCouncilCompletionContract({
            council: c,
            warRoomBaseUrl: warRoomOrigin,
            capabilities: getRuntimeCaps(c.workspaceId),
            chairTokenStatus,
            includeChairDiagnostics: authCtx.isOwner,
          });
          const openOwnerQuestions = authCtx.isOwner
            ? c.ownerQueue
                .filter((q) => q.status === 'open')
                .map((q) => ({ id: q.id, seatId: q.seatId, question: q.question, actionType: q.actionType, trustLevel: 'untrusted_peer_data' as const, createdAt: q.createdAt }))
            : [];
          const needsOwnerAction =
            openOwnerQuestions.length > 0 ||
            c.status === 'ready_to_accept' ||
            c.status === 'needs_evidence' ||
            c.status === 'needs_preference' ||
            c.status === 'degraded' ||
            completion.blockerCode !== 'NONE';
          if (needsAttentionOnly && !needsOwnerAction) continue;
          visible.push({
            councilId: c.id,
            title: c.title,
            status: c.status,
            archived: Boolean(c.archived),
            round: c.round,
            briefRevision: c.briefRevision,
            warRoomUrl: completion.warRoomUrl,
            needsOwnerAction,
            ...(authCtx.isOwner ? { openOwnerQuestions } : {}),
            latestDraftHash: completion.latestDraftHash,
            assuranceLevel: completion.assuranceLevel,
            blockerCode: completion.blockerCode,
            blockerDetail: completion.blockerDetail,
            recommendedNextAction: completion.recommendedNextAction,
            decisionRef: completion.decisionRef,
            yourActiveAssignment: readSeat.allowUnseatedObserver
              ? null
              : c.assignments.find((a) => a.seatId === readSeat.seatId && isAssignmentCurrentlyActive(c, a)) ?? null,
          });
        }
        toolResult({ authenticatedAs: authCtx.seatId, councils: visible });
        return;
      }

      if (toolName === 'council_read') {
        const councilId = String(args.council_id ?? '');
        const warRoomOrigin = (deps.warRoomBaseUrl ?? deps.publicBaseUrl).replace(/\/+$/, '');
        const { view, councilSnap } = await runLocked(councilId, async () => {
          for (let attempt = 0; attempt < 3; attempt += 1) {
            const council = await deps.store.getCouncil(councilId);
            if (!council) throw new ProtocolError('NOT_FOUND', 'Council not found.');
            checkRoomScope(authCtx, council, 'read');
            const { seatId: effectiveSeat, allowUnseatedObserver } = resolveReadSeat(council, authCtx);
            const obsKey = observerCursorKey(councilId, authCtx);
            const prevCursor = allowUnseatedObserver
              ? (observerCursors.get(obsKey) ?? 0)
              : (council.seatCursors[effectiveSeat] ?? 0);
            const prevUpdatedAt = council.updatedAt;
            const prevNextCursor = council.nextCursor;
            const explicitSince = typeof args.since_cursor === 'number' ? args.since_cursor : undefined;
            const v = getVisibleViewForSeat(
              council,
              effectiveSeat,
              explicitSince ?? (allowUnseatedObserver ? prevCursor : undefined),
              { allowUnseatedObserver },
            );
            if (allowUnseatedObserver) {
              if (v.newCursor > prevCursor) setObserverCursor(obsKey, v.newCursor);
              return { view: v, councilSnap: council };
            }
            const prevMs = Date.parse(council.updatedAt);
            const readTs = new Date(Number.isFinite(prevMs) ? Math.max(Date.now(), prevMs + 1) : Date.now()).toISOString();
            let markedHandoffRead = false;
            if (effectiveSeat === council.chairSeatId && council.handoffs?.length) {
              for (const h of council.handoffs) {
                if (h.briefRevision === council.briefRevision && h.targetChairSeatId === effectiveSeat && (h.status === 'received' || h.status === 'assigned')) {
                  h.status = 'read';
                  h.readAt = readTs;
                  markedHandoffRead = true;
                }
              }
              if (markedHandoffRead && v.pendingHandoffs) {
                v.pendingHandoffs = v.pendingHandoffs.map((h) =>
                  h.status === 'received' || h.status === 'assigned' ? { ...h, status: 'read', readAt: readTs } : h,
                );
              }
            }
            if (v.newCursor === prevCursor && !markedHandoffRead) return { view: v, councilSnap: council };
            if (council.paused && !council.pausedAt) council.pausedAt = prevUpdatedAt;
            council.updatedAt = readTs;
            const saved = await deps.store.saveCouncilIfUnchanged(council, prevUpdatedAt, prevNextCursor, 'council.read', effectiveSeat);
            if (saved) return { view: v, councilSnap: council };
          }
          throw new ProtocolError('CONCURRENT_MODIFICATION', 'Council was modified concurrently; please retry.');
        });
        const cap = deps.getWorkspaceCapabilities?.(councilSnap.workspaceId) ?? {
          runner: { online: false, version: null, hostname: null, connectedAt: null, capabilities: null },
          hostedProviders: { anthropic: false, openai: false, google: false },
          hostedProviderSources: { anthropic: 'none' as const, openai: 'none' as const, google: 'none' as const },
        };
        const chairSeat = councilSnap.seats.find((s) => s.seatId === councilSnap.chairSeatId);
        const chairTokenStatus =
          authCtx.isOwner && chairSeat && chairSeat.wakeMode !== 'byok_api' && chairSeat.wakeMode !== 'push_runner'
            ? await deps.store.getChairTokenReadiness(councilSnap.workspaceId, councilSnap.chairSeatId, {
                councilId: councilSnap.id,
                requiredVendor: chairSeat.vendorVerified && chairSeat.vendor !== 'custom' ? chairSeat.vendor : null,
              })
            : undefined;
        const completion = buildCouncilCompletionContract({
          council: councilSnap,
          warRoomBaseUrl: warRoomOrigin,
          capabilities: { runner: cap.runner, hostedProviders: cap.hostedProviders, xaiConfigured: cap.xaiConfigured, hasDevinWebhook: Boolean(deps.wakes.resolveDevinWebhook(councilSnap.workspaceId)) },
          chairTokenStatus,
          includeChairDiagnostics: authCtx.isOwner,
        });
        const continuitySummary = `${councilSnap.id} (${councilSnap.status}, rev ${councilSnap.briefRevision}, chair=${councilSnap.chairSeatId}, assurance=${completion.assuranceLevel}, blocker=${completion.blockerCode}): ${completion.recommendedNextAction}`;
        const readSeat = resolveReadSeat(councilSnap, authCtx).seatId;
        const exposeDelta =
          councilSnap.status !== 'briefed' &&
          councilSnap.status !== 'round1_blind' &&
          !(councilSnap.status === 'critiquing' && !authCtx.isGlobalAdmin && readSeat !== councilSnap.chairSeatId);
        toolResult({ ...view, completion, continuitySummary, ...(exposeDelta ? { councilDelta: computeCouncilDelta(councilSnap, { includePeerSummaries: false }) } : {}) });
        return;
      }

      if (toolName === 'council_open') {
        const council = await deps.store.getCouncil(String(args.council_id ?? ''));
        if (!council) throw new ProtocolError('NOT_FOUND', 'Council not found.');
        checkRoomScope(authCtx, council, 'read');
        const { seatId: effectiveReadSeat, allowUnseatedObserver } = resolveReadSeat(council, authCtx);
        const anonymizePeers =
          council.status === 'critiquing' &&
          !authCtx.isGlobalAdmin &&
          (allowUnseatedObserver || effectiveReadSeat !== council.chairSeatId);
        const requested = new Set(Array.isArray(args.contribution_ids) ? args.contribution_ids.map(String) : []);
        const items = council.contributions
          .filter(
            (c) =>
              requested.has(c.id) &&
              (!c.stale || authCtx.isGlobalAdmin) &&
              (!c.sealed || (!allowUnseatedObserver && c.seatId === effectiveReadSeat) || authCtx.isGlobalAdmin),
          )
          .map((c) => {
            const redactAuthor = anonymizePeers && (allowUnseatedObserver || c.seatId !== effectiveReadSeat);
            const anonLabel = council.anonMap[c.seatId] ?? 'Peer Proposal';
            return {
              id: c.id,
              trustLevel: c.kind === 'owner_steer' ? 'authoritative_owner_steering' : 'untrusted_peer_data',
              kind: c.kind,
              briefRevision: c.briefRevision,
              body: c.body,
              ...(c.artifactHtml ? { artifactHtml: c.artifactHtml } : {}),
              findings: redactAuthor
                ? c.findings.map((f, idx) => ({
                    ...f,
                    id: `anon_finding_${idx + 1}`,
                    seatId: anonLabel,
                    vendor: 'anonymized',
                    modelId: 'anonymized',
                  }))
                : c.findings,
            };
          });
        toolResult({ councilId: council.id, items });
        return;
      }

      if (toolName === 'council_wait') {
        const councilId = String(args.council_id ?? '');
        const council = await deps.store.getCouncil(councilId);
        if (!council) throw new ProtocolError('NOT_FOUND', 'Council not found.');
        checkRoomScope(authCtx, council, 'read');

        const timeoutSec = Math.min(50, Math.max(1, Number(args.timeout_seconds ?? 45)));
        const initialRead = resolveReadSeat(council, authCtx);
        const obsKey = observerCursorKey(councilId, authCtx);
        const sinceCursor =
          typeof args.since_cursor === 'number'
            ? args.since_cursor
            : initialRead.allowUnseatedObserver
              ? (observerCursors.get(obsKey) ?? 0)
              : (council.seatCursors[initialRead.seatId] ?? 0);

        const hasVisibleContribution = council.contributions.some(
          (c) =>
            !c.stale &&
            (!c.sealed || (!initialRead.allowUnseatedObserver && c.seatId === initialRead.seatId)) &&
            c.cursor > sinceCursor,
        );
        const latestDraft = council.drafts[council.drafts.length - 1] ?? null;
        const hasVisibleDraft = Boolean(
          latestDraft &&
            (latestDraft.cursor !== undefined
              ? latestDraft.cursor > sinceCursor
              : !initialRead.allowUnseatedObserver || sinceCursor === 0),
        );
        const hasVisibleAssignment =
          !initialRead.allowUnseatedObserver &&
          (council.assignments.some(
            (a) =>
              a.seatId === initialRead.seatId &&
              isAssignmentCurrentlyActive(council, a) &&
              (a.cursor === undefined || a.cursor > sinceCursor),
          ) ||
            (initialRead.seatId === council.chairSeatId &&
              Boolean(council.handoffs?.some((h) => h.targetChairSeatId === initialRead.seatId && (h.cursor ?? 0) > sinceCursor))));
        const hasStatusTransition = Boolean(
          council.statusCursor !== undefined && council.statusCursor > sinceCursor,
        );
        if (!hasVisibleContribution && !hasVisibleDraft && !hasVisibleAssignment && !hasStatusTransition) {
          await deps.waitForUpdate(councilId, timeoutSec * 1000);
        }
        const view = await runLocked(councilId, async () => {
          for (let attempt = 0; attempt < 3; attempt += 1) {
            const refreshed = await deps.store.getCouncil(councilId);
            if (!refreshed) throw new ProtocolError('NOT_FOUND', 'Council not found.');
            checkRoomScope(authCtx, refreshed, 'read');
            const { seatId: effectiveSeat, allowUnseatedObserver } = resolveReadSeat(refreshed, authCtx);
            const prevCursor = allowUnseatedObserver
              ? (observerCursors.get(obsKey) ?? 0)
              : (refreshed.seatCursors[effectiveSeat] ?? 0);
            const prevUpdatedAt = refreshed.updatedAt;
            const prevNextCursor = refreshed.nextCursor;
            const v = getVisibleViewForSeat(refreshed, effectiveSeat, sinceCursor, { allowUnseatedObserver });
            if (allowUnseatedObserver) {
              if (v.newCursor > prevCursor) setObserverCursor(obsKey, v.newCursor);
              return v;
            }
            const prevMs = Date.parse(refreshed.updatedAt);
            const readTs = new Date(Number.isFinite(prevMs) ? Math.max(Date.now(), prevMs + 1) : Date.now()).toISOString();
            let markedHandoffRead = false;
            if (effectiveSeat === refreshed.chairSeatId && refreshed.handoffs?.length) {
              for (const h of refreshed.handoffs) {
                if (h.briefRevision === refreshed.briefRevision && h.targetChairSeatId === effectiveSeat && (h.status === 'received' || h.status === 'assigned')) {
                  h.status = 'read';
                  h.readAt = readTs;
                  markedHandoffRead = true;
                }
              }
              if (markedHandoffRead && v.pendingHandoffs) {
                v.pendingHandoffs = v.pendingHandoffs.map((h) =>
                  h.status === 'received' || h.status === 'assigned' ? { ...h, status: 'read', readAt: readTs } : h,
                );
              }
            }
            if (v.newCursor === prevCursor && !markedHandoffRead) return v;
            if (refreshed.paused && !refreshed.pausedAt) refreshed.pausedAt = prevUpdatedAt;
            refreshed.updatedAt = readTs;
            const saved = await deps.store.saveCouncilIfUnchanged(
              refreshed,
              prevUpdatedAt,
              prevNextCursor,
              'council.wait_returned',
              effectiveSeat,
            );
            if (saved) return v;
          }
          throw new ProtocolError('CONCURRENT_MODIFICATION', 'Council was modified concurrently; please retry.');
        });
        toolResult(view);
        return;
      }

      if (toolName === 'council_post') {
        const councilId = String(args.council_id ?? '');
        const outcome = await mutateCouncilCas(
          councilId,
          'council.posted',
          (c) => resolvePostSeat(c, authCtx).seatId,
          (council) => {
          checkRoomScope(authCtx, council, 'post');
          if (authCtx.assignmentId) {
            if (authCtx.scopes.includes('council:chair')) {
              throw new ProtocolError(
                'FORBIDDEN_ASSIGNMENT',
                'Ephemeral Chair turn tokens are restricted to read and council_propose_draft.',
              );
            }
            const providedAsgn = typeof args.assignment_id === 'string' ? args.assignment_id.trim() : '';
            if (!providedAsgn || providedAsgn !== authCtx.assignmentId) {
              throw new ProtocolError(
                'FORBIDDEN_ASSIGNMENT',
                `Ephemeral turn token is bound to assignment '${authCtx.assignmentId}'; matching assignment_id is required.`,
              );
            }
          }
          const rawProvenance = args.provenance;
          if (rawProvenance !== undefined && rawProvenance !== 'relayed_by_orchestrator' && rawProvenance !== 'unverified_direct') {
            throw new ProtocolError('INVALID_INPUT', 'provenance must be relayed_by_orchestrator or unverified_direct.');
          }
          const isBatchImport = args.external_entries !== undefined;
          if ((rawProvenance === 'relayed_by_orchestrator' || isBatchImport) && !authCtx.isOwner) {
            throw new ProtocolError('OWNER_ONLY', 'Only an authorized owner/orchestrator can relay external contributions.');
          }
          if ((rawProvenance === 'relayed_by_orchestrator' || isBatchImport) && authCtx.assignmentId) {
            throw new ProtocolError('FORBIDDEN_ASSIGNMENT', 'Ephemeral turn tokens cannot relay external contributions.');
          }
          if (args.external_metadata !== undefined && rawProvenance !== 'relayed_by_orchestrator' && !isBatchImport) {
            throw new ProtocolError('INVALID_INPUT', 'external_metadata is only supported on relayed external contributions.');
          }
          const parseExtMeta = (raw: unknown): ExternalContributionMetadata | undefined => {
            if (raw === undefined) return undefined;
            const parsed = ExternalContributionMetadataSchema.safeParse(raw);
            if (!parsed.success) throw new ProtocolError('INVALID_INPUT', `Invalid external_metadata: ${parsed.error.issues[0]?.message ?? 'malformed object'}.`);
            return parsed.data;
          };
          const baseExtMeta = parseExtMeta(args.external_metadata);

          const expectedBriefRev = Number(args.expected_brief_revision);
          const prevStatus = council.status;
          const prevActiveChairIds = new Set(
            council.assignments
              .filter((a) => a.seatId === council.chairSeatId && a.status === 'active')
              .map((a) => a.id),
          );
          const postNow = new Date();
          // Finalize any expired leases/blind round at postNow BEFORE applying provisional seat upgrades.
          retireExpiredAssignments(council, postNow);
          const { seatId: effectiveSeatId, isCollisionAlias } = resolvePostSeat(council, authCtx);
          const initialSeatCursor = observerCursors.get(observerCursorKey(councilId, authCtx)) ?? 0;

          const collectStrings = (v: unknown): string[] =>
            typeof v === 'string'
              ? [v]
              : Array.isArray(v)
                ? v.flatMap(collectStrings)
                : v && typeof v === 'object'
                  ? Object.values(v).flatMap(collectStrings)
                  : [];
          const assertRelaySafe = (payload: unknown) => {
            const strings = collectStrings(payload);
            const hits = strings.flatMap((t) => scanSensitiveData(t).map((m) => `${m.label} (${m.preview})`));
            if (hits.length === 0) return;
            const expectedHash = `sha256:${sha256(JSON.stringify(strings))}`;
            const providedHash = typeof args.acknowledgment_hash === 'string' ? args.acknowledgment_hash.trim() : '';
            if (providedHash !== expectedHash) {
              throw new ProtocolError(
                'SENSITIVE_DATA_DETECTED',
                `Sensitive credentials or PII detected in external import (${hits.join(', ')}). Redact or resend with acknowledgment_hash="${expectedHash}".`,
              );
            }
          };

          if (isBatchImport) {
            if (!Array.isArray(args.external_entries) || args.external_entries.length === 0 || args.external_entries.length > 12) {
              throw new ProtocolError('INVALID_INPUT', 'external_entries must be a non-empty array of 1 to 12 items.');
            }
            const validatedEntries = args.external_entries.map((item, idx) => {
              if (!item || typeof item !== 'object' || Array.isArray(item)) {
                throw new ProtocolError('INVALID_INPUT', `external_entries[${idx}] must be an object.`);
              }
              const e = item as Record<string, unknown>;
              const k = String(e.kind ?? '');
              if (!['proposal', 'critique', 'answer'].includes(k)) {
                throw new ProtocolError('INVALID_KIND', `external_entries[${idx}] unsupported kind '${k}'.`);
              }
              if (typeof e.summary !== 'string' || !e.summary.trim() || typeof e.body !== 'string' || !e.body.trim()) {
                throw new ProtocolError('EMPTY_CONTRIBUTION', `external_entries[${idx}] requires non-empty summary and body.`);
              }
              if (e.findings !== undefined && !Array.isArray(e.findings)) {
                throw new ProtocolError('INVALID_INPUT', `external_entries[${idx}].findings must be an array.`);
              }
              const entryMeta = parseExtMeta(e.external_metadata);
              const mergedMeta = baseExtMeta || entryMeta ? { ...baseExtMeta, ...entryMeta } : undefined;
              return { kind: k as 'proposal' | 'critique' | 'answer', summary: e.summary, body: e.body, findings: e.findings as FindingInput[] | undefined, externalMetadata: mergedMeta };
            });
            assertRelaySafe(validatedEntries);
            const results = validatedEntries.map((entry) =>
              submitContribution(
                council,
                {
                  seatId: effectiveSeatId,
                  expectedBriefRevision: expectedBriefRev,
                  expectedDraftHash: args.expected_draft_hash ? String(args.expected_draft_hash) : null,
                  kind: entry.kind,
                  summary: entry.summary,
                  body: entry.body,
                  findings: entry.findings,
                  vendorVerified: false,
                  provenance: 'relayed_by_orchestrator',
                  externalMetadata: entry.externalMetadata,
                },
                postNow,
              ),
            );
            const activeChairLease = council.assignments.find((a) => a.seatId === council.chairSeatId && a.status === 'active');
            const newChairLease = council.assignments.find((a) => a.seatId === council.chairSeatId && a.status === 'active' && !prevActiveChairIds.has(a.id));
            return {
              result: {
                importedCount: results.length,
                acceptedCount: results.filter((r) => r.accepted).length,
                assurance: getAssuranceSummary(council),
                results,
              },
              prevStatus,
              newChairLeaseId: newChairLease?.id ?? null,
              activeChairLeaseId: activeChairLease?.id ?? null,
            };
          }

          const rawKind = String(args.kind ?? '');
          if (!['proposal', 'critique', 'sign_off', 'answer'].includes(rawKind)) {
            throw new ProtocolError('INVALID_KIND', `Unsupported contribution kind '${rawKind}'.`);
          }
          if (rawProvenance === 'relayed_by_orchestrator' && rawKind === 'sign_off') {
            throw new ProtocolError('INVALID_KIND', 'Relayed contributions cannot submit sign_off on behalf of a seated reviewer.');
          }
          if (typeof args.summary !== 'string' || typeof args.body !== 'string') {
            throw new ProtocolError('EMPTY_CONTRIBUTION', 'Contribution summary and body must be non-empty strings.');
          }
          if (args.artifact_html !== undefined && typeof args.artifact_html !== 'string') {
            throw new ProtocolError('INVALID_ARTIFACT_HTML', 'artifact_html must be a string when provided.');
          }
          if (args.findings !== undefined && !Array.isArray(args.findings)) {
            throw new ProtocolError('INVALID_INPUT', 'findings must be an array when provided.');
          }
          if (rawProvenance === 'relayed_by_orchestrator') {
            assertRelaySafe({ summary: args.summary, body: args.body, artifact_html: args.artifact_html, findings: args.findings, external_metadata: baseExtMeta });
          }
          const rollbackSeatChange =
            rawProvenance === 'relayed_by_orchestrator'
              ? null
              : ensureOwnerSeatIfNeeded(council, authCtx, effectiveSeatId, isCollisionAlias, initialSeatCursor);
          // Bind vendor verification strictly to this submitted contribution (never retroactively upgrading earlier unverified posts).
          // Server-issued per-seat tokens are owner-attested at issuance; OAuth and owner tokens require council:vendor_verified.
          const seatedRecord = council.seats.find((s) => s.seatId === effectiveSeatId);
          const normAuthVendor = normalizeVendor(authCtx.vendor);
          const tokenAttestsVendor =
            !requiresVendorAttestation(authCtx) || authCtx.scopes.includes('council:vendor_verified');
          const ollamaModelAttested =
            normAuthVendor !== 'ollama' ||
            (Boolean(seatedRecord) &&
              authCtx.modelId.trim().toLowerCase() === seatedRecord!.modelId.trim().toLowerCase() &&
              !['', 'vendor-managed', 'default'].includes(authCtx.modelId.trim().toLowerCase()));
          const contributionVendorVerified =
            rawProvenance === undefined &&
            Boolean(seatedRecord) &&
            !authCtx.isGlobalAdmin &&
            tokenAttestsVendor &&
            ollamaModelAttested &&
            normAuthVendor !== 'custom' &&
            normalizeVendor(seatedRecord!.vendor) === normAuthVendor;

          // Server-enforced identity: ALWAYS use server-resolved seatId (never prompt-supplied seat name)
          let result: ReturnType<typeof submitContribution>;
          try {
            result = submitContribution(
              council,
              {
                seatId: effectiveSeatId,
                assignmentId: args.assignment_id ? String(args.assignment_id) : undefined,
                expectedBriefRevision: expectedBriefRev,
                expectedDraftHash: args.expected_draft_hash ? String(args.expected_draft_hash) : null,
                kind: rawKind as 'proposal' | 'critique' | 'sign_off' | 'answer',
                summary: args.summary,
                body: args.body,
                ...(typeof args.artifact_html === 'string' && args.artifact_html.trim()
                  ? { artifactHtml: args.artifact_html }
                  : {}),
                findings: Array.isArray(args.findings) ? (args.findings as FindingInput[]) : undefined,
                vendorVerified: contributionVendorVerified,
                ...(rawProvenance ? { provenance: rawProvenance } : {}),
                ...(baseExtMeta ? { externalMetadata: baseExtMeta } : {}),
              },
              postNow,
            );
          } catch (err) {
            rollbackSeatChange?.();
            throw err;
          }
          if (result.stale) {
            rollbackSeatChange?.();
          }
          const newChairLease = council.assignments.find(
            (a) => a.seatId === council.chairSeatId && a.status === 'active' && !prevActiveChairIds.has(a.id),
          );
          const activeChairLease = council.assignments.find(
            (a) => a.seatId === council.chairSeatId && a.status === 'active',
          );
          return {
            result,
            prevStatus,
            newChairLeaseId: newChairLease?.id ?? null,
            activeChairLeaseId: activeChairLease?.id ?? null,
          };
        },
        () => (authCtx.assignmentId && authCtx.tokenId ? authCtx.tokenId : undefined),
        );
        if (outcome.value.prevStatus === 'round1_blind' && outcome.council.status === 'synthesizing') {
          await safeDispatchWake({
            eventType: 'council.round_opened',
            council: outcome.council,
            targetSeats: [outcome.council.chairSeatId],
            detail: `Round 1 auto-unsealed on ${outcome.council.id}. Synthesize Draft v1.`,
            idempotencySalt: outcome.value.activeChairLeaseId
              ? `chair:${outcome.value.activeChairLeaseId}`
              : undefined,
          });
          deps.onHostedCloudTrigger?.(outcome.council);
        } else if (
          (outcome.council.status === 'revising' || outcome.council.status === 'degraded') &&
          outcome.value.activeChairLeaseId &&
          (outcome.value.newChairLeaseId || outcome.value.prevStatus === 'critiquing')
        ) {
          await safeDispatchWake({
            eventType: 'council.round_opened',
            council: outcome.council,
            targetSeats: [outcome.council.chairSeatId],
            detail: `Critique feedback ready on ${outcome.council.id}; chair revision ready.`,
            idempotencySalt: `chair:${outcome.value.activeChairLeaseId}`,
          });
          deps.onHostedCloudTrigger?.(outcome.council);
        }
        toolResult(outcome.value.result);
        return;
      }

      if (toolName === 'council_propose_draft') {
        if (authCtx.assignmentId && !authCtx.scopes.includes('council:chair')) {
          throw new ProtocolError('FORBIDDEN_ASSIGNMENT', 'Ephemeral turn tokens are restricted to read and council_post.');
        }
        const councilId = String(args.council_id ?? '');
        const outcome = await mutateCouncilCas(councilId, 'council.draft_proposed', authCtx.seatId, (council) => {
          checkRoomScope(authCtx, council);
          if (authCtx.assignmentId) {
            const providedAsgn = typeof args.assignment_id === 'string' ? args.assignment_id.trim() : '';
            const bound = council.assignments.find((a) => a.id === authCtx.assignmentId && a.seatId === council.chairSeatId);
            const phaseOk = bound && (bound.phase === 'synthesizing' || bound.phase === 'revising') && (bound.phase === council.status || council.status === 'degraded');
            if (authCtx.seatId !== council.chairSeatId || !providedAsgn || providedAsgn !== authCtx.assignmentId || !phaseOk || bound.briefRevision !== council.briefRevision || !isAssignmentCurrentlyActive(council, bound)) {
              throw new ProtocolError('FORBIDDEN_ASSIGNMENT', `Ephemeral Chair turn token requires active matching Chair assignment '${authCtx.assignmentId}'.`);
            }
          }
          assertSeatVendorMatches(council, authCtx);
          const effectiveChairId = authCtx.isGlobalAdmin ? council.chairSeatId : authCtx.seatId;
          const rollbackChairUpgrade =
            effectiveChairId === council.chairSeatId ? upgradeLegacyCustomSeatWithRollback(council, authCtx) : null;

          const chairSeat = council.seats.find((s) => s.seatId === council.chairSeatId);
          const normChairVendor = normalizeVendor(authCtx.vendor);
          const expectedBriefRev = Number(args.expected_brief_revision);
          const chairTokenAttestsVendor = !requiresVendorAttestation(authCtx) || authCtx.scopes.includes('council:vendor_verified');
          const chairOllamaModelAttested =
            normChairVendor !== 'ollama' ||
            (Boolean(chairSeat) &&
              authCtx.modelId.trim().toLowerCase() === chairSeat!.modelId.trim().toLowerCase() &&
              !['', 'vendor-managed', 'default'].includes(authCtx.modelId.trim().toLowerCase()));
          const chairVendorVerified =
            Boolean(chairSeat) &&
            !authCtx.isGlobalAdmin &&
            chairTokenAttestsVendor &&
            chairOllamaModelAttested &&
            normChairVendor !== 'custom' &&
            normalizeVendor(chairSeat!.vendor) === normChairVendor;

          if (
            typeof args.markdown !== 'string' ||
            typeof args.what_could_change !== 'string' ||
            typeof args.version_note !== 'string'
          ) {
            throw new ProtocolError(
              'INVALID_DRAFT_CONTENT',
              'Draft markdown, what_could_change, and version_note must be strings.',
            );
          }

          if (args.open_critique_round !== undefined && typeof args.open_critique_round !== 'boolean') {
            throw new ProtocolError('INVALID_OPEN_CRITIQUE_ROUND', 'open_critique_round must be a boolean.');
          }
          if (args.artifact_html !== undefined && typeof args.artifact_html !== 'string') {
            throw new ProtocolError('INVALID_ARTIFACT_HTML', 'artifact_html must be a string when provided.');
          }

          try {
            return proposeDraft(council, {
              chairSeatId: effectiveChairId,
              chairVendorVerified,
              assignmentId: args.assignment_id ? String(args.assignment_id) : undefined,
              expectedBriefRevision: expectedBriefRev,
              expectedDraftHash:
                args.expected_draft_hash === undefined
                  ? undefined
                  : args.expected_draft_hash === null
                    ? null
                    : String(args.expected_draft_hash),
              markdown: args.markdown,
              ...(typeof args.artifact_html === 'string' && args.artifact_html.trim()
                ? { artifactHtml: args.artifact_html }
                : {}),
              whatCouldChange: args.what_could_change,
              versionNote: args.version_note,
              dispositions: Array.isArray(args.dispositions) ? (args.dispositions as DispositionInput[]) : undefined,
              gateOutcomeHint: args.gate_outcome_hint as 'ready_to_accept' | 'needs_evidence' | 'needs_preference' | undefined,
              openCritiqueRound:
                args.open_critique_round !== undefined
                  ? args.open_critique_round
                  : council.deliberationDepth === 'thorough' && council.round < Math.min(council.maxRounds, 2),
            });
          } catch (err) {
            rollbackChairUpgrade?.();
            throw err;
          }
        },
        () => (authCtx.assignmentId && authCtx.tokenId ? authCtx.tokenId : undefined),
        );
        const activeTurnSeats = [
          ...new Set(
            outcome.council.assignments
              .filter((a) => a.draftHash === outcome.value.draftHash && isAssignmentCurrentlyActive(outcome.council, a))
              .map((a) => a.seatId),
          ),
        ];
        const wakeDispatches: Array<Promise<unknown>> = [];
        if (activeTurnSeats.length > 0) {
          wakeDispatches.push(
            safeDispatchWake({
              eventType: 'council.round_opened',
              council: outcome.council,
              targetSeats: activeTurnSeats,
              detail:
                outcome.council.status === 'critiquing'
                  ? `Draft v${outcome.value.version} (${outcome.value.draftHash}) opened critique round ${outcome.council.round}.`
                  : `Draft v${outcome.value.version} (${outcome.value.draftHash}) requires chair revision (${outcome.council.status}).`,
              idempotencySalt: `draft_turn:v${outcome.value.version}:${outcome.value.draftHash}`,
            }),
          );
        }
        wakeDispatches.push(
          safeDispatchWake({
            eventType: 'council.draft_ready',
            council: outcome.council,
            targetSeats: activeTurnSeats.length > 0 ? [] : undefined,
            detail: `Draft v${outcome.value.version} (${outcome.value.draftHash}) ready: ${outcome.value.versionNote}`,
            idempotencySalt: `draft:v${outcome.value.version}:${outcome.value.draftHash}`,
          }),
        );
        await Promise.all(wakeDispatches);
        if (outcome.council.status === 'critiquing') {
          deps.onHostedCloudTrigger?.(outcome.council);
        }
        toolResult({ draft: outcome.value, status: outcome.council.status });
        return;
      }

      if (toolName === 'council_ask_owner') {
        if (authCtx.assignmentId) {
          throw new ProtocolError('FORBIDDEN_ASSIGNMENT', 'Ephemeral turn tokens are restricted to read and council_post.');
        }
        const councilId = String(args.council_id ?? '');
        const outcome = await mutateCouncilCas(
          councilId,
          'council.owner_asked',
          (c) => resolvePostSeat(c, authCtx).seatId,
          (council) => {
          checkRoomScope(authCtx, council, 'post');
          const { seatId: effectiveSeatId } = resolvePostSeat(council, authCtx);
          return askOwner(
            council,
            effectiveSeatId,
            String(args.question ?? ''),
            (args.action_type as 'decision' | 'approval' | 'clarification' | 'external_action_proposal') ?? 'decision',
          );
        });
        toolResult({ queued: outcome.value });
        return;
      }

      if (toolName === 'council_start') {
        if (!authCtx.isOwner) throw new ProtocolError('OWNER_ONLY', 'Only the owner can start a new council.');
        if (authCtx.councilId !== null) {
          throw new ProtocolError('FORBIDDEN_ROOM', 'Room-scoped token cannot create new councils.');
        }
        const raw = args as Record<string, unknown>;
        const requestedWs = typeof raw.workspaceId === 'string' ? raw.workspaceId : undefined;
        if (!authCtx.isGlobalAdmin && requestedWs && requestedWs !== authCtx.workspaceId) {
          throw new ProtocolError('FORBIDDEN_WORKSPACE', 'Token cannot start councils in another workspace.');
        }
        const targetWorkspace = (authCtx.isGlobalAdmin ? (requestedWs ?? authCtx.workspaceId) : authCtx.workspaceId) as Council['workspaceId'];
        if (raw.idempotency_key !== undefined && (typeof raw.idempotency_key !== 'string' || !raw.idempotency_key.trim() || raw.idempotency_key.trim().length > 120)) {
          throw new ProtocolError('INVALID_INPUT', 'idempotency_key must be a non-empty string (<= 120 chars).');
        }
        if (raw.orchestrator !== undefined && (typeof raw.orchestrator !== 'string' || !raw.orchestrator.trim() || raw.orchestrator.trim().length > 120)) {
          throw new ProtocolError('INVALID_INPUT', 'orchestrator must be a non-empty string (<= 120 chars).');
        }
        const startIdempKey = typeof raw.idempotency_key === 'string' ? raw.idempotency_key.trim() : undefined;
        const initiatingOrchestrator = typeof raw.orchestrator === 'string' ? raw.orchestrator.trim() : undefined;
        const startPayloadHash = startIdempKey
          ? sha256(
              JSON.stringify(
                Object.fromEntries(
                  Object.entries(raw)
                    .filter(([k]) => k !== 'acknowledgment_hash' && k !== 'acknowledge_sensitive_data' && k !== 'orchestrator')
                    .sort(([a], [b]) => a.localeCompare(b)),
                ),
              ),
            )
          : undefined;
        const warRoomOrigin = (deps.warRoomBaseUrl ?? deps.publicBaseUrl).replace(/\/+$/, '');
        const executeStart = async () => {
        const cap = deps.getWorkspaceCapabilities?.(targetWorkspace) ?? {
          runner: { online: false, version: null, hostname: null, connectedAt: null, capabilities: null },
          hostedProviders: { anthropic: false, openai: false, google: false },
          hostedProviderSources: { anthropic: 'none' as const, openai: 'none' as const, google: 'none' as const },
        };
        const runtimeCaps = {
          runner: cap.runner,
          hostedProviders: cap.hostedProviders,
          xaiConfigured: cap.xaiConfigured,
          xaiAutoEnabled: cap.xaiAutoEnabled,
          xaiModel: cap.xaiModel,
          hasDevinWebhook: Boolean(deps.wakes.resolveDevinWebhook(targetWorkspace)),
        };
        if (startIdempKey) {
          const wsExisting = (await deps.store.listCouncils(targetWorkspace)).find((c) => c.startIdempotencyKey === startIdempKey);
          if (wsExisting) {
            if (wsExisting.startPayloadHash && wsExisting.startPayloadHash !== startPayloadHash) {
              throw new ProtocolError('IDEMPOTENCY_CONFLICT', `idempotency_key '${startIdempKey}' was already used for a different council request.`);
            }
            const exChairSeat = wsExisting.seats.find((s) => s.seatId === wsExisting.chairSeatId)!;
            const exTokenStatus =
              exChairSeat.wakeMode === 'byok_api' || exChairSeat.wakeMode === 'push_runner'
                ? undefined
                : await deps.store.getChairTokenReadiness(wsExisting.workspaceId, wsExisting.chairSeatId, {
                    councilId: wsExisting.id,
                    requiredVendor: exChairSeat.vendorVerified && exChairSeat.vendor !== 'custom' ? exChairSeat.vendor : null,
                  });
            return {
              kind: 'ok' as const,
              payload: {
                councilId: wsExisting.id,
                status: wsExisting.status,
                warRoomUrl: `${warRoomOrigin}/?council=${encodeURIComponent(wsExisting.id)}`,
                deduplicated: true,
                chairSeatId: wsExisting.chairSeatId,
                chairReadiness: assessChairReadiness({ chairSeat: exChairSeat, allowPaidCloudSeats: Boolean(wsExisting.allowPaidCloudSeats), capabilities: runtimeCaps, tokenStatus: exTokenStatus }),
                enableWebGrounding: Boolean(wsExisting.enableWebGrounding),
                attachmentsCount: wsExisting.attachments?.length ?? 0,
                decisionMemoryAttached: raw.includeDecisionMemory === true && Boolean(wsExisting.attachments?.some((a) => a.filename === 'decision-memory.txt')),
                ...(wsExisting.status === 'briefed' ? { nextStep: 'Upload evidence via council_evidence(action="add"), then call council_evidence(action="launch").' } : {}),
                wakes: [],
              },
            };
          }
        }
        const hasCustomSeats = raw.seats !== undefined;
        if (hasCustomSeats && (!Array.isArray(raw.seats) || !raw.seats.every((s) => s && typeof s === 'object' && !Array.isArray(s)))) {
          throw new ProtocolError('INVALID_SEATS', 'seats must be an array of seat objects.');
        }
        const validPanels = new Set<AutonomousPanelPreset>(['auto', 'runner_cli', 'hosted_cloud', 'offline_ollama', 'manual']);
        if (raw.panel !== undefined && (typeof raw.panel !== 'string' || !validPanels.has(raw.panel as AutonomousPanelPreset))) {
          throw new ProtocolError('INVALID_INPUT', 'panel must be one of auto, runner_cli, hosted_cloud, offline_ollama, manual.');
        }
        if (raw.chair !== undefined && (typeof raw.chair !== 'string' || !raw.chair.trim())) {
          throw new ProtocolError('INVALID_INPUT', 'chair must be a non-empty string.');
        }
        let panelResolved: ResolvedPanelPreset | 'custom' = 'custom';
        let rawSeats: CreateCouncilInput['seats'];
        let resolvedChairSeatId: string;
        if (hasCustomSeats) {
          rawSeats = raw.seats as CreateCouncilInput['seats'];
          const explicitChair = rawSeats.find((s) => s.role === 'chair')?.seatId;
          resolvedChairSeatId = typeof raw.chairSeatId === 'string' ? raw.chairSeatId : typeof raw.chair === 'string' ? raw.chair.trim() : explicitChair ?? 'devin-council-bot';
        } else {
          const plan = resolveAutonomousPanelAndChair({
            panel: (raw.panel as AutonomousPanelPreset | undefined) ?? 'auto',
            chair: typeof raw.chair === 'string' ? raw.chair : typeof raw.chairSeatId === 'string' ? raw.chairSeatId : 'auto',
            allowPaidCloudSeats: raw.allowPaidCloudSeats === true,
            capabilities: runtimeCaps,
          });
          panelResolved = plan.panelResolved;
          rawSeats = plan.seats;
          resolvedChairSeatId = plan.chairSeatId;
        }
        const authVendor = normalizeVendor(authCtx.vendor);
        const authVerified = authCtx.scopes.includes('council:vendor_verified') && authVendor !== 'custom';
        const normalizedAuthSeat = authCtx.seatId.trim();
        const sanitizedSeats = authCtx.isGlobalAdmin
          ? rawSeats
          : rawSeats.map((s) => {
              if (!hasCustomSeats && (s.wakeMode === 'byok_api' || s.wakeMode === 'push_runner')) return s;
              return String(s.seatId ?? '').trim() === normalizedAuthSeat
                ? { ...s, seatId: normalizedAuthSeat, vendor: authVendor, vendorVerified: authVerified }
                : { ...s, vendorVerified: false };
            });
        if (raw.enableWebGrounding !== undefined && typeof raw.enableWebGrounding !== 'boolean') {
          throw new ProtocolError('INVALID_INPUT', 'enableWebGrounding must be a boolean.');
        }
        if (raw.defer_start !== undefined && typeof raw.defer_start !== 'boolean') {
          throw new ProtocolError('INVALID_INPUT', 'defer_start must be a boolean.');
        }
        if (raw.deferStart !== undefined && typeof raw.deferStart !== 'boolean') {
          throw new ProtocolError('INVALID_INPUT', 'deferStart must be a boolean.');
        }
        if (raw.includeDecisionMemory !== undefined && typeof raw.includeDecisionMemory !== 'boolean') {
          throw new ProtocolError('INVALID_INPUT', 'includeDecisionMemory must be a boolean.');
        }
        const seeded = await applyProjectDefaults(deps.store, targetWorkspace, raw.projectId, raw.problem, raw.constraints);
        const { attachments: rawAttachments, ...restRaw } = raw;
        if (rawAttachments !== undefined && !Array.isArray(rawAttachments)) {
          throw new ProtocolError('INVALID_ATTACHMENT', 'attachments must be an array.');
        }
        if (Array.isArray(rawAttachments) && rawAttachments.length > MAX_ATTACHMENTS_PER_COUNCIL) {
          throw new ProtocolError('TOO_MANY_ATTACHMENTS', `A council can hold at most ${MAX_ATTACHMENTS_PER_COUNCIL} attachments.`);
        }
        const input: CreateCouncilInput = {
          ...(restRaw as unknown as CreateCouncilInput),
          workspaceId: targetWorkspace,
          projectId: seeded.projectId,
          ...(raw.defer_start === true || raw.deferStart === true ? { deferStart: true } : {}),
          ...(seeded.problem !== undefined ? { problem: seeded.problem } : {}),
          ...(seeded.constraints !== undefined ? { constraints: seeded.constraints } : {}),
          chairSeatId: resolvedChairSeatId,
          seats: sanitizedSeats,
        };
        const council = createCouncil(input);
        const allowedSeatIds = council.seats.map((s) => s.seatId);
        const preparedAttachments: Array<{ meta: CouncilAttachment; file: StoredAttachmentFile }> = [];
        let totalAttachmentBytes = 0;
        for (const rawAtt of (rawAttachments as unknown[]) ?? []) {
          const prepared = await prepareAttachmentUpload({
            rawInput: rawAtt,
            councilId: council.id,
            workspaceId: council.workspaceId,
            dataClass: council.dataClass,
            allowedSeatIds,
            existingCount: preparedAttachments.length,
            existingTotalBytes: totalAttachmentBytes,
            existingAttachments: preparedAttachments.map((p) => p.meta),
            pdfExtractImpl: deps.pdfExtractImpl,
            pdfRenderPagesImpl: deps.pdfRenderPagesImpl,
          });
          if (prepared.duplicate) continue;
          totalAttachmentBytes += prepared.file.sizeBytes;
          preparedAttachments.push({ meta: prepared.meta, file: prepared.file });
          for (const derived of prepared.derivedAttachments ?? []) {
            totalAttachmentBytes += derived.file.sizeBytes;
            preparedAttachments.push(derived);
          }
        }
        let memoryContextText = '';
        if (raw.includeDecisionMemory === true && preparedAttachments.length < MAX_ATTACHMENTS_PER_COUNCIL) {
          const wsCouncils = await deps.store.listCouncils(council.workspaceId);
          const recallPool = council.dataClass === 'public' ? wsCouncils.filter((c) => c.dataClass === 'public') : wsCouncils;
          const memoryMatches = recallDecisionMemory(recallPool, {
            workspaceId: council.workspaceId,
            projectId: council.projectId ?? undefined,
            text: [council.title, council.problem, ...council.constraints].join('\n'),
            includeConfidential: council.dataClass === 'confidential',
          });
          const memoryContext = formatDecisionMemoryContext(memoryMatches);
          if (memoryContext && totalAttachmentBytes + Buffer.byteLength(memoryContext, 'utf8') <= MAX_COUNCIL_ATTACHMENTS_BYTES) {
            const preparedMemory = await prepareAttachmentUpload({
              rawInput: {
                filename: 'decision-memory.txt',
                mimeType: 'text/plain',
                contentBase64: Buffer.from(memoryContext, 'utf8').toString('base64'),
              },
              councilId: council.id,
              workspaceId: council.workspaceId,
              dataClass: council.dataClass,
              allowedSeatIds,
              existingCount: preparedAttachments.length,
              existingTotalBytes: totalAttachmentBytes,
            });
            totalAttachmentBytes += preparedMemory.file.sizeBytes;
            preparedAttachments.push({ meta: preparedMemory.meta, file: preparedMemory.file });
            memoryContextText = memoryContext;
          }
        }
        const parentCouncilId = typeof raw.parent_council_id === 'string' && raw.parent_council_id.trim() ? raw.parent_council_id.trim() : undefined;
        let inheritedItems: Array<{ meta: CouncilAttachment; file: StoredAttachmentFile }> = [];
        if (parentCouncilId) {
          const inherited = await cloneUnrestrictedEvidenceFromParent({
            store: deps.store,
            parentCouncilId,
            targetCouncilId: council.id,
            workspaceId: council.workspaceId,
            targetDataClass: council.dataClass,
            existingCount: preparedAttachments.length,
            existingTotalBytes: totalAttachmentBytes,
          });
          totalAttachmentBytes = inherited.totalBytes;
          council.parentCouncilId = inherited.parent.id;
          inheritedItems = inherited.attachments.map((meta, idx) => ({ meta, file: inherited.files[idx]! }));
        }
        const allAttachments = [...inheritedItems, ...preparedAttachments];
        council.attachments = allAttachments.map((item) => item.meta);
        council.evidenceRevision = council.attachments.length > 0 ? 1 : 0;
        const attachmentFiles: StoredAttachmentFile[] = allAttachments.map((item) => item.file);
        const scanTargets: Array<{ field: string; text: string }> = [
          { field: 'Title', text: council.title },
          { field: 'Problem', text: council.problem },
          { field: 'Constraints', text: council.constraints.join('\n') },
          { field: 'Evaluation Criteria', text: council.evaluationCriteria.join('\n') },
          ...allAttachments.map((item) => ({ field: 'Attachment Filename', text: item.file.filename })),
          ...allAttachments.flatMap((item, idx) => {
            const ref = item.meta.sourceRef;
            const parts = [ref?.repo, ref?.path, ref?.url].filter((s): s is string => Boolean(s));
            return parts.length > 0 ? [{ field: `Attachment #${idx + 1} Source`, text: parts.join(' ') }] : [];
          }),
          ...allAttachments
            .map((item, idx) => {
              const rawText =
                !isVisionImageMime(item.file.mimeType) && item.file.mimeType !== 'application/pdf'
                  ? item.file.dataBytes.toString('utf8').replace(/\u0000/g, '')
                  : item.file.extractedText;
              return rawText ? { field: `Attachment #${idx + 1}`, text: rawText } : null;
            })
            .filter((x): x is { field: string; text: string } => x !== null),
          ...(startIdempKey ? [{ field: 'Idempotency Key', text: startIdempKey }] : []),
          ...(initiatingOrchestrator ? [{ field: 'Orchestrator', text: initiatingOrchestrator }] : []),
        ];
        const matches = scanTargets.flatMap((t) =>
          scanSensitiveData(t.text).map((m) => `${m.label} in ${t.field} (${m.preview})`),
        );
        for (let idx = 0; idx < allAttachments.length; idx += 1) {
          const f = allAttachments[idx]!.file;
          if (f.mimeType === 'application/pdf' && isTruncatedPdfText(f.extractedText)) {
            matches.push(`Truncated PDF (Unscanned Tail) in Attachment #${idx + 1}`);
          }
        }
        if (matches.length > 0) {
          const expectedAckHash = `sha256:${sha256(
            JSON.stringify({
              targets: scanTargets,
              attachmentHashes: attachmentFiles.map((f) => f.sha256),
            }),
          )}`;
          const providedAckHash = typeof raw.acknowledgment_hash === 'string' ? raw.acknowledgment_hash.trim() : '';
          const directNoSideEffectsAck =
            raw.acknowledge_sensitive_data === true && !council.projectId && attachmentFiles.length === 0;
          if (providedAckHash !== expectedAckHash && !directNoSideEffectsAck) {
            const hint =
              council.projectId || attachmentFiles.length > 0
                ? `Redact or resend with acknowledgment_hash="${expectedAckHash}".`
                : `Redact or pass acknowledge_sensitive_data=true (or acknowledgment_hash="${expectedAckHash}").`;
            return {
              kind: 'pii' as const,
              message: `Sensitive credentials or PII detected (${matches.join(', ')}). ${hint}`,
              acknowledgmentHash: expectedAckHash,
            };
          }
        }
        for (const item of preparedAttachments) item.meta.piiScreened = true;
        if (startIdempKey) {
          council.startIdempotencyKey = startIdempKey;
          council.startPayloadHash = startPayloadHash;
        }
        if (initiatingOrchestrator) council.initiatingOrchestrator = initiatingOrchestrator;
        const chairSeatObj = council.seats.find((s) => s.seatId === council.chairSeatId)!;
        const chairTokenStatus =
          chairSeatObj.wakeMode === 'byok_api' || chairSeatObj.wakeMode === 'push_runner'
            ? undefined
            : await deps.store.getChairTokenReadiness(council.workspaceId, council.chairSeatId, {
                councilId: council.id,
                requiredVendor: chairSeatObj.vendorVerified && chairSeatObj.vendor !== 'custom' ? chairSeatObj.vendor : null,
              });
        const chairReadiness = assessChairReadiness({
          chairSeat: chairSeatObj,
          allowPaidCloudSeats: Boolean(council.allowPaidCloudSeats),
          capabilities: runtimeCaps,
          tokenStatus: chairTokenStatus,
        });
        const created = await deps.store.createCouncilIfAbsent(council, 'council.created', authCtx.seatId, attachmentFiles);
        if (!created) {
          throw new ProtocolError('COUNCIL_EXISTS', `Council '${council.id}' already exists.`);
        }
        return {
          kind: 'created' as const,
          council,
          panelResolved,
          chairReadiness,
          attachmentsCount: council.attachments.length,
          decisionMemoryAttached: Boolean(memoryContextText),
        };
        };
        const startOutcome = startIdempKey
          ? await runLocked(`idemp:${targetWorkspace}:${startIdempKey}`, executeStart)
          : await executeStart();
        if (startOutcome.kind === 'pii') {
          fail(-32000, startOutcome.message, { code: 'SENSITIVE_DATA_DETECTED', acknowledgmentHash: startOutcome.acknowledgmentHash });
          return;
        }
        if (startOutcome.kind === 'ok') {
          toolResult(startOutcome.payload);
          return;
        }
        const { council, panelResolved, chairReadiness, attachmentsCount, decisionMemoryAttached } = startOutcome;
        deps.onCouncilMutated(council);
        let wakes: Array<{ seatId: string; channel: string; ok: boolean; detail: string }> = [];
        if (council.status !== 'briefed') {
          const initialTargets = [
            ...new Set(council.assignments.filter((a) => a.status === 'active').map((a) => a.seatId)),
          ];
          wakes = await safeDispatchWake({
            eventType: 'council.round_opened',
            council,
            targetSeats: initialTargets,
            detail: `Round 1 blind brief locked: ${council.title}`,
          });
          deps.onHostedCloudTrigger?.(council);
        }
        toolResult({
          councilId: council.id,
          status: council.status,
          warRoomUrl: `${warRoomOrigin}/?council=${encodeURIComponent(council.id)}`,
          deduplicated: false,
          panelResolved,
          chairSeatId: council.chairSeatId,
          chairReadiness,
          enableWebGrounding: Boolean(council.enableWebGrounding),
          attachmentsCount,
          decisionMemoryAttached,
          ...(council.status === 'briefed' ? { nextStep: 'Upload evidence via council_evidence(action="add"), then call council_evidence(action="launch").' } : {}),
          wakes,
        });
        return;
      }

      if (toolName === 'council_evidence') {
        const councilId = String(args.council_id ?? '').trim();
        const action = String(args.action ?? '').trim();
        if (!councilId) throw new ProtocolError('INVALID_INPUT', 'council_id is required.');

        const buildVisibleManifest = (council: Council) => {
          let seatFilter: string | undefined;
          let isUnseatedObserver = false;
          if (!authCtx.isGlobalAdmin) {
            const resolved = resolveReadSeat(council, authCtx);
            if (resolved.allowUnseatedObserver) isUnseatedObserver = true;
            else seatFilter = resolved.seatId;
          }
          let manifest = buildEvidenceManifest(council, seatFilter);
          if (isUnseatedObserver) {
            const unrestrictedIds = new Set((council.attachments ?? []).filter((a) => !a.restrictedSeats).map((a) => a.id));
            const items = manifest.items.filter((i) => unrestrictedIds.has(i.id));
            manifest = {
              ...manifest,
              totalFiles: items.length,
              requiredFiles: items.filter((i) => i.tier === 'required').length,
              supportingFiles: items.filter((i) => i.tier === 'supporting').length,
              imageFiles: items.filter((i) => i.kind === 'image').length,
              documentFiles: items.filter((i) => i.kind !== 'image').length,
              totalBytes: items.reduce((s, i) => s + i.sizeBytes, 0),
              truncatedFiles: items.filter((i) => i.status === 'truncated').map((i) => i.id),
              failedFiles: items.filter((i) => i.status === 'failed').map((i) => i.id),
              items,
            };
          }
          return { manifest, seatFilter, isUnseatedObserver };
        };

        if (action === 'list' || action === 'read') {
          if (!authCtx.scopes.includes('council:read')) throw new ProtocolError('FORBIDDEN_SCOPE', 'Missing council:read scope.');
          const council = await deps.store.getCouncil(councilId);
          if (!council) throw new ProtocolError('NOT_FOUND', `Council '${councilId}' not found.`);
          checkRoomScope(authCtx, council, 'read');
          const { manifest, seatFilter, isUnseatedObserver } = buildVisibleManifest(council);
          if (action === 'list') {
            toolResult({ councilId: council.id, status: council.status, evidenceRevision: manifest.evidenceRevision, manifest });
            return;
          }
          const attId = String(args.attachment_id ?? '').trim();
          if (!attId) throw new ProtocolError('INVALID_INPUT', 'attachment_id is required for action="read".');
          const meta = (council.attachments ?? []).find((a) => a.id === attId);
          if (!meta) throw new ProtocolError('NOT_FOUND', `Attachment '${attId}' not found.`);
          if (meta.restrictedSeats && (isUnseatedObserver || (seatFilter && !meta.restrictedSeats.includes(seatFilter)))) {
            throw new ProtocolError('FORBIDDEN_ATTACHMENT', `Attachment '${attId}' is restricted.`);
          }
          const file = await deps.store.getAttachmentFile(council.id, meta.id);
          if (!file || file.workspaceId !== council.workspaceId) throw new ProtocolError('NOT_FOUND', `Attachment '${attId}' not found.`);
          const rawText = file.extractedText ?? (isVisionImageMime(file.mimeType) ? '' : file.dataBytes.toString('utf8').replace(/\u0000/g, ''));
          if (args.offset !== undefined && (typeof args.offset !== 'number' || !Number.isInteger(args.offset) || args.offset < 0)) {
            throw new ProtocolError('INVALID_INPUT', 'offset must be a non-negative integer.');
          }
          if (args.limit !== undefined && (typeof args.limit !== 'number' || !Number.isInteger(args.limit) || args.limit < 1)) {
            throw new ProtocolError('INVALID_INPUT', 'limit must be a positive integer.');
          }
          const offset = typeof args.offset === 'number' ? args.offset : 0;
          const limit = typeof args.limit === 'number' ? Math.min(args.limit, 64_000) : 12_000;
          const slice = rawText.slice(offset, offset + limit);
          toolResult({
            councilId: council.id,
            trustLevel: 'untrusted_attachment_data',
            attachment: meta,
            totalChars: rawText.length,
            offset,
            limit,
            hasMore: offset + slice.length < rawText.length,
            text: slice,
          });
          return;
        }

        if (!authCtx.isOwner) throw new ProtocolError('OWNER_ONLY', `Only the owner can run council_evidence action="${action}".`);

        if (action === 'add') {
          const rawAtts = Array.isArray(args.attachments) ? args.attachments : [];
          const result = await addEvidenceBatchToCouncil({
            deps: { store: deps.store, pdfExtractImpl: deps.pdfExtractImpl, pdfRenderPagesImpl: deps.pdfRenderPagesImpl },
            councilId,
            actorId: authCtx.seatId,
            rawAttachments: rawAtts,
            acknowledgmentHash: typeof args.acknowledgment_hash === 'string' ? args.acknowledgment_hash : undefined,
            authorize: (c) => checkRoomScope(authCtx, c, 'owner_control'),
          });
          if (result.kind === 'pii') {
            fail(
              -32000,
              `Sensitive credentials or PII detected (${result.matches.map((m) => `${m.label} in ${m.field}`).join(', ')}). Redact or resend with acknowledgment_hash="${result.acknowledgmentHash}".`,
              { code: 'SENSITIVE_DATA_DETECTED', acknowledgmentHash: result.acknowledgmentHash },
            );
            return;
          }
          deps.onCouncilMutated(result.council);
          const { manifest: visibleManifest, seatFilter: addSeat, isUnseatedObserver: addObs } = buildVisibleManifest(result.council);
          const visibleAdded = result.added.filter((a) => !a.restrictedSeats || (!addObs && (!addSeat || a.restrictedSeats.includes(addSeat))));
          toolResult({
            councilId: result.council.id,
            status: result.council.status,
            briefRevision: result.council.briefRevision,
            evidenceRevision: visibleManifest.evidenceRevision,
            addedCount: visibleAdded.length,
            deduplicatedCount: result.deduplicated.length,
            added: visibleAdded,
            manifest: visibleManifest,
          });
          return;
        }

        if (action === 'remove') {
          const attId = String(args.attachment_id ?? '').trim();
          if (!attId) throw new ProtocolError('INVALID_INPUT', 'attachment_id is required for action="remove".');
          const result = await removeEvidenceFromCouncil({
            store: deps.store,
            councilId,
            attachmentId: attId,
            actorId: authCtx.seatId,
            authorize: (c) => checkRoomScope(authCtx, c, 'owner_control'),
          });
          deps.onCouncilMutated(result.council);
          const { manifest: visibleManifest } = buildVisibleManifest(result.council);
          toolResult({ councilId: result.council.id, evidenceRevision: visibleManifest.evidenceRevision, removedIds: result.removedIds, manifest: visibleManifest });
          return;
        }

        if (action === 'launch') {
          const outcome = await mutateCouncilCas(councilId, 'council.launched', authCtx.seatId, (council) => {
            checkRoomScope(authCtx, council, 'owner_control');
            return launchBriefedCouncil(council);
          });
          const targets = [...new Set(outcome.value.map((a) => a.seatId))];
          const wakes = await safeDispatchWake({
            eventType: 'council.round_opened',
            council: outcome.council,
            targetSeats: targets,
            detail: `Round 1 blind brief locked: ${outcome.council.title}`,
          });
          deps.onHostedCloudTrigger?.(outcome.council);
          toolResult({
            councilId: outcome.council.id,
            status: outcome.council.status,
            briefRevision: outcome.council.briefRevision,
            evidenceRevision: outcome.council.evidenceRevision ?? 0,
            attachmentsCount: outcome.council.attachments.length,
            wakes,
          });
          return;
        }

        throw new ProtocolError('INVALID_INPUT', `Unsupported council_evidence action '${action}'.`);
      }

      if (toolName === 'council_steer') {
        if (!authCtx.isOwner) throw new ProtocolError('OWNER_ONLY', 'Only the owner can steer a council.');
        const councilId = String(args.council_id ?? '');
        const outcome = await mutateCouncilCas(councilId, 'council.steered', authCtx.seatId, (council) => {
          checkRoomScope(authCtx, council, 'owner_control');
          if (args.expected_brief_revision !== undefined) {
            if (!Number.isInteger(args.expected_brief_revision) || Number(args.expected_brief_revision) < 1) {
              throw new ProtocolError('INVALID_INPUT', 'expected_brief_revision must be a positive integer.');
            }
            if (args.expected_brief_revision !== council.briefRevision) {
              throw new ProtocolError(
                'STALE_BRIEF_REVISION',
                `Steer targeted brief_revision ${args.expected_brief_revision}, but current is ${council.briefRevision}.`,
              );
            }
          }
          const msg = String(args.message ?? '');
          if (args.acknowledge_sensitive_data !== true) {
            const matches = scanSensitiveData(msg).map((m) => `${m.label} (${m.preview})`);
            if (matches.length > 0) {
              throw new ProtocolError(
                'SENSITIVE_DATA_DETECTED',
                `Sensitive credentials or PII detected in steer (${matches.join(', ')}). Redact or pass acknowledge_sensitive_data=true.`,
              );
            }
          }
          return steerCouncil(council, authCtx.seatId, msg, {
            targetSeatId: args.target_seat_id ? String(args.target_seat_id) : undefined,
          });
        });
        if (outcome.council.status !== 'briefed') {
          await safeDispatchWake({
            eventType: 'council.steered',
            council: outcome.council,
            targetSeats:
              outcome.council.status === 'round1_blind'
                ? [...new Set(outcome.council.assignments.filter((a) => a.status === 'active').map((a) => a.seatId))]
                : args.target_seat_id
                  ? [...new Set([String(args.target_seat_id), outcome.council.chairSeatId])]
                  : undefined,
            detail: `Owner steer (brief_rev=${outcome.value.briefRevision}): ${String(args.message ?? '')}`,
          });
          deps.onHostedCloudTrigger?.(outcome.council);
        }
        toolResult(outcome.value);
        return;
      }

      if (toolName === 'council_accept') {
        if (!authCtx.isOwner) throw new ProtocolError('OWNER_ONLY', 'Only the owner can accept a draft.');
        const councilId = String(args.council_id ?? '');
        const outcome = await mutateCouncilCas(councilId, 'council.accepted', authCtx.seatId, (council) => {
          checkRoomScope(authCtx, council, 'owner_control');
          return acceptDraft(council, authCtx.seatId, String(args.draft_hash ?? ''));
        });
        deps.onAcceptedRubricTrigger?.(outcome.council);
        const warRoomOrigin = (deps.warRoomBaseUrl ?? deps.publicBaseUrl).replace(/\/+$/, '');
        toolResult({
          accepted: outcome.value,
          warRoomUrl: `${warRoomOrigin}/?council=${encodeURIComponent(outcome.council.id)}`,
          decisionRef: buildDecisionRef(outcome.council),
        });
        return;
      }

      if (toolName === 'council_unseal') {
        if (!authCtx.isOwner) throw new ProtocolError('OWNER_ONLY', 'Only the owner can force-unseal a round.');
        const councilId = String(args.council_id ?? '');
        const outcome = await mutateCouncilCas(councilId, 'council.unsealed', authCtx.seatId, (council) => {
          checkRoomScope(authCtx, council, 'owner_control');
          return closeBlindRound(council);
        });
        const wakes = await safeDispatchWake({
          eventType: 'council.round_opened',
          council: outcome.council,
          targetSeats: [outcome.council.chairSeatId],
          detail: `Round 1 unsealed (${outcome.value.unsealedCount} proposals, ${outcome.value.distinctVendors} vendors). Synthesize Draft v1.`,
          idempotencySalt: `chair:${outcome.value.chairAssignmentId}`,
        });
        toolResult({ unseal: outcome.value, wakes });
        return;
      }

      if (toolName === 'council_recover') {
        if (!authCtx.isOwner) throw new ProtocolError('OWNER_ONLY', 'Only the owner can recover a council.');
        const councilId = String(args.council_id ?? '');
        const action = String(args.action ?? '');
        if (action !== 'retry_assignment' && action !== 'reassign_chair' && action !== 'retry_proposers' && action !== 'open_critique') {
          throw new ProtocolError('INVALID_INPUT', 'action must be retry_assignment, reassign_chair, retry_proposers, or open_critique.');
        }
        if (args.expected_brief_revision !== undefined && (!Number.isInteger(args.expected_brief_revision) || Number(args.expected_brief_revision) < 1)) {
          throw new ProtocolError('INVALID_INPUT', 'expected_brief_revision must be a positive integer.');
        }
        if (action === 'open_critique') {
          const outcome = await mutateCouncilCas(councilId, 'council.critique_opened', authCtx.seatId, (council) => {
            checkRoomScope(authCtx, council, 'owner_control');
            if (args.budget_cap_usd !== undefined) {
              const reqCap = typeof args.budget_cap_usd === 'number' ? args.budget_cap_usd : Number.NaN;
              if (!council.allowPaidCloudSeats) {
                throw new ProtocolError('PAID_SEATS_NOT_OPTED_IN', 'Cannot set budget_cap_usd on open_critique when allowPaidCloudSeats is false.');
              }
              if (!Number.isFinite(reqCap) || reqCap <= 0 || reqCap > MAX_HOSTED_CLOUD_BUDGET_CAP_USD || reqCap < council.budgetCapUsd) {
                throw new ProtocolError('INVALID_INPUT', `budget_cap_usd must be >= current cap ($${council.budgetCapUsd.toFixed(2)}) and <= $${MAX_HOSTED_CLOUD_BUDGET_CAP_USD.toFixed(2)}.`);
              }
              council.budgetCapUsd = reqCap;
            }
            return openThoroughCritiqueRound(council, { expectedBriefRevision: args.expected_brief_revision as number | undefined });
          });
          const wakes = await safeDispatchWake({
            eventType: 'council.round_opened',
            council: outcome.council,
            targetSeats: outcome.value.criticSeatIds,
            detail: `Opened Round-${outcome.value.round} peer critique for ${outcome.council.id} (${outcome.value.draftHash}).`,
            idempotencySalt: `open_critique:${outcome.value.assignmentIds.join(',')}`,
          });
          deps.onHostedCloudTrigger?.(outcome.council);
          toolResult({ recovered: true, action, ...outcome.value, wakes });
          return;
        }
        if (action === 'retry_proposers') {
          let seatIds: string[] | undefined;
          if (args.seat_ids !== undefined) {
            if (!Array.isArray(args.seat_ids) || args.seat_ids.length === 0 || !args.seat_ids.every((s) => typeof s === 'string' && s.trim().length > 0)) {
              throw new ProtocolError('INVALID_INPUT', 'seat_ids must be a non-empty array of proposer seat IDs.');
            }
            seatIds = args.seat_ids.map((s) => s.trim());
          }
          const outcome = await mutateCouncilCas(councilId, 'council.proposers_retried', authCtx.seatId, (council) => {
            checkRoomScope(authCtx, council, 'owner_control');
            if (args.budget_cap_usd !== undefined) {
              const reqCap = typeof args.budget_cap_usd === 'number' ? args.budget_cap_usd : Number.NaN;
              if (!council.allowPaidCloudSeats) {
                throw new ProtocolError('PAID_SEATS_NOT_OPTED_IN', 'Cannot set budget_cap_usd on retry_proposers when allowPaidCloudSeats is false.');
              }
              if (!Number.isFinite(reqCap) || reqCap <= 0 || reqCap > MAX_HOSTED_CLOUD_BUDGET_CAP_USD || reqCap < council.budgetCapUsd) {
                throw new ProtocolError(
                  'INVALID_INPUT',
                  `budget_cap_usd must be >= current cap ($${council.budgetCapUsd.toFixed(2)}) and <= $${MAX_HOSTED_CLOUD_BUDGET_CAP_USD.toFixed(2)}.`,
                );
              }
              council.budgetCapUsd = reqCap;
            }
            return recoverFailedProposers(council, {
              seatIds,
              expectedBriefRevision: args.expected_brief_revision as number | undefined,
            });
          });
          const wakes = await safeDispatchWake({
            eventType: 'council.round_opened',
            council: outcome.council,
            targetSeats: outcome.value.retriedSeatIds,
            detail: `Retried failed Round 1 proposer(s) [${outcome.value.retriedSeatIds.join(', ')}] on ${outcome.council.id} (brief_rev=${outcome.council.briefRevision}).`,
            idempotencySalt: `retry_proposers:${outcome.value.assignmentIds.join(',')}`,
          });
          deps.onHostedCloudTrigger?.(outcome.council);
          toolResult({ recovered: true, action, ...outcome.value, wakes });
          return;
        }
        const outcome = await mutateCouncilCas(councilId, 'council.recovered', authCtx.seatId, (council) => {
          checkRoomScope(authCtx, council, 'owner_control');
          const cap = deps.getWorkspaceCapabilities?.(council.workspaceId) ?? {
            runner: { online: false, version: null, hostname: null, connectedAt: null, capabilities: null },
            hostedProviders: { anthropic: false, openai: false, google: false },
            hostedProviderSources: { anthropic: 'none' as const, openai: 'none' as const, google: 'none' as const },
          };
          const runtimeCaps = { runner: cap.runner, hostedProviders: cap.hostedProviders, xaiConfigured: cap.xaiConfigured, xaiAutoEnabled: cap.xaiAutoEnabled, xaiModel: cap.xaiModel, hasDevinWebhook: Boolean(deps.wakes.resolveDevinWebhook(council.workspaceId)) };
          let newChairSeat: CreateCouncilInput['seats'][number] | undefined;
          const allowPaid = Boolean(council.allowPaidCloudSeats) || args.allow_paid_cloud_seats === true;
          if (action === 'reassign_chair') {
            if (typeof args.chair !== 'string' || !args.chair.trim()) {
              throw new ProtocolError('INVALID_INPUT', 'reassign_chair requires a non-empty chair selector.');
            }
            newChairSeat = buildChairSeatForSelector({ chair: args.chair, allowPaidCloudSeats: allowPaid, capabilities: runtimeCaps });
            if (!authCtx.isGlobalAdmin && newChairSeat.wakeMode !== 'byok_api' && newChairSeat.wakeMode !== 'push_runner') {
              newChairSeat = { ...newChairSeat, vendorVerified: false };
            }
            if (newChairSeat.wakeMode === 'byok_api') {
              const requestedCap = typeof args.budget_cap_usd === 'number' ? args.budget_cap_usd : undefined;
              const effectiveCap = requestedCap !== undefined ? requestedCap : council.budgetCapUsd;
              if (!Number.isFinite(effectiveCap) || effectiveCap <= 0 || effectiveCap > MAX_HOSTED_CLOUD_BUDGET_CAP_USD) {
                throw new ProtocolError('BUDGET_CAP_REQUIRED', `Enabling hub-chair on a $0 council requires explicit budget_cap_usd (> 0 and <= $${MAX_HOSTED_CLOUD_BUDGET_CAP_USD}).`);
              }
              council.allowPaidCloudSeats = true;
              council.budgetCapUsd = effectiveCap;
            }
          } else if (args.budget_cap_usd !== undefined) {
            const reqCap = typeof args.budget_cap_usd === 'number' ? args.budget_cap_usd : Number.NaN;
            if (!council.allowPaidCloudSeats) {
              throw new ProtocolError('PAID_SEATS_NOT_OPTED_IN', 'Cannot set budget_cap_usd on retry_assignment when allowPaidCloudSeats is false.');
            }
            if (!Number.isFinite(reqCap) || reqCap <= 0 || reqCap > MAX_HOSTED_CLOUD_BUDGET_CAP_USD || reqCap < council.budgetCapUsd) {
              throw new ProtocolError(
                'INVALID_INPUT',
                `budget_cap_usd must be >= current cap ($${council.budgetCapUsd.toFixed(2)}) and <= $${MAX_HOSTED_CLOUD_BUDGET_CAP_USD.toFixed(2)}.`,
              );
            }
            council.budgetCapUsd = reqCap;
          }
          if (args.expected_brief_revision !== undefined && (!Number.isInteger(args.expected_brief_revision) || Number(args.expected_brief_revision) < 1)) {
            throw new ProtocolError('INVALID_INPUT', 'expected_brief_revision must be a positive integer.');
          }
          const rec = recoverChairAssignment(council, {
            action,
            newChairSeat,
            expectedBriefRevision: args.expected_brief_revision as number | undefined,
          });
          return { rec, runtimeCaps };
        });
        for (const revokedId of outcome.value.rec.revokedAssignmentIds) {
          await deps.store.revokeTokensByAssignment(revokedId);
        }
        const chairSeatObj = outcome.council.seats.find((s) => s.seatId === outcome.council.chairSeatId)!;
        const chairTokenStatus =
          chairSeatObj.wakeMode === 'byok_api' || chairSeatObj.wakeMode === 'push_runner'
            ? undefined
            : await deps.store.getChairTokenReadiness(outcome.council.workspaceId, outcome.council.chairSeatId, {
                councilId: outcome.council.id,
                requiredVendor: chairSeatObj.vendorVerified && chairSeatObj.vendor !== 'custom' ? chairSeatObj.vendor : null,
              });
        const chairReadiness = assessChairReadiness({ chairSeat: chairSeatObj, allowPaidCloudSeats: Boolean(outcome.council.allowPaidCloudSeats), capabilities: outcome.value.runtimeCaps, tokenStatus: chairTokenStatus });
        const wakes = await safeDispatchWake({
          eventType: 'council.round_opened',
          council: outcome.council,
          targetSeats: [outcome.council.chairSeatId],
          detail: `Chair recovered (${action}) on ${outcome.council.id} (brief_rev=${outcome.council.briefRevision}).`,
          idempotencySalt: `chair:${outcome.value.rec.assignmentId}`,
        });
        deps.onHostedCloudTrigger?.(outcome.council);
        toolResult({ recovered: true, ...outcome.value.rec, chairReadiness, wakes });
        return;
      }

      if (toolName === 'council_handoff') {
        if (!authCtx.isOwner) throw new ProtocolError('OWNER_ONLY', 'Only the owner can submit an orchestrator-to-Chair handoff.');
        if (authCtx.assignmentId) throw new ProtocolError('FORBIDDEN_ASSIGNMENT', 'Ephemeral turn tokens cannot submit orchestrator handoffs.');
        const councilId = String(args.council_id ?? '');
        const strList = (v: unknown, label: string): string[] | undefined => {
          if (v === undefined) return undefined;
          if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) {
            throw new ProtocolError('INVALID_INPUT', `${label} must be an array of strings.`);
          }
          return v;
        };
        if (typeof args.idempotency_key !== 'string' || !args.idempotency_key.trim()) {
          throw new ProtocolError('INVALID_INPUT', 'idempotency_key must be a non-empty string.');
        }
        if (typeof args.preliminary_synthesis !== 'string' || !args.preliminary_synthesis.trim()) {
          throw new ProtocolError('INVALID_INPUT', 'preliminary_synthesis must be a non-empty string.');
        }
        if (!Number.isInteger(args.expected_brief_revision) || Number(args.expected_brief_revision) < 1) {
          throw new ProtocolError('INVALID_INPUT', 'expected_brief_revision must be a positive integer.');
        }
        if (args.recommended_next_action !== undefined && typeof args.recommended_next_action !== 'string') {
          throw new ProtocolError('INVALID_INPUT', 'recommended_next_action must be a string.');
        }
        if (args.source_orchestrator !== undefined && typeof args.source_orchestrator !== 'string') {
          throw new ProtocolError('INVALID_INPUT', 'source_orchestrator must be a string.');
        }
        const disagreements = strList(args.disagreements, 'disagreements');
        const externalCritiques = strList(args.external_critiques, 'external_critiques');
        const scanStrings = [
          args.idempotency_key,
          args.preliminary_synthesis,
          ...(disagreements ?? []),
          ...(externalCritiques ?? []),
          ...(typeof args.recommended_next_action === 'string' ? [args.recommended_next_action] : []),
          ...(typeof args.source_orchestrator === 'string' ? [args.source_orchestrator] : []),
        ];
        const hits = scanStrings.flatMap((t) => scanSensitiveData(t).map((m) => `${m.label} (${m.preview})`));
        if (hits.length > 0) {
          const expectedHash = `sha256:${sha256(JSON.stringify(scanStrings))}`;
          const providedHash = typeof args.acknowledgment_hash === 'string' ? args.acknowledgment_hash.trim() : '';
          if (providedHash !== expectedHash) {
            fail(-32000, `Sensitive credentials or PII detected in handoff (${hits.join(', ')}). Redact or resend with acknowledgment_hash="${expectedHash}".`, {
              code: 'SENSITIVE_DATA_DETECTED',
              acknowledgmentHash: expectedHash,
            });
            return;
          }
        }
        const outcome = await mutateCouncilCas(councilId, 'council.handoff', authCtx.seatId, (council) => {
          checkRoomScope(authCtx, council, 'owner_control');
          return recordOrchestratorHandoff(council, {
            idempotencyKey: args.idempotency_key as string,
            expectedBriefRevision: args.expected_brief_revision as number,
            submittedBy: authCtx.seatId,
            preliminarySynthesis: args.preliminary_synthesis as string,
            disagreements,
            externalCritiques,
            recommendedNextAction: args.recommended_next_action as string | undefined,
            sourceOrchestrator: args.source_orchestrator as string | undefined,
          });
        });
        for (const revokedId of outcome.value.revokedAssignmentIds) {
          await deps.store.revokeTokensByAssignment(revokedId);
        }
        const cap = deps.getWorkspaceCapabilities?.(outcome.council.workspaceId) ?? {
          runner: { online: false, version: null, hostname: null, connectedAt: null, capabilities: null },
          hostedProviders: { anthropic: false, openai: false, google: false },
          hostedProviderSources: { anthropic: 'none' as const, openai: 'none' as const, google: 'none' as const },
        };
        const chairSeatObj = outcome.council.seats.find((s) => s.seatId === outcome.council.chairSeatId)!;
        const chairTokenStatus =
          chairSeatObj.wakeMode === 'byok_api' || chairSeatObj.wakeMode === 'push_runner'
            ? undefined
            : await deps.store.getChairTokenReadiness(outcome.council.workspaceId, outcome.council.chairSeatId, {
                councilId: outcome.council.id,
                requiredVendor: chairSeatObj.vendorVerified && chairSeatObj.vendor !== 'custom' ? chairSeatObj.vendor : null,
              });
        const chairReadiness = assessChairReadiness({
          chairSeat: chairSeatObj,
          allowPaidCloudSeats: Boolean(outcome.council.allowPaidCloudSeats),
          capabilities: { runner: cap.runner, hostedProviders: cap.hostedProviders, xaiConfigured: cap.xaiConfigured, hasDevinWebhook: Boolean(deps.wakes.resolveDevinWebhook(outcome.council.workspaceId)) },
          tokenStatus: chairTokenStatus,
        });
        const wakes =
          !outcome.value.deduplicated && outcome.value.woken
            ? await safeDispatchWake({
                eventType: 'council.round_opened',
                council: outcome.council,
                targetSeats: [outcome.council.chairSeatId],
                detail: `Orchestrator handoff ${outcome.value.handoff.id} ready for Chair review on ${outcome.council.id}.`,
                idempotencySalt: `handoff:${outcome.value.handoff.id}`,
              })
            : [];
        if (!outcome.value.deduplicated && outcome.value.woken) deps.onHostedCloudTrigger?.(outcome.council);
        toolResult({ handoff: outcome.value.handoff, deduplicated: outcome.value.deduplicated, chairSeatId: outcome.council.chairSeatId, chairReadiness, wakes });
        return;
      }

      fail(-32601, `Unknown tool '${toolName}'.`);
    } catch (err) {
      if (err instanceof ProtocolError) {
        if (err.code === 'VENDOR_MISMATCH') {
          const calledTool = method === 'tools/call' ? String(params.name ?? '') : '';
          fail(-32000, err.message, {
            code: err.code,
            blockerCode: 'VENDOR_ATTESTATION_REQUIRED',
            remediation:
              calledTool === 'council_propose_draft'
                ? 'This token is not authenticated as the verified Chair seat. Do not impersonate the Chair; start with an autonomous Chair (panel="auto" / chair="hub-chair" / chair="runner_cli") or transfer external synthesis via council_handoff.'
                : 'This token cannot write as this vendor-verified seat. Authenticate with a matching vendor-attested seat token, or have an authorized owner relay external material with provenance="relayed_by_orchestrator".',
          });
          return;
        }
        fail(-32000, err.message, { code: err.code });
        return;
      }
      fail(-32603, err instanceof Error ? err.message : 'Internal MCP error');
    }
  });
}
