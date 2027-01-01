import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { closeBlindRound, proposeDraft, submitContribution } from '@councilit/shared';
import { runCli, type CliDeps } from '../src/cli.js';
import { createHubApp, type HubInstance } from '../src/server.js';
import { MemoryCouncilStore } from '../src/store.js';

const FAKE_ANTHROPIC_KEY = ['sk', 'ant', 'api03-ABCDEF1234567890abcdef1234567890'].join('-');

describe('CLI Front-Door (councilit)', () => {
  let hub: HubInstance | null = null;
  let store: MemoryCouncilStore;
  let baseUrl = '';
  let tempDir: string | null = null;

  async function startLocalHub() {
    store = new MemoryCouncilStore();
    hub = createHubApp({ store, publicBaseUrl: 'http://127.0.0.1:0', ownerAdminKey: 'owner-secret' });
    await new Promise<void>((resolve) => hub!.server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`;
  }

  async function execCli(argv: string[], extra: Partial<CliDeps> = {}) {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(argv, {
      env: { COUNCIL_HUB_URL: baseUrl, COUNCIL_API_TOKEN: 'owner-secret' },
      stdout: (s) => out.push(s), stderr: (s) => err.push(s), sleep: async () => {}, pollIntervalMs: 1, ...extra,
    });
    return { code, stdout: out.join('\n'), stderr: err.join('\n') };
  }

  afterEach(async () => {
    if (hub) { await hub.close(); hub = null; }
    if (tempDir) { await rm(tempDir, { recursive: true, force: true }); tempDir = null; }
  });

  it('rejects insecure non-loopback http:// and refuses sending COUNCIL_OWNER_KEY to default public hub', async () => {
    let fetched = false;
    const noFetch = (async () => { fetched = true; throw new Error('unexpected'); }) as typeof fetch;
    const httpRes = await execCli(['status', 'CI-1'], { env: { COUNCIL_HUB_URL: 'http://example.com', COUNCIL_API_TOKEN: 'tok' }, fetchImpl: noFetch });
    expect(httpRes.code).toBe(1);
    expect(httpRes.stderr).toContain('Refusing insecure http://');
    const ownerRes = await execCli(['status', 'CI-1'], { env: { COUNCIL_OWNER_KEY: 'self-hosted-owner-key' }, fetchImpl: noFetch });
    expect(ownerRes.code).toBe(1);
    expect(ownerRes.stderr).toContain('Refusing to send COUNCIL_OWNER_KEY');
    expect(fetched).toBe(false);
  });

  it('runs start, status, steer, accept (--hash required + stale rejection), and export end-to-end', async () => {
    await startLocalHub();
    const started = await execCli(['start', 'Select the best CI runner architecture for monorepos.', '--title', 'CI Runner', '--depth', 'thorough']);
    expect(started.code).toBe(0);
    const councilId = started.stdout.match(/Council ID:\s*(\S+)/)![1];
    expect(started.stdout).toContain(`War Room: ${baseUrl}/?council=${councilId}`);
    expect((await store.getCouncil(councilId))?.allowPaidCloudSeats).toBe(false);

    const st = await execCli(['status', councilId]);
    expect(st.code).toBe(0);
    expect(st.stdout).toContain(`Council: ${councilId} — CI Runner`);
    expect(st.stdout).toContain('brief rev 1');
    expect(JSON.parse((await execCli(['status', councilId, '--json'])).stdout).council.id).toBe(councilId);

    const steered = await execCli(['steer', councilId, 'Require macOS arm64 support and zero lock-in.']);
    expect(steered.code).toBe(0);
    expect(steered.stdout).toContain('brief rev 2');

    const live = (await store.getCouncil(councilId))!;
    submitContribution(live, { seatId: 'claude-code', expectedBriefRevision: 2, kind: 'proposal', summary: 'Self-hosted', body: 'Proposal A.' });
    submitContribution(live, { seatId: 'codex', expectedBriefRevision: 2, kind: 'proposal', summary: 'Ephemeral', body: 'Proposal B.' });
    if (live.status === 'round1_blind') closeBlindRound(live);
    const draft = proposeDraft(live, { chairSeatId: live.chairSeatId, expectedBriefRevision: 2, markdown: '### Recommendation\n\nAdopt ephemeral arm64 runners.', whatCouldChange: 'Hosted pricing drops.', versionNote: 'v1', openCritiqueRound: false });
    await store.saveCouncil(live);

    expect((await execCli(['accept', councilId])).code).toBe(1);
    expect((await execCli(['accept', councilId, '--hash', 'sha256:000000000000'])).code).toBe(1);
    const accepted = await execCli(['accept', councilId, '--hash', draft.draftHash]);
    expect(accepted.code).toBe(0);
    expect(accepted.stdout).toContain(draft.draftHash);

    const expMd = await execCli(['export', councilId, '--format', 'md']);
    expect(expMd.code).toBe(0);
    expect(expMd.stdout).toContain('Adopt ephemeral arm64 runners.');
    tempDir = await mkdtemp(path.join(tmpdir(), 'councilit-cli-'));
    const pdfOut = path.join(tempDir, 'brief.pdf');
    expect((await execCli(['export', councilId, '--format', 'pdf', '--out', pdfOut])).code).toBe(0);
    expect((await readFile(pdfOut)).subarray(0, 5).toString('ascii')).toBe('%PDF-');
  });

  it('reports HTTP 422 sensitive_data_detected fail-closed without auto-bypassing or echoing secrets', async () => {
    await startLocalHub();
    const blocked = await execCli(['start', `Should we rotate ${FAKE_ANTHROPIC_KEY} before release?`, '--title', 'Key Rotation']);
    expect(blocked.code).toBe(2);
    expect(blocked.stderr).toContain('HTTP 422');
    expect(blocked.stderr).not.toContain(FAKE_ANTHROPIC_KEY);
    expect(blocked.stdout).not.toContain(FAKE_ANTHROPIC_KEY);
  });

  it('polls on start --wait until reviewable status and prints the Executive Brief markdown', async () => {
    await startLocalHub();
    let polls = 0;
    const waited = await execCli(['start', 'Compare two observability stacks for Node 22.', '--title', 'Telemetry', '--wait'], {
      sleep: async () => {
        if (++polls === 1) {
          const c = (await store.listCouncils('personal'))[0];
          submitContribution(c, { seatId: 'claude-code', expectedBriefRevision: 1, kind: 'proposal', summary: 'OTel', body: 'OTel body.' });
          submitContribution(c, { seatId: 'codex', expectedBriefRevision: 1, kind: 'proposal', summary: 'Tempo', body: 'Tempo body.' });
          if (c.status === 'round1_blind') closeBlindRound(c);
          proposeDraft(c, { chairSeatId: c.chairSeatId, expectedBriefRevision: 1, markdown: '### Decision\n\nStandardize on OpenTelemetry.', whatCouldChange: 'Cost spike.', versionNote: 'v1', openCritiqueRound: false });
          await store.saveCouncil(c);
        }
      },
    });
    expect(waited.code).toBe(0);
    expect(polls).toBe(1);
    expect(waited.stdout).toContain('Standardize on OpenTelemetry.');
    const help = await execCli(['--help']);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain('[--budget 10]');
    expect(help.stdout).toContain('[--attach <path>]');
  });

  it('supports repeatable --attach with --json output and rejects invalid or secret-bearing files fail-closed', async () => {
    await startLocalHub();
    tempDir = await mkdtemp(path.join(tmpdir(), 'councilit-cli-attach-'));
    const diffPath = path.join(tempDir, 'pr-42.diff');
    const notesPath = path.join(tempDir, 'context.md');
    const badExtPath = path.join(tempDir, 'payload.exe');
    const secretPath = path.join(tempDir, 'leaked.txt');
    await writeFile(diffPath, 'diff --git a/app.ts b/app.ts\n+export const ok = true;\n', 'utf8');
    await writeFile(notesPath, '# Review notes\nCheck edge cases.\n', 'utf8');
    await writeFile(badExtPath, 'MZ', 'utf8');
    await writeFile(secretPath, `API_KEY=${FAKE_ANTHROPIC_KEY}\n`, 'utf8');

    const badExt = await execCli(['start', 'Review this binary.', '--attach', badExtPath]);
    expect(badExt.code).toBe(1);
    expect(badExt.stderr).toContain('Unsupported file extension');

    const secretBlocked = await execCli(['start', 'Review this attached config file.', '--attach', secretPath]);
    expect(secretBlocked.code).toBe(2);
    expect(secretBlocked.stderr).toContain('HTTP 422');
    expect(secretBlocked.stderr).not.toContain(FAKE_ANTHROPIC_KEY);

    let polls = 0;
    const okJson = await execCli(['start', 'Review attached PR diff for risks.', '--title', 'PR 42', '--category', 'code_review', '--attach', diffPath, '--attach', notesPath, '--wait', '--json'], {
      sleep: async () => {
        if (++polls === 1) {
          const c = (await store.listCouncils('personal')).find((x) => x.title === 'PR 42')!;
          expect(c.attachments.map((a) => a.filename)).toEqual(['pr-42.diff', 'context.md']);
          submitContribution(c, { seatId: 'claude-code', expectedBriefRevision: 1, kind: 'proposal', summary: 'Looks good', body: 'Safe export.' });
          submitContribution(c, { seatId: 'codex', expectedBriefRevision: 1, kind: 'proposal', summary: 'Clean diff', body: 'No risks found.' });
          if (c.status === 'round1_blind') closeBlindRound(c);
          proposeDraft(c, { chairSeatId: c.chairSeatId, expectedBriefRevision: 1, markdown: '### Verdict\n\nShip PR 42.', whatCouldChange: 'New side effects.', versionNote: 'v1', openCritiqueRound: false });
          await store.saveCouncil(c);
        }
      },
    });
    expect(okJson.code).toBe(0);
    const parsed = JSON.parse(okJson.stdout) as { councilId: string; status: string; warRoomUrl: string; executiveMarkdown: string };
    expect(parsed.status).toBe('ready_to_accept');
    expect(parsed.warRoomUrl).toContain(parsed.councilId);
    expect(parsed.executiveMarkdown).toContain('Ship PR 42.');
  });

  it('supports start --defer and attach <councilId> <dir> --launch with folder walking', async () => {
    await startLocalHub();
    tempDir = await mkdtemp(path.join(tmpdir(), 'councilit-cli-folder-'));
    await writeFile(path.join(tempDir, 'spec.md'), '# Gate spec\nIP65 rating.\n', 'utf8');
    await writeFile(path.join(tempDir, 'bid.txt'), 'Quote: $7,200\n', 'utf8');
    await writeFile(path.join(tempDir, '.DS_Store'), 'junk', 'utf8');
    await writeFile(path.join(tempDir, 'ignore.exe'), 'MZ', 'utf8');

    const started = await execCli(['start', 'Choose front gate operator from folder.', '--title', 'Gate Folder', '--defer', '--json']);
    expect(started.code).toBe(0);
    const { councilId, status } = JSON.parse(started.stdout) as { councilId: string; status: string };
    expect(status).toBe('briefed');

    const attached = await execCli(['attach', councilId, tempDir, '--tier', 'required', '--launch', '--json']);
    expect(attached.code).toBe(0);
    const res = JSON.parse(attached.stdout) as { addedCount: number; skippedCount: number; status: string };
    expect(res).toMatchObject({ addedCount: 2, skippedCount: 2, status: 'round1_blind' });
  });
});
