import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { buildGoogleDocRequests, decryptGoogleDocsToken, encryptGoogleDocsToken, resolveWorkspaceGoogleDocsConfig } from '../src/google-docs.js';
import { deriveHkdfKey } from '../src/secrets.js';
import { createHubApp, type HubInstance } from '../src/server.js';
import { MemoryCouncilStore } from '../src/store.js';

describe('Milestone 5b Google Docs Export & Strict requiredRevisionId Safety', () => {
  let hub: HubInstance | null = null;
  afterEach(async () => { if (hub) { await hub.close(); hub = null; } });

  it('encrypts refresh tokens, builds UTF-16 heading/bullet requests, and strictly isolates workspaces', async () => {
    const enc = encryptGoogleDocsToken('rt-personal-secret', 'master-secret-32bytes-minimum-ok');
    expect(enc.startsWith('v1:') && !enc.includes('rt-personal-secret')).toBe(true);
    expect(decryptGoogleDocsToken(enc, 'master-secret-32bytes-minimum-ok')).toBe('rt-personal-secret');
    expect(() => decryptGoogleDocsToken(enc, 'wrong-secret')).toThrow();
    const built = buildGoogleDocRequests('# Title 🚀\n## Details\n- **Item** `a_b`\n');
    expect(built.requests[0]).toMatchObject({ insertText: { location: { index: 1 } } });
    expect(built.requests).toContainEqual({ updateParagraphStyle: { range: { startIndex: 1, endIndex: 10 }, paragraphStyle: { namedStyleType: 'HEADING_1' }, fields: 'namedStyleType' } });
    expect(built.requests.some((r) => 'createParagraphBullets' in r)).toBe(true);
    const store = new MemoryCouncilStore();
    await store.upsertWorkspaceGoogleDocsAuth({ workspaceId: 'personal', accountEmail: 'owner@gmail.com', encryptedRefreshToken: enc, folderId: 'folder-personal', connectedBy: 'owner', updatedAt: new Date().toISOString() });
    const env = { GOOGLE_DOCS_REFRESH_TOKEN_PERSONAL: 'env-rt-personal', GOOGLE_OAUTH_CLIENT_ID: 'cid', GOOGLE_OAUTH_CLIENT_SECRET: 'csec' };
    expect(await resolveWorkspaceGoogleDocsConfig(store, 'personal', { encryptionSecrets: 'master-secret-32bytes-minimum-ok', env })).toMatchObject({ refreshToken: 'rt-personal-secret', source: 'oauth', folderId: 'folder-personal' });
    expect(await resolveWorkspaceGoogleDocsConfig(store, 'triatomic', { encryptionSecrets: 'master-secret-32bytes-minimum-ok', env })).toBeNull();
    expect(await resolveWorkspaceGoogleDocsConfig(store, 'angel', { encryptionSecrets: 'master-secret-32bytes-minimum-ok', env })).toBeNull();
  });

  it('runs OAuth connect, requiredRevisionId create/sync, GET & batchUpdate 409 conflicts, create_new, and disconnect', async () => {
    let nextDocNum = 0, forceBatchStatus: 'ok' | 'conflict' | 'bad_req' | 'no_rev' = 'ok';
    const docs = new Map<string, { revisionId: string; text: string }>(), writeControls: Array<{ docId: string; requiredRevisionId?: string }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input), method = (init?.method ?? 'GET').toUpperCase();
      if (url === 'https://oauth2.googleapis.com/token') {
        const b = String(init?.body ?? '');
        if (b.includes('grant_type=authorization_code')) return new Response(JSON.stringify({ access_token: 'at-oauth', refresh_token: 'rt-oauth-personal' }), { status: 200 });
        if (b.includes('refresh_token=rt-oauth-personal')) return new Response(JSON.stringify({ access_token: 'at-live' }), { status: 200 });
        return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
      }
      if (url === 'https://openidconnect.googleapis.com/v1/userinfo') return new Response(JSON.stringify({ email: 'owner@gmail.com', email_verified: true }), { status: 200 });
      if (url === 'https://docs.googleapis.com/v1/documents' && method === 'POST') {
        const docId = `gdoc_${++nextDocNum}`; docs.set(docId, { revisionId: `rev_${docId}_init`, text: '\n' });
        return new Response(JSON.stringify({ documentId: docId, revisionId: `rev_${docId}_init` }), { status: 200 });
      }
      const bm = url.match(/\/v1\/documents\/([^/:]+):batchUpdate$/);
      if (bm && method === 'POST') {
        const docId = decodeURIComponent(bm[1]), cur = docs.get(docId), payload = JSON.parse(String(init?.body ?? '{}')) as { requests: Array<Record<string, unknown>>; writeControl?: { requiredRevisionId?: string } };
        writeControls.push({ docId, requiredRevisionId: payload.writeControl?.requiredRevisionId });
        if (forceBatchStatus === 'bad_req') return new Response(JSON.stringify({ error: { code: 400, status: 'INVALID_ARGUMENT', message: 'Invalid index' } }), { status: 400 });
        if (forceBatchStatus === 'conflict' || !cur || payload.writeControl?.requiredRevisionId !== cur.revisionId) return new Response(JSON.stringify({ error: { code: 400, status: 'FAILED_PRECONDITION' } }), { status: 400 });
        const inserted = payload.requests.find((r) => 'insertText' in r) as { insertText: { text: string } } | undefined, nextRev = `${cur.revisionId}_w`;
        docs.set(docId, { revisionId: nextRev, text: inserted?.insertText.text ?? cur.text });
        return new Response(JSON.stringify(forceBatchStatus === 'no_rev' ? { documentId: docId } : { documentId: docId, writeControl: { requiredRevisionId: nextRev } }), { status: 200 });
      }
      const gm = url.match(/\/v1\/documents\/([^/?]+)/);
      if (gm && method === 'GET') {
        const id = decodeURIComponent(gm[1]), cur = docs.get(id);
        return cur ? new Response(JSON.stringify({ documentId: id, revisionId: cur.revisionId, body: { content: [{ endIndex: cur.text.length + 1, paragraph: { elements: [{ textRun: { content: cur.text } }] } }] } }), { status: 200 }) : new Response('not found', { status: 404 });
      }
      return new Response('not found', { status: 404 });
    };
    const masterSecret = 'gdocs-test-master-secret-32bytes-ok', memStore = new MemoryCouncilStore();
    memStore.setWorkspaceGoogleAccount('triatomic', 'owner@triatomic.ai');
    hub = createHubApp({ store: memStore, publicBaseUrl: 'http://127.0.0.1:0', masterSecret, googleAuth: { clientId: 'cid', clientSecret: 'csec', userWorkspaces: { 'owner@gmail.com': { workspaces: ['personal', 'triatomic'], isAdmin: true } } }, googleDocsFetchImpl: mockFetch });
    await new Promise<void>((resolve) => hub!.server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`, hdr = { Authorization: `Bearer ${deriveHkdfKey(masterSecret, 'councilit:owner-bootstrap:v1', 'base64url')}`, 'Content-Type': 'application/json' };
    const badStart = await fetch(`${baseUrl}/auth/google/docs/start?workspace=triatomic`, { headers: hdr, redirect: 'manual' });
    const badCb = await fetch(`${baseUrl}/auth/google/docs/callback?code=authcode&state=${new URL(badStart.headers.get('location')!).searchParams.get('state')}`, { headers: { ...hdr, Cookie: badStart.headers.get('set-cookie')!.split(';')[0] }, redirect: 'manual' });
    expect(badCb.status).toBe(403);
    const start = await fetch(`${baseUrl}/auth/google/docs/start?workspace=personal`, { headers: hdr, redirect: 'manual' });
    expect(start.status).toBe(302);
    const cb = await fetch(`${baseUrl}/auth/google/docs/callback?code=authcode&state=${new URL(start.headers.get('location')!).searchParams.get('state')}`, { headers: { ...hdr, Cookie: start.headers.get('set-cookie')!.split(';')[0] }, redirect: 'manual' });
    expect(cb.status).toBe(302); expect(cb.headers.get('location')).toBe('/settings?gdocs=connected&workspace=personal');
    expect((await (await fetch(`${baseUrl}/api/settings?workspace=personal`, { headers: hdr })).json() as { integrations: { googleDocs: unknown } }).integrations.googleDocs).toEqual({ connected: true, accountEmail: 'owner@gmail.com', source: 'oauth' });
    expect((await (await fetch(`${baseUrl}/api/capabilities?workspace=personal`, { headers: hdr })).json() as { googleDocsConnected: boolean }).googleDocsConnected).toBe(true);
    expect((await (await fetch(`${baseUrl}/api/capabilities?workspace=triatomic`, { headers: hdr })).json() as { googleDocsConnected: boolean }).googleDocsConnected).toBe(false);
    const mk = (id: string, workspaceId: string) => fetch(`${baseUrl}/api/councils`, { method: 'POST', headers: hdr, body: JSON.stringify({ id, workspaceId, title: `Decision ${id}`, problem: 'Choose export architecture.', chairSeatId: 'chair', seats: [{ seatId: 'chair', displayName: 'Chair', vendor: 'anthropic', wakeMode: 'manual', role: 'chair' }] }) });
    expect((await mk('c-personal', 'personal')).status).toBe(201); expect((await mk('c-tri', 'triatomic')).status).toBe(201);
    const postExport = (id: string, body: Record<string, unknown> = {}) => fetch(`${baseUrl}/api/councils/${id}/export/google-doc`, { method: 'POST', headers: hdr, body: JSON.stringify(body) });
    expect((await postExport('c-tri')).status).toBe(503);
    expect(await (await postExport('c-personal')).json()).toMatchObject({ action: 'created', googleDoc: { docId: 'gdoc_1', lastRevisionId: 'rev_gdoc_1_init_w', url: 'https://docs.google.com/document/d/gdoc_1/edit' } });
    expect(writeControls[0]).toEqual({ docId: 'gdoc_1', requiredRevisionId: 'rev_gdoc_1_init' });
    expect(await (await postExport('c-personal', { mode: 'sync' })).json()).toMatchObject({ action: 'updated', googleDoc: { lastRevisionId: 'rev_gdoc_1_init_w_w' } });
    expect(writeControls[1]).toEqual({ docId: 'gdoc_1', requiredRevisionId: 'rev_gdoc_1_init_w' });
    forceBatchStatus = 'bad_req'; expect((await postExport('c-personal', { mode: 'sync' })).status).toBe(502);
    forceBatchStatus = 'conflict';
    const race = await postExport('c-personal', { mode: 'sync' });
    expect(race.status).toBe(409); expect(await race.json()).toMatchObject({ error: 'google_doc_revision_conflict', docId: 'gdoc_1', expectedRevisionId: 'rev_gdoc_1_init_w_w' });
    forceBatchStatus = 'no_rev'; expect((await postExport('c-personal', { mode: 'sync' })).status).toBe(502);
    forceBatchStatus = 'ok';
    docs.set('gdoc_1', { revisionId: 'rev_human_edit_99', text: 'Manual Jeff edit: keep this line!\n' });
    const conflict = await postExport('c-personal', { mode: 'sync' });
    const conflictBody = (await conflict.json()) as { diffSummary?: string };
    expect(conflict.status).toBe(409); expect(conflictBody).toMatchObject({ error: 'google_doc_revision_conflict', docId: 'gdoc_1', expectedRevisionId: 'rev_gdoc_1_init_w_w', currentRevisionId: 'rev_human_edit_99' });
    expect(conflictBody.diffSummary ?? '').not.toContain('Manual Jeff edit');
    expect(docs.get('gdoc_1')?.text).toBe('Manual Jeff edit: keep this line!\n');
    expect(await (await postExport('c-personal', { mode: 'create_new', readoutMode: 'dossier' })).json()).toMatchObject({ action: 'created', googleDoc: { docId: 'gdoc_2' } });
    expect(docs.get('gdoc_1')?.text).toBe('Manual Jeff edit: keep this line!\n');
    expect((await fetch(`${baseUrl}/api/settings/google-docs?workspace=personal`, { method: 'DELETE', headers: hdr })).status).toBe(200);
    expect((await (await fetch(`${baseUrl}/api/capabilities?workspace=personal`, { headers: hdr })).json() as { googleDocsConnected: boolean }).googleDocsConnected).toBe(false);
    // Regression: export-time workspace account boundary validation blocks mismatched env/stored credentials.
    process.env.GOOGLE_DOCS_REFRESH_TOKEN_TRIATOMIC = 'rt-oauth-personal';
    try {
      const mismatchExport = await postExport('c-tri');
      expect(mismatchExport.status).toBe(403);
      expect(await mismatchExport.json()).toMatchObject({ error: 'google_account_workspace_mismatch', workspaceId: 'triatomic' });
      expect(nextDocNum).toBe(2);
    } finally { delete process.env.GOOGLE_DOCS_REFRESH_TOKEN_TRIATOMIC; }
  });
});
