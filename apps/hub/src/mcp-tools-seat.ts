export const MCP_SEAT_TOOLS = [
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
];
