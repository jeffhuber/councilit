import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { acceptDraft, buildCouncilReadout, closeBlindRound, createCouncil, proposeDraft, submitContribution } from '@councilit/shared';
import { createHubApp, type HubInstance } from '../src/server.js';
import { MemoryCouncilStore } from '../src/store.js';

describe('Canonical Readout Engine (.md & .pdf exports)', () => {
  let hub: HubInstance | null = null;
  const adminHeaders = { Authorization: 'Bearer owner-secret' };

  afterEach(async () => {
    if (hub) {
      await hub.close();
      hub = null;
    }
  });

  function buildSampleCouncil(sealedOnly = false) {
    const council = createCouncil({
      id: 'CI-EXPORT-1',
      workspaceId: 'personal',
      title: 'Dual-Arm Tabletop Robot Choice',
      problem: 'Select the best dual-arm robot platform under $12,000.',
      constraints: ['Budget <= $12,000', 'Fits 4ft bench'],
      chairSeatId: 'hub-chair',
      seats: [
        { seatId: 'hub-chair', displayName: 'Hub Chair', vendor: 'anthropic', wakeMode: 'manual', role: 'chair' },
        { seatId: 'seat-claude', displayName: 'Claude', vendor: 'anthropic', wakeMode: 'manual', role: 'proposer' },
        { seatId: 'seat-openai', displayName: 'OpenAI', vendor: 'openai', wakeMode: 'manual', role: 'proposer' },
      ],
    });
    submitContribution(council, {
      seatId: 'seat-claude',
      expectedBriefRevision: 1,
      kind: 'proposal',
      summary: 'Pick 2x I2RT YAM Standard.',
      body: 'SECRET_BLIND_BODY_CLAUDE: YAM offers best cost/repeatability ratio.',
      findings: sealedOnly
        ? [{ severity: 'P1', summary: 'SECRET_SEALED_FINDING', evidence: 'hidden', proposedFix: 'keep sealed', citedUrls: [] }]
        : [],
    });
    if (sealedOnly) return council;

    submitContribution(council, {
      seatId: 'seat-openai',
      expectedBriefRevision: 1,
      kind: 'proposal',
      summary: 'Pick 2x I2RT YAM with repeatability test.',
      body: 'OpenAI analysis recommending YAM with a pre-purchase test.',
    });
    if (council.status === 'round1_blind') closeBlindRound(council);
    const draft = proposeDraft(council, {
      chairSeatId: 'hub-chair',
      expectedBriefRevision: 1,
      markdown: '### Primary Recommendation\n\nChoose **2x I2RT YAM Standard**.\n\n| Option | Price |\n| :--- | :--- |\n| I2RT YAM | $10,800 |',
      whatCouldChange: 'Lead times exceeding 8 weeks.',
      versionNote: 'Initial synthesis',
    });
    acceptDraft(council, 'owner', draft.draftHash);
    return council;
  }

  it('builds deterministic executive brief and dossier readouts and redacts sealed Round 1 proposals', () => {
    const sealedCouncil = buildSampleCouncil(true);
    const sealedDossier = buildCouncilReadout(sealedCouncil, { mode: 'dossier' });
    expect(sealedDossier.markdown).not.toContain('SECRET_BLIND_BODY_CLAUDE');
    expect(sealedDossier.markdown).not.toContain('SECRET_SEALED_FINDING');
    expect(sealedDossier.markdown).not.toContain('seat-claude');
    expect(sealedDossier.markdown).toContain('server-sealed');
    expect(sealedDossier.markdown).toContain('withheld while Blind Round 1 is sealed');

    const acceptedCouncil = buildSampleCouncil(false);
    const execReadout = buildCouncilReadout(acceptedCouncil, { mode: 'executive', projectName: 'Robotics Lab' });
    expect(execReadout.filenameSlug).toBe('ci-export-1-executive');
    expect(execReadout.markdown).toContain('personal / Robotics Lab');
    expect(execReadout.markdown).toContain('Primary Recommendation');
    expect(execReadout.markdown).toContain('text_only_no_external_action');
    expect(execReadout.markdown).not.toContain('Independent Round 1 Proposals');

    const fullDossier = buildCouncilReadout(acceptedCouncil, { mode: 'dossier' });
    expect(fullDossier.markdown).toContain('Independent Round 1 Proposals');
    expect(fullDossier.markdown).toContain('SECRET_BLIND_BODY_CLAUDE');
    expect(fullDossier.markdown).toContain('Protocol Audit Trace');
  });

  it('serves authenticated .md and valid .pdf exports and rejects invalid modes', async () => {
    const store = new MemoryCouncilStore();
    const council = buildSampleCouncil(false);
    await store.saveCouncil(council);
    hub = createHubApp({ store, publicBaseUrl: 'http://127.0.0.1:0', ownerAdminKey: 'owner-secret' });
    await new Promise<void>((resolve) => hub!.server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`;

    // Unauthenticated rejected
    expect((await fetch(`${baseUrl}/api/councils/${council.id}/export.md`)).status).toBe(401);
    // Invalid mode rejected
    expect((await fetch(`${baseUrl}/api/councils/${council.id}/export.md?mode=bogus`, { headers: adminHeaders })).status).toBe(400);

    const mdRes = await fetch(`${baseUrl}/api/councils/${council.id}/export.md?mode=dossier`, { headers: adminHeaders });
    expect(mdRes.status).toBe(200);
    expect(mdRes.headers.get('content-type')).toContain('text/markdown');
    expect(mdRes.headers.get('content-disposition')).toContain('ci-export-1-dossier.md');
    expect(await mdRes.text()).toContain('Dual-Arm Tabletop Robot Choice');

    const pdfRes = await fetch(`${baseUrl}/api/councils/${council.id}/export.pdf?mode=executive`, { headers: adminHeaders });
    expect(pdfRes.status).toBe(200);
    expect(pdfRes.headers.get('content-type')).toContain('application/pdf');
    expect(pdfRes.headers.get('content-disposition')).toContain('ci-export-1-executive.pdf');
    const pdfBytes = Buffer.from(await pdfRes.arrayBuffer());
    expect(pdfBytes.subarray(0, 5).toString('ascii')).toBe('%PDF-');
    expect(pdfBytes.length).toBeGreaterThan(1000);

    // Regression: oversized / adversarial repeated delimiters stay bounded without ReDoS or memory blowup
    const { renderReadoutPdf } = await import('../src/pdf.js');
    const adversarial = await renderReadoutPdf(council, {
      filenameSlug: 'adv',
      mode: 'executive',
      title: 'A'.repeat(1000),
      markdown: `${'['.repeat(5000)} ${'**'.repeat(2000)} ${'_'.repeat(2000)}\n${'Long line '.repeat(25000)}`,
    });
    expect(adversarial.subarray(0, 5).toString('ascii')).toBe('%PDF-');
    expect(adversarial.length).toBeLessThan(200_000);
  });
});
