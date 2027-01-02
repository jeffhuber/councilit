import { createHmac } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { decryptGoogleDocsToken, encryptGoogleDocsToken, resolveWorkspaceGoogleDocsConfig } from '../src/google-docs.js';
import { deriveHkdfKey, resolveHubSecrets } from '../src/secrets.js';
import { createHubApp, type HubInstance } from '../src/server.js';
import { MemoryCouncilStore } from '../src/store.js';

const OLD_MASTER = 'old-master-secret-rotation-test-01';
const NEW_MASTER = 'new-master-secret-rotation-test-02';

describe('Milestone 16.1b: COUNCIL_MASTER_SECRET_PREVIOUS dual-key rotation', () => {
  const hubs: HubInstance[] = [];
  afterEach(async () => {
    while (hubs.length > 0) {
      await hubs.pop()!.close();
    }
  });

  const startHub = async (opts: Parameters<typeof createHubApp>[0]) => {
    const hub = createHubApp(opts);
    hubs.push(hub);
    await new Promise<void>((resolve) => hub.server.listen(0, '127.0.0.1', () => resolve()));
    const port = (hub.server.address() as AddressInfo).port;
    return { hub, port, baseUrl: `http://127.0.0.1:${port}` };
  };

  it('validates COUNCIL_MASTER_SECRET_PREVIOUS in production, derives fallback keys, and preserves precedence', () => {
    // Rejects short and placeholder previous secrets in production
    expect(() =>
      resolveHubSecrets({ masterSecret: NEW_MASTER, previousMasterSecret: 'too-short', isLocalDev: false, env: {} }),
    ).toThrow(/COUNCIL_MASTER_SECRET_PREVIOUS.*at least 16/);
    expect(() =>
      resolveHubSecrets({
        masterSecret: NEW_MASTER,
        previousMasterSecret: 'replace-with-strong-32-byte-random-master-secret',
        isLocalDev: false,
        env: {},
      }),
    ).toThrow(/COUNCIL_MASTER_SECRET_PREVIOUS.*non-placeholder/);
    expect(() =>
      resolveHubSecrets({ masterSecret: NEW_MASTER, previousMasterSecret: 'dev-owner-key', isLocalDev: false, env: {} }),
    ).toThrow(/COUNCIL_MASTER_SECRET_PREVIOUS/);
    expect(() =>
      resolveHubSecrets({ isLocalDev: false, env: { COUNCIL_MASTER_SECRET_PREVIOUS: 'too-short' } }),
    ).toThrow(/COUNCIL_MASTER_SECRET_PREVIOUS/);

    // Omitting COUNCIL_MASTER_SECRET ignores COUNCIL_MASTER_SECRET_PREVIOUS cleanly so prevMaster never becomes encryptionSecrets[0]
    const prevOnly = resolveHubSecrets({
      previousMasterSecret: OLD_MASTER,
      isLocalDev: false,
      env: { COUNCIL_SESSION_SECRET: 'legacy-session-secret-only' },
    });
    expect(prevOnly.masterSecretConfigured).toBe(false);
    expect(prevOnly.encryptionSecrets[0]).toBe('legacy-session-secret-only');
    expect(prevOnly.encryptionSecrets).not.toContain(OLD_MASTER);
    expect(prevOnly.ownerAdminKeys).toEqual([]);
    expect(prevOnly.getRunnerSecrets('personal')).toEqual([]);

    // Identical previous secret is ignored cleanly
    const same = resolveHubSecrets({ masterSecret: NEW_MASTER, previousMasterSecret: NEW_MASTER, isLocalDev: false, env: {} });
    const single = resolveHubSecrets({ masterSecret: NEW_MASTER, isLocalDev: false, env: {} });
    expect(same.ownerAdminKeys).toEqual(single.ownerAdminKeys);
    expect(same.sessionVerifySecrets).toEqual(single.sessionVerifySecrets);
    expect(same.encryptionSecrets).toEqual(single.encryptionSecrets);
    expect(same.getRunnerSecrets('personal')).toEqual(single.getRunnerSecrets('personal'));

    // Env fallback + HKDF derivation ordering
    const rotated = resolveHubSecrets({
      isLocalDev: false,
      env: {
        COUNCIL_MASTER_SECRET: NEW_MASTER,
        COUNCIL_MASTER_SECRET_PREVIOUS: OLD_MASTER,
        COUNCIL_RUNNER_SECRET: 'old-global-runner',
        COUNCIL_RUNNER_SECRET_PERSONAL: 'override-personal-runner',
        COUNCIL_RUNNER_SECRET_TEAM: '',
      },
    });
    const newOwner = deriveHkdfKey(NEW_MASTER, 'councilit:owner-bootstrap:v1', 'base64url');
    const oldOwner = deriveHkdfKey(OLD_MASTER, 'councilit:owner-bootstrap:v1', 'base64url');
    const newSess = deriveHkdfKey(NEW_MASTER, 'councilit:session:v1', 'hex');
    const oldSess = deriveHkdfKey(OLD_MASTER, 'councilit:session:v1', 'hex');
    const newPersonalRunner = deriveHkdfKey(NEW_MASTER, 'councilit:runner:personal:v1', 'base64url');
    const oldPersonalRunner = deriveHkdfKey(OLD_MASTER, 'councilit:runner:personal:v1', 'base64url');
    const newTeamRunner = deriveHkdfKey(NEW_MASTER, 'councilit:runner:team:v1', 'base64url');
    const oldTeamRunner = deriveHkdfKey(OLD_MASTER, 'councilit:runner:team:v1', 'base64url');

    expect(rotated.ownerAdminKey).toBe(newOwner);
    expect(rotated.ownerAdminKeys).toEqual([newOwner, oldOwner]);
    expect(rotated.sessionSecret).toBe(newSess);
    expect(rotated.sessionVerifySecrets).toEqual([newSess, oldSess]);
    expect(rotated.encryptionSecrets).toEqual([NEW_MASTER, OLD_MASTER, newSess, oldSess]);
    expect(rotated.getRunnerSecrets('personal')).toEqual([newPersonalRunner, oldPersonalRunner, 'override-personal-runner']);
    expect(rotated.getRunnerSecrets('personal')).not.toContain('old-global-runner');
    expect(rotated.getRunnerSecrets('team')).toEqual([newTeamRunner, oldTeamRunner]);

    // Bootstrap strictly accepts current master / current owner key and rejects previous
    expect(rotated.verifyBootstrapSecret(NEW_MASTER)).toBe(true);
    expect(rotated.verifyBootstrapSecret(newOwner)).toBe(true);
    expect(rotated.verifyBootstrapSecret(OLD_MASTER)).toBe(false);
    expect(rotated.verifyBootstrapSecret(oldOwner)).toBe(false);
  });

  it('keeps old sessions, owner keys, and runner secrets working during rotation and invalidates them after retirement', async () => {
    const store = new MemoryCouncilStore();
    await store.saveUserSession({
      id: 'sess_pre_rotation',
      email: 'owner@example.com',
      name: 'Owner',
      picture: null,
      allowedWorkspaces: ['personal', 'team'],
      isAdmin: true,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      createdAt: new Date().toISOString(),
    });

    const oldSessSecret = deriveHkdfKey(OLD_MASTER, 'councilit:session:v1', 'hex');
    const newSessSecret = deriveHkdfKey(NEW_MASTER, 'councilit:session:v1', 'hex');
    const oldCookie = `ci_session=${encodeURIComponent(`sess_pre_rotation.${createHmac('sha256', oldSessSecret).update('sess_pre_rotation').digest('base64url')}`)}`;
    const newCookie = `ci_session=${encodeURIComponent(`sess_pre_rotation.${createHmac('sha256', newSessSecret).update('sess_pre_rotation').digest('base64url')}`)}`;
    const oldOwnerKey = deriveHkdfKey(OLD_MASTER, 'councilit:owner-bootstrap:v1', 'base64url');
    const newOwnerKey = deriveHkdfKey(NEW_MASTER, 'councilit:owner-bootstrap:v1', 'base64url');
    const oldPersonalRunner = deriveHkdfKey(OLD_MASTER, 'councilit:runner:personal:v1', 'base64url');
    const newPersonalRunner = deriveHkdfKey(NEW_MASTER, 'councilit:runner:personal:v1', 'base64url');

    const googleAuth = {
      userWorkspaces: { 'owner@example.com': { workspaces: ['personal' as const, 'team' as const], isAdmin: true } },
    };

    // Phase 1: Dual-key rotation active
    const dual = await startHub({
      store,
      publicBaseUrl: 'https://mcp.councilit.ai',
      masterSecret: NEW_MASTER,
      previousMasterSecret: OLD_MASTER,
      googleAuth,
    });

    // Old and new session cookies both authenticate during rotation
    const meOld = (await (await fetch(`${dual.baseUrl}/auth/me`, { headers: { Cookie: oldCookie } })).json()) as { authenticated: boolean; user: { email: string } | null };
    expect(meOld.authenticated).toBe(true);
    expect(meOld.user?.email).toBe('owner@example.com');
    const meNew = (await (await fetch(`${dual.baseUrl}/auth/me`, { headers: { Cookie: newCookie } })).json()) as { authenticated: boolean };
    expect(meNew.authenticated).toBe(true);

    // Old and new derived owner keys both authenticate during rotation
    expect((await fetch(`${dual.baseUrl}/api/councils`, { headers: { Authorization: `Bearer ${oldOwnerKey}` } })).status).toBe(200);
    expect((await fetch(`${dual.baseUrl}/api/councils`, { headers: { Authorization: `Bearer ${newOwnerKey}` } })).status).toBe(200);

    // Old and new derived runner secrets connect for their workspace (and still enforce workspace isolation)
    const wsOld = new WebSocket(`ws://127.0.0.1:${dual.port}/ws/runner`, {
      headers: { Authorization: `Bearer ${oldPersonalRunner}`, 'X-Runner-Workspace': 'personal', 'X-Runner-Probe': '1' },
    });
    expect(await new Promise<number>((res) => wsOld.once('close', (code) => res(code)))).toBe(1000);
    const wsNew = new WebSocket(`ws://127.0.0.1:${dual.port}/ws/runner`, {
      headers: { Authorization: `Bearer ${newPersonalRunner}`, 'X-Runner-Workspace': 'personal', 'X-Runner-Probe': '1' },
    });
    expect(await new Promise<number>((res) => wsNew.once('close', (code) => res(code)))).toBe(1000);
    const wsCross = new WebSocket(`ws://127.0.0.1:${dual.port}/ws/runner`, {
      headers: { Authorization: `Bearer ${oldPersonalRunner}`, 'X-Runner-Workspace': 'team', 'X-Runner-Probe': '1' },
    });
    expect(await new Promise<number>((res) => wsCross.once('close', (code) => res(code)))).toBe(1008);

    // Phase 2: COUNCIL_MASTER_SECRET_PREVIOUS removed
    const retired = await startHub({
      store,
      publicBaseUrl: 'https://mcp.councilit.ai',
      masterSecret: NEW_MASTER,
      googleAuth,
    });

    const meOldAfter = (await (await fetch(`${retired.baseUrl}/auth/me`, { headers: { Cookie: oldCookie } })).json()) as { authenticated: boolean };
    expect(meOldAfter.authenticated).toBe(false);
    const meNewAfter = (await (await fetch(`${retired.baseUrl}/auth/me`, { headers: { Cookie: newCookie } })).json()) as { authenticated: boolean };
    expect(meNewAfter.authenticated).toBe(true);

    expect((await fetch(`${retired.baseUrl}/api/councils`, { headers: { Authorization: `Bearer ${oldOwnerKey}` } })).status).toBe(401);
    expect((await fetch(`${retired.baseUrl}/api/councils`, { headers: { Authorization: `Bearer ${newOwnerKey}` } })).status).toBe(200);

    const wsOldAfter = new WebSocket(`ws://127.0.0.1:${retired.port}/ws/runner`, {
      headers: { Authorization: `Bearer ${oldPersonalRunner}`, 'X-Runner-Workspace': 'personal', 'X-Runner-Probe': '1' },
    });
    expect(await new Promise<number>((res) => wsOldAfter.once('close', (code) => res(code)))).toBe(1008);
    const wsNewAfter = new WebSocket(`ws://127.0.0.1:${retired.port}/ws/runner`, {
      headers: { Authorization: `Bearer ${newPersonalRunner}`, 'X-Runner-Workspace': 'personal', 'X-Runner-Probe': '1' },
    });
    expect(await new Promise<number>((res) => wsNewAfter.once('close', (code) => res(code)))).toBe(1000);
  });

  it('decrypts old Google Docs tokens during rotation, re-encrypts under new secret on write, and fails old tokens after retirement', async () => {
    const store = new MemoryCouncilStore();
    const oldEncryptedPersonal = encryptGoogleDocsToken('rt-old-personal', OLD_MASTER);
    const oldEncryptedTeam = encryptGoogleDocsToken('rt-old-team', OLD_MASTER);
    await store.upsertWorkspaceGoogleDocsAuth({
      workspaceId: 'personal',
      accountEmail: 'owner@gmail.com',
      encryptedRefreshToken: oldEncryptedPersonal,
      folderId: null,
      connectedBy: 'owner@gmail.com',
      updatedAt: new Date().toISOString(),
    });
    await store.upsertWorkspaceGoogleDocsAuth({
      workspaceId: 'team',
      accountEmail: 'owner@gmail.com',
      encryptedRefreshToken: oldEncryptedTeam,
      folderId: null,
      connectedBy: 'owner@gmail.com',
      updatedAt: new Date().toISOString(),
    });

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url === 'https://oauth2.googleapis.com/token') {
        return new Response(JSON.stringify({ access_token: 'at-reauth', refresh_token: 'rt-rotated-personal' }), { status: 200 });
      }
      if (url === 'https://openidconnect.googleapis.com/v1/userinfo') {
        return new Response(JSON.stringify({ email: 'owner@gmail.com', email_verified: true }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };

    const newOwnerKey = deriveHkdfKey(NEW_MASTER, 'councilit:owner-bootstrap:v1', 'base64url');
    const hdr = { Authorization: `Bearer ${newOwnerKey}` };
    const googleAuth = {
      clientId: 'cid',
      clientSecret: 'csec',
      userWorkspaces: { 'owner@gmail.com': { workspaces: ['personal' as const, 'team' as const], isAdmin: true } },
    };

    // During rotation, both old-encrypted workspaces decrypt cleanly
    const dual = await startHub({
      store,
      publicBaseUrl: 'http://127.0.0.1:0',
      masterSecret: NEW_MASTER,
      previousMasterSecret: OLD_MASTER,
      googleAuth,
      googleDocsFetchImpl: mockFetch,
    });
    const dualSecrets = resolveHubSecrets({ masterSecret: NEW_MASTER, previousMasterSecret: OLD_MASTER, isLocalDev: false, env: {} });
    expect((await resolveWorkspaceGoogleDocsConfig(store, 'personal', { encryptionSecrets: dualSecrets.encryptionSecrets, oauthFallback: { clientId: 'cid', clientSecret: 'csec' } }))?.refreshToken).toBe('rt-old-personal');
    expect((await (await fetch(`${dual.baseUrl}/api/capabilities?workspace=personal`, { headers: hdr })).json() as { googleDocsConnected: boolean }).googleDocsConnected).toBe(true);
    expect((await (await fetch(`${dual.baseUrl}/api/capabilities?workspace=team`, { headers: hdr })).json() as { googleDocsConnected: boolean }).googleDocsConnected).toBe(true);

    // Reconnecting 'personal' during rotation re-encrypts under NEW_MASTER (encryptionSecrets[0])
    const start = await fetch(`${dual.baseUrl}/auth/google/docs/start?workspace=personal`, { headers: hdr, redirect: 'manual' });
    const state = new URL(start.headers.get('location')!).searchParams.get('state')!;
    const cb = await fetch(`${dual.baseUrl}/auth/google/docs/callback?code=reauth&state=${encodeURIComponent(state)}`, {
      headers: { ...hdr, Cookie: start.headers.get('set-cookie')!.split(';')[0] },
      redirect: 'manual',
    });
    expect(cb.status).toBe(302);
    const updatedPersonal = (await store.getWorkspaceGoogleDocsAuth('personal'))!;
    expect(decryptGoogleDocsToken(updatedPersonal.encryptedRefreshToken, NEW_MASTER)).toBe('rt-rotated-personal');
    expect(() => decryptGoogleDocsToken(updatedPersonal.encryptedRefreshToken, OLD_MASTER)).toThrow();

    // After removing COUNCIL_MASTER_SECRET_PREVIOUS, re-encrypted 'personal' stays connected while unrotated 'team' fails to decrypt
    const retired = await startHub({
      store,
      publicBaseUrl: 'http://127.0.0.1:0',
      masterSecret: NEW_MASTER,
      googleAuth,
      googleDocsFetchImpl: mockFetch,
    });
    expect((await (await fetch(`${retired.baseUrl}/api/capabilities?workspace=personal`, { headers: hdr })).json() as { googleDocsConnected: boolean }).googleDocsConnected).toBe(true);
    expect((await (await fetch(`${retired.baseUrl}/api/capabilities?workspace=team`, { headers: hdr })).json() as { googleDocsConnected: boolean }).googleDocsConnected).toBe(false);
    expect(() => decryptGoogleDocsToken(oldEncryptedTeam, NEW_MASTER)).toThrow();
  });

  it('rejects COUNCIL_MASTER_SECRET_PREVIOUS and its derived owner key on first-run bootstrap claim', async () => {
    const store = new MemoryCouncilStore();
    const { baseUrl } = await startHub({
      store,
      publicBaseUrl: 'https://mcp.councilit.ai',
      masterSecret: NEW_MASTER,
      previousMasterSecret: OLD_MASTER,
    });
    const oldOwnerKey = deriveHkdfKey(OLD_MASTER, 'councilit:owner-bootstrap:v1', 'base64url');
    const claim = (bootstrapSecret: string) =>
      fetch(`${baseUrl}/api/bootstrap/claim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://mcp.councilit.ai' },
        body: JSON.stringify({ bootstrapSecret, email: 'owner@example.com', displayName: 'Owner' }),
      });

    expect((await claim(OLD_MASTER)).status).toBe(403);
    expect((await claim(oldOwnerKey)).status).toBe(403);
    const ok = await claim(NEW_MASTER);
    expect(ok.status).toBe(200);
    // Newly issued bootstrap session cookie is signed with NEW_MASTER's session secret
    const setCookie = ok.headers.getSetCookie().find((c) => c.startsWith('ci_session='))!;
    const rawVal = decodeURIComponent(setCookie.split(';')[0].slice('ci_session='.length));
    const [sessionId, sig] = rawVal.split('.');
    const expectedSig = createHmac('sha256', deriveHkdfKey(NEW_MASTER, 'councilit:session:v1', 'hex')).update(sessionId).digest('base64url');
    expect(sig).toBe(expectedSig);
  });
});
