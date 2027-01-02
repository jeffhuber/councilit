import { z } from 'zod';

// Strict 1:1 bijection with uppercase env var segments (no hyphens, no leading/trailing/double underscores).
export const WORKSPACE_ID_PATTERN = /^[a-z0-9](?:[a-z0-9]|_(?=[a-z0-9])){0,31}$/;
export const WorkspaceIdSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(WORKSPACE_ID_PATTERN, 'Workspace ID must be 1-32 lowercase letters/digits with optional single interior underscores');
export type WorkspaceId = z.infer<typeof WorkspaceIdSchema>;

export function formatWorkspaceLabel(id: WorkspaceId): string {
  return id.replace(/_+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

export const ProjectColorSchema = z.enum(['stone', 'terracotta', 'slate', 'forest', 'amber', 'plum']);
export type ProjectColor = z.infer<typeof ProjectColorSchema>;

export interface Project {
  id: string;
  workspaceId: WorkspaceId;
  name: string;
  description: string;
  color: ProjectColor;
  icon: string;
  defaultContext: string;
  defaultConstraints: string[];
  createdAt: string;
  updatedAt: string;
}

export const CreateProjectInputSchema = z.object({
  workspaceId: WorkspaceIdSchema.default('personal'),
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(400).default(''),
  color: ProjectColorSchema.default('stone'),
  icon: z.string().trim().min(1).max(32).default('folder'),
  defaultContext: z.string().trim().max(4000).default(''),
  defaultConstraints: z.array(z.string().trim().min(1).max(300)).max(25).default([]),
});
export type CreateProjectInput = z.input<typeof CreateProjectInputSchema>;

export const UpdateProjectInputSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  description: z.string().trim().max(400).optional(),
  color: ProjectColorSchema.optional(),
  icon: z.string().trim().min(1).max(32).optional(),
  defaultContext: z.string().trim().max(4000).optional(),
  defaultConstraints: z.array(z.string().trim().min(1).max(300)).max(25).optional(),
});
export type UpdateProjectInput = z.input<typeof UpdateProjectInputSchema>;

export const DataClassSchema = z.enum(['public', 'personal_nonsensitive', 'confidential']);
export type DataClass = z.infer<typeof DataClassSchema>;

export const CouncilModeSchema = z.enum(['live', 'overnight']);
export type CouncilMode = z.infer<typeof CouncilModeSchema>;

export const DeliberationDepthSchema = z.enum(['quick', 'thorough']);
export type DeliberationDepth = z.infer<typeof DeliberationDepthSchema>;

export const ProblemCategorySchema = z.enum([
  'consumer',
  'code_review',
  'hardware',
  'strategy',
  'ui_design',
  'general',
]);
export type ProblemCategory = z.infer<typeof ProblemCategorySchema>;

export const CouncilStatusSchema = z.enum([
  'briefed',
  'round1_blind',
  'synthesizing',
  'critiquing',
  'revising',
  'ready_to_accept',
  'needs_evidence',
  'needs_preference',
  'degraded',
  'accepted',
  'killed',
]);
export type CouncilStatus = z.infer<typeof CouncilStatusSchema>;

export const WakeModeSchema = z.enum([
  'push_runner',
  'push_webhook',
  'push_devin_api',
  'push_sep3415',
  'inbox_email',
  'heartbeat',
  'byok_api',
  'manual',
]);
export type WakeMode = z.infer<typeof WakeModeSchema>;

export const SeveritySchema = z.enum(['P0', 'P1', 'P2']);
export type Severity = z.infer<typeof SeveritySchema>;

export const SeatRoleSchema = z.enum(['chair', 'proposer', 'critic', 'verifier']);
export type SeatRole = z.infer<typeof SeatRoleSchema>;

export const SeatConfigSchema = z.object({
  seatId: z.string().trim().min(1).regex(/^[^:]+$/, 'seatId must not contain ":"'),
  displayName: z.string().trim().min(1),
  vendor: z.string().trim().min(1),
  vendorVerified: z.boolean().optional(),
  modelId: z.string().default('vendor-managed'),
  wakeMode: WakeModeSchema,
  role: SeatRoleSchema.default('proposer'),
  leaseSeconds: z.number().int().positive().default(900),
});
export type SeatConfig = z.infer<typeof SeatConfigSchema>;

export const FindingInputSchema = z.object({
  id: z.string().trim().min(1).optional(),
  severity: SeveritySchema,
  summary: z.string().min(1),
  evidence: z.string().min(1),
  proposedFix: z.string().min(1),
  citedUrls: z.array(z.string()).default([]),
});
export type FindingInput = z.infer<typeof FindingInputSchema>;

export interface PrecheckResult {
  urlsChecked: number;
  urlsPassed: number;
  pricesParsed: number;
  warnings: string[];
}

export interface Finding {
  id: string;
  councilId: string;
  round: number;
  briefRevision: number;
  draftVersion: number;
  seatId: string;
  vendor: string;
  modelId: string;
  severity: Severity;
  summary: string;
  evidence: string;
  proposedFix: string;
  citedUrls: string[];
  precheck: PrecheckResult;
  status: 'open' | 'accepted' | 'rejected';
  dispositionReason?: string;
  resolvedInDraftVersion?: number;
  createdAt: string;
}

export const DispositionInputSchema = z.object({
  findingId: z.string().min(1),
  decision: z.enum(['accepted', 'rejected']),
  reason: z.string().min(3),
  preservedSeverity: SeveritySchema.optional(),
});
export type DispositionInput = z.infer<typeof DispositionInputSchema>;

export interface Assignment {
  id: string;
  councilId: string;
  seatId: string;
  round: number;
  phase: 'round1_blind' | 'synthesizing' | 'critiquing' | 'revising';
  briefRevision: number;
  draftHash: string | null;
  attemptId: string;
  status: 'pending' | 'active' | 'completed' | 'revoked' | 'timed_out';
  leaseExpiresAt: string;
  createdAt: string;
  completedAt?: string;
  cursor?: number;
}

export const ContributionProvenanceSchema = z.enum([
  'verified_vendor',
  'execution_receipt',
  'relayed_by_orchestrator',
  'unverified_direct',
]);
export type ContributionProvenance = z.infer<typeof ContributionProvenanceSchema>;

export const ExternalContributionMetadataSchema = z
  .object({
    sourceOrchestrator: z.string().trim().min(1).max(120).optional(),
    sourceHarness: z.string().trim().min(1).max(120).optional(),
    claimedParticipant: z.string().trim().min(1).max(120).optional(),
    claimedModel: z.string().trim().min(1).max(120).optional(),
    observedModel: z.string().trim().min(1).max(120).optional(),
    originalTimestamp: z.string().trim().min(1).max(64).optional(),
    sourceRef: z.string().trim().min(1).max(300).optional(),
  })
  .strict();
export type ExternalContributionMetadata = z.infer<typeof ExternalContributionMetadataSchema>;

export type AssuranceLevel =
  | 'verified_council'
  | 'hybrid_council'
  | 'externally_deliberated_chair_reviewed'
  | 'advisory_insufficient_quorum';

export interface Contribution {
  id: string;
  councilId: string;
  assignmentId: string;
  seatId: string;
  actorName?: string;
  vendor: string;
  vendorVerified?: boolean;
  provenance?: ContributionProvenance;
  externalMetadata?: ExternalContributionMetadata;
  modelId: string;
  round: number;
  briefRevision: number;
  draftHash?: string | null;
  kind: 'proposal' | 'critique' | 'sign_off' | 'answer' | 'owner_steer' | 'system';
  summary: string;
  body: string;
  artifactHtml?: string;
  contentHash: string;
  sealed: boolean;
  stale: boolean;
  staleReason?: string;
  findings: Finding[];
  createdAt: string;
  cursor: number;
}

export interface DraftVersion {
  version: number;
  councilId: string;
  briefRevision: number;
  chairSeatId: string;
  chairVendorVerified?: boolean;
  markdown: string;
  artifactHtml?: string;
  whatCouldChange: string;
  versionNote: string;
  draftHash: string;
  dispositions: Array<{
    findingId: string;
    severity: Severity;
    decision: 'accepted' | 'rejected';
    reason: string;
  }>;
  gateOutcomeHint?: 'ready_to_accept' | 'needs_evidence' | 'needs_preference';
  cursor?: number;
  createdAt: string;
}

export interface OwnerQueueItem {
  id: string;
  councilId: string;
  seatId: string;
  question: string;
  actionType: 'decision' | 'approval' | 'clarification' | 'external_action_proposal';
  status: 'open' | 'answered' | 'dismissed';
  answer?: string;
  createdAt: string;
  answeredAt?: string;
}

export type HandoffStatus = 'received' | 'assigned' | 'read' | 'acted_on';

export interface HandoffRecord {
  id: string;
  councilId: string;
  briefRevision: number;
  idempotencyKey: string;
  payloadHash: string;
  submittedBy: string;
  targetChairSeatId: string;
  preliminarySynthesis: string;
  disagreements: string[];
  externalCritiques: string[];
  recommendedNextAction: string;
  sourceOrchestrator?: string;
  status: HandoffStatus;
  assignmentId: string | null;
  draftVersion?: number;
  cursor?: number;
  createdAt: string;
  readAt?: string;
  actedAt?: string;
}

export interface HandoffTraceEntry {
  id: string;
  councilId: string;
  seatId: string;
  round: number;
  stage: 'posted' | 'wake_sent' | 'read' | 'replied' | 'timed_out' | 'skipped';
  detail: string;
  createdAt: string;
}

export const MAX_ATTACHMENTS_PER_COUNCIL = 200;
export const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024; // 50 MB raw upload per file
export const MAX_NORMALIZED_ATTACHMENT_BYTES = 4 * 1024 * 1024; // 4 MB stored per image (stays under Anthropic's 5 MB image limit)
export const MAX_COUNCIL_ATTACHMENTS_BYTES = 250 * 1024 * 1024; // 250 MB stored total per council

export const EvidenceTierSchema = z.enum(['required', 'supporting']);
export type EvidenceTier = z.infer<typeof EvidenceTierSchema>;

export const EvidenceSourceRefSchema = z
  .object({
    type: z.enum(['upload', 'url', 'github']),
    repo: z.string().trim().min(1).max(160).optional(),
    commitSha: z
      .string()
      .trim()
      .regex(/^[0-9a-f]{7,40}$/i, 'commitSha must be 7-40 hex chars')
      .optional(),
    path: z.string().trim().min(1).max(300).optional(),
    url: z.string().trim().min(1).max(500).optional(),
  })
  .strict();
export type EvidenceSourceRef = z.infer<typeof EvidenceSourceRefSchema>;

export type EvidenceStatus = 'ready' | 'truncated' | 'failed';

export const VISION_IMAGE_MIMES = ['image/jpeg', 'image/png', 'image/webp'] as const;
export type VisionImageMime = (typeof VISION_IMAGE_MIMES)[number];

export const TEXT_ATTACHMENT_MIMES = [
  'text/html',
  'text/plain',
  'text/markdown',
  'text/css',
  'text/csv',
  'text/tab-separated-values',
  'text/xml',
  'application/xml',
  'text/yaml',
  'application/x-yaml',
  'application/rtf',
  'application/json',
  'image/svg+xml',
] as const;
export type TextAttachmentMime = (typeof TEXT_ATTACHMENT_MIMES)[number];

export const PDF_ATTACHMENT_MIMES = ['application/pdf'] as const;
export type PdfAttachmentMime = (typeof PDF_ATTACHMENT_MIMES)[number];

export const ALLOWED_ATTACHMENT_MIMES = [
  ...VISION_IMAGE_MIMES,
  ...TEXT_ATTACHMENT_MIMES,
  ...PDF_ATTACHMENT_MIMES,
] as const;
export type AllowedAttachmentMime = (typeof ALLOWED_ATTACHMENT_MIMES)[number];

export const AttachmentUploadInputSchema = z
  .object({
    filename: z.string().trim().min(1).max(160),
    mimeType: z.enum(ALLOWED_ATTACHMENT_MIMES),
    contentBase64: z.string().trim().min(1).max(Math.ceil(MAX_ATTACHMENT_BYTES * 1.45)),
    restrictedSeats: z.array(z.string().trim().min(1)).max(20).nullable().optional(),
    tier: EvidenceTierSchema.optional(),
    sourceRef: EvidenceSourceRefSchema.optional(),
  })
  .strict();
export type AttachmentUploadInput = z.infer<typeof AttachmentUploadInputSchema>;

export interface CouncilAttachment {
  id: string;
  councilId: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  dataClass: DataClass;
  restrictedSeats: string[] | null;
  tier?: EvidenceTier;
  sourceRef?: EvidenceSourceRef;
  evidenceStatus?: EvidenceStatus;
  extractedChars?: number;
  pageCount?: number;
  originalSizeBytes?: number;
  normalized?: boolean;
  extractedMarkdown?: string;
  transcript?: string;
  pageImagePaths: string[];
  exifStripped: boolean;
  piiScreened?: boolean;
  createdAt: string;
}

export interface SeatRunMetrics {
  councilId: string;
  category: ProblemCategory;
  seatId: string;
  vendor: string;
  modelId: string;
  wakeMode: WakeMode;
  latencyMs: number | null;
  costUsd: number;
  costAcus: number;
  timedOut: boolean;
  citationsChecked: number;
  citationsPassed: number;
  p0Raised: number;
  p0Accepted: number;
  p1Raised: number;
  p1Accepted: number;
  soloCatches: number;
  blindWinner: boolean;
}

export interface SeatEvaluation {
  id: string;
  councilId: string;
  seatId: string;
  vendor: string;
  modelId: string;
  category: ProblemCategory;
  evaluatorType: 'owner_blind_vote' | 'cross_vendor_rubric';
  evaluatorId?: string;
  evaluatorName?: string;
  judgeModelId?: string;
  blindWinner: boolean;
  scores?: {
    accuracy: number;
    alpha: number;
    critique: number;
    discipline: number;
    overall: number;
  };
  notes?: string;
  createdAt: string;
}

export const RubricScoreEntrySchema = z
  .object({
    seatId: z.string().trim().min(1),
    accuracy: z.number().min(1).max(10),
    alpha: z.number().min(1).max(10),
    critique: z.number().min(1).max(10),
    discipline: z.number().min(1).max(10),
    notes: z.string().trim().max(400).optional(),
  })
  .strict();
export type RubricScoreEntry = z.infer<typeof RubricScoreEntrySchema>;

export const RubricJudgeResponseSchema = z
  .object({
    evaluations: z.array(RubricScoreEntrySchema).min(1).max(20),
  })
  .strict();

export type AnalyticsWindow = '7d' | '30d' | 'all';
export type AnalyticsScope = 'me' | 'workspace' | 'global';

export interface CouncilParticipantScore {
  seatId: string;
  vendor: string;
  modelId: string;
  role: string;
  rubricOverall: number | null;
  rubricAccuracy: number | null;
  rubricAlpha: number | null;
  rubricCritique: number | null;
  rubricDiscipline: number | null;
  p0p1Raised: number;
  p0p1Accepted: number;
  soloCatches: number;
  blindWinner: boolean;
  costUsd: number;
  contributionScore: number;
}

export interface CouncilDeltaSummary {
  verdict: 'material_improvement' | 'corroborated' | 'single_perspective' | 'in_progress';
  headline: string;
  highlights: string[];
  distinctVendors: number;
  proposalsCount: number;
  critiqueCount: number;
  p0p1Caught: number;
  p0p1Accepted: number;
  soloCatches: number;
  draftRevisions: number;
  dissentPreservedCount: number;
  blindWinnerSeatId: string | null;
  topContributorSeatId: string | null;
  participantScores: CouncilParticipantScore[];
}

export interface LeaderboardRow {
  seatId: string;
  vendor: string;
  modelId: string;
  councilsParticipated: number;
  blindWins: number;
  blindWinRate: number;
  p0p1Raised: number;
  p0p1Accepted: number;
  p0p1AcceptRate: number;
  soloCatches: number;
  citationPassRate: number | null;
  onTimeRate: number;
  medianLatencyMs: number | null;
  totalCostUsd: number;
  avgRubricOverall: number | null;
  avgRubricAccuracy?: number | null;
  avgRubricAlpha?: number | null;
  avgRubricCritique?: number | null;
  avgRubricDiscipline?: number | null;
  rubricCount?: number;
}

export const OutcomeRetroRatingSchema = z.enum(['held_up', 'mixed', 'reversed']);
export type OutcomeRetroRating = z.infer<typeof OutcomeRetroRatingSchema>;

export interface OutcomeRetro {
  rating: OutcomeRetroRating;
  notes?: string;
  ratedAt: string;
  ratedBy: string;
  ratedByName?: string;
}

export const DecisionImpactSchema = z.enum(['changed', 'refined', 'confirmed', 'no_impact']);
export type DecisionImpact = z.infer<typeof DecisionImpactSchema>;

export interface DecisionImpactRecord {
  impact: DecisionImpact;
  recordedAt: string;
  actorId?: string;
  actorName?: string;
}

export interface DecisionRoiSummary {
  totalCouncils: number;
  acceptedCouncils: number;
  critiquedCouncils: number;
  p0p1RevisionLiftCount: number;
  p0p1RevisionLiftRate: number | null;
  uniqueCatchCount: number;
  totalSpendUsd: number;
  avgCostPerVerifiedDecisionUsd: number | null;
  medianTurnaroundSec: number | null;
  attentionCompressionRatio: number | null;
  retro: {
    totalRated: number;
    heldUp: number;
    mixed: number;
    reversed: number;
    heldUpRate: number | null;
  };
}

export type SeatLimitationCode =
  | 'PROVIDER_PAGE_LIMIT'
  | 'PROVIDER_SIZE_LIMIT'
  | 'PROVIDER_MEDIA_CAP'
  | 'UNSUPPORTED_MEDIA'
  | 'CONTEXT_OVERFLOW';

export interface SeatLimitation {
  seatId: string;
  vendor: string;
  code: SeatLimitationCode;
  disposition: 'degraded_fallback' | 'declined_participation';
  attachmentIds: string[];
  message: string;
  briefRevision?: number;
  manifestRevision?: number;
  recordedAt: string;
}

export interface Council {
  id: string;
  workspaceId: WorkspaceId;
  projectId?: string | null;
  parentCouncilId?: string | null;
  title: string;
  problem: string;
  category: ProblemCategory;
  dataClass: DataClass;
  mode: CouncilMode;
  deliberationDepth?: DeliberationDepth;
  status: CouncilStatus;
  paused: boolean;
  pausedAt?: string | null;
  archived?: boolean;
  archivedAt?: string | null;
  round: number;
  maxRounds: number;
  quorumCount: number;
  budgetCapUsd: number;
  spentUsd?: number;
  allowPaidCloudSeats?: boolean;
  enableWebGrounding?: boolean;
  briefRevision: number;
  constraints: string[];
  evaluationCriteria: string[];
  criteriaLocked: boolean;
  chairSeatId: string;
  seats: SeatConfig[];
  assignments: Assignment[];
  contributions: Contribution[];
  drafts: DraftVersion[];
  findings: Finding[];
  signOffs: Record<string, { draftHash: string; briefRevision: number; at: string }>;
  ownerQueue: OwnerQueueItem[];
  handoffs?: HandoffRecord[];
  evidenceReconsiderations?: Array<{ id: string; briefRevision: number; evidenceRevision: number; draftVersion: number; mode: 'critiquing' | 'synthesizing'; targetSeatIds: string[]; attachmentIds: string[]; assignmentIndexStart: number }>;
  startIdempotencyKey?: string;
  startPayloadHash?: string;
  initiatingOrchestrator?: string;
  handoffTrace: HandoffTraceEntry[];
  attachments: CouncilAttachment[];
  evidenceRevision?: number;
  seatEvidenceDelivery?: Record<
    string,
    {
      manifestRevision: number;
      deliveredDirectly: string[];
      deliveredViaContactSheet: string[];
      deliveredAsExtractedText?: string[];
      omitted: string[];
    }
  >;
  seatLimitations?: Record<string, SeatLimitation[]>;
  seatCursors: Record<string, number>;
  seatMetrics: Record<string, SeatRunMetrics>;
  evaluations: SeatEvaluation[];
  anonMap: Record<string, string>; // seatId -> "Proposal A"
  accepted?: {
    ownerId: string;
    ownerName?: string;
    draftVersion: number;
    draftHash: string;
    acceptedAt: string;
    scopeNote: 'text_only_no_external_action';
  };
  outcomeRetro?: OutcomeRetro;
  decisionImpact?: DecisionImpactRecord;
  googleDoc?: {
    docId: string;
    lastRevisionId: string;
    lastSyncedDraftHash: string;
    url: string;
  };
  nextCursor: number;
  statusCursor?: number;
  createdAt: string;
  updatedAt: string;
}

export const DEFAULT_HOSTED_CLOUD_BUDGET_CAP_USD = 10;
export const MAX_HOSTED_CLOUD_BUDGET_CAP_USD = 50;

export const CreateCouncilInputSchema = z
  .object({
    id: z.string().trim().min(1).regex(/^[^:]+$/, 'council id must not contain ":"').optional(),
    workspaceId: WorkspaceIdSchema.default('personal'),
    projectId: z.string().trim().min(1).max(64).nullable().optional(),
    parentCouncilId: z.string().trim().min(1).max(64).nullable().optional(),
    title: z.string().min(2),
    problem: z.string().min(5),
    category: ProblemCategorySchema.default('general'),
    dataClass: DataClassSchema.default('personal_nonsensitive'),
    mode: CouncilModeSchema.default('live'),
    deliberationDepth: DeliberationDepthSchema.default('quick'),
    maxRounds: z.number().int().min(1).max(6).optional(),
    quorumCount: z.number().int().min(1).optional(),
    budgetCapUsd: z.number().finite().nonnegative().optional(),
    allowPaidCloudSeats: z.boolean().default(false),
    enableWebGrounding: z.boolean().default(false),
    deferStart: z.boolean().default(false),
    constraints: z.array(z.string()).default([]),
    evaluationCriteria: z.array(z.string()).default([]),
    chairSeatId: z.string().trim().min(1),
    seats: z.array(SeatConfigSchema).min(1),
  })
  .superRefine((val, ctx) => {
    if (val.allowPaidCloudSeats && val.budgetCapUsd !== undefined && val.budgetCapUsd > MAX_HOSTED_CLOUD_BUDGET_CAP_USD) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['budgetCapUsd'],
        message: `budgetCapUsd cannot exceed $${MAX_HOSTED_CLOUD_BUDGET_CAP_USD.toFixed(2)} when allowPaidCloudSeats is enabled.`,
      });
    }
  });
export type CreateCouncilInput = z.input<typeof CreateCouncilInputSchema>;
