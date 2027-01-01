import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { deriveHkdfKey } from '../src/secrets.js';
import { createHubApp, type HubInstance } from '../src/server.js';
import { MemoryCouncilStore } from '../src/store.js';

describe('Milestone 5a Settings API: Workspace Model Overrides & Provider Smoke Test', () => {
  let hub: HubInstance | null = null;
  afterEach(async () => { if (hub) { await hub.close(); hub = null; } });

  it('persists validated per-workspace model overrides, runs redacted smoke tests with cooldown, and enforces ACLs', async () => {
    const seenModels: Record<string, string> = {};
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('oauth2.googleapis.com/token')) return new Response(JSON.stringify({ access_token: 'gtok' }), { status: 200 });
      if (url.includes('openidconnect.googleapis.com/v1/userinfo')) return new Response(JSON.stringify({ email: 'angel@example.com', email_verified: true, name: 'Angel' }), { status: 200 });
      const body = init?.body ? (JSON.parse(String(init.body)) as { model?: string }) : {};
      if (url.includes('api.anthropic.com')) {
        seenModels.anthropic = body.model ?? '';
        return new Response(JSON.stringify({ content: [{ type: 'tool_use', name: 'emit_smoke', input: { ok: true, summary: 'ok' } }], usage: { input_tokens: 10, output_tokens: 10 } }), { status: 200 });
      }
      if (url.includes('api.openai.com')) {
        seenModels.openai = body.model ?? '';
        return new Response(JSON.stringify({ error: { message: 'bad key sk-secret-openai-999999 rejected' } }), { status: 401 });
      }
      if (url.includes('generativelanguage.googleapis.com')) {
        const match = url.match(/models\/([^:]+):generateContent/);
        seenModels.google = match ? decodeURIComponent(match[1]) : '';
        return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"ok":true,"summary":"ok"}' }] } }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10 } }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };

    hub = createHubApp({
      store: new MemoryCouncilStore(),
      publicBaseUrl: 'http://127.0.0.1:0',
      masterSecret: 'settings-test-master-secret-32bytes',
      cloudProviders: { anthropicApiKey: 'ant-key-123456', openaiApiKey: 'sk-secret-openai-999999', geminiApiKey: 'gem-key-123456', fetchImpl: mockFetch },
      googleAuth: { clientId: 'gid', clientSecret: 'gsec', userWorkspaces: { 'owner@example.com': { workspaces: ['personal', 'family'], isAdmin: true }, 'angel@example.com': ['angel'] }, fetchImpl: mockFetch },
    });
    await new Promise<void>((resolve) => hub!.server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(hub.server.address() as AddressInfo).port}`;
    const ownerHeaders = { Authorization: `Bearer ${deriveHkdfKey('settings-test-master-secret-32bytes', 'councilit:owner-bootstrap:v1', 'base64url')}`, 'Content-Type': 'application/json' };

    const initRes = (await (await fetch(`${baseUrl}/api/settings?workspace=personal`, { headers: ownerHeaders })).json()) as { canManage: boolean; effectiveModels: { anthropic: string }; authStatus: { masterSecretConfigured: boolean } };
    expect(initRes.canManage).toBe(true);
    expect(initRes.authStatus.masterSecretConfigured).toBe(true);
    expect(initRes.effectiveModels.anthropic).toBe('claude-sonnet-4-6');

    expect((await fetch(`${baseUrl}/api/settings/models`, { method: 'PUT', headers: ownerHeaders, body: JSON.stringify({ workspaceId: 'personal', anthropicModel: 'gpt-4.1', openaiModel: null, geminiModel: null }) })).status).toBe(400);
    expect((await fetch(`${baseUrl}/api/settings/models`, { method: 'PUT', headers: ownerHeaders, body: JSON.stringify({ workspaceId: 'personal', anthropicModel: 'nonexistent-model', openaiModel: null, geminiModel: null }) })).status).toBe(400);

    const putRes = await fetch(`${baseUrl}/api/settings/models`, { method: 'PUT', headers: ownerHeaders, body: JSON.stringify({ workspaceId: 'personal', anthropicModel: 'claude-opus-4-6', openaiModel: 'gpt-4.1', geminiModel: 'gemini-2.5-pro' }) });
    expect(putRes.status).toBe(200);
    expect(((await putRes.json()) as { effectiveModels: unknown }).effectiveModels).toEqual({ anthropic: 'claude-opus-4-6', openai: 'gpt-4.1', google: 'gemini-2.5-pro' });

    const famCaps = (await (await fetch(`${baseUrl}/api/capabilities?workspace=family`, { headers: ownerHeaders })).json()) as { effectiveHostedModels: { anthropic: string } };
    const perCaps = (await (await fetch(`${baseUrl}/api/capabilities?workspace=personal`, { headers: ownerHeaders })).json()) as { effectiveHostedModels: { anthropic: string } };
    expect(famCaps.effectiveHostedModels.anthropic).toBe('claude-sonnet-4-6');
    expect(perCaps.effectiveHostedModels.anthropic).toBe('claude-opus-4-6');

    const smokeRes = await fetch(`${baseUrl}/api/settings/smoke-providers`, { method: 'POST', headers: ownerHeaders, body: JSON.stringify({ workspaceId: 'personal', grounding: false }) });
    expect(smokeRes.status).toBe(200);
    const smokeJson = (await smokeRes.json()) as { results: Array<{ provider: string; model: string; ok: boolean; detail: string }> };
    expect(seenModels).toEqual({ anthropic: 'claude-opus-4-6', openai: 'gpt-4.1', google: 'gemini-2.5-pro' });
    const byProvider = Object.fromEntries(smokeJson.results.map((r) => [r.provider, r]));
    expect(byProvider.anthropic.ok).toBe(true);
    expect(byProvider.google.ok).toBe(true);
    expect(byProvider.openai.ok).toBe(false);
    expect(byProvider.openai.detail).toContain('[REDACTED]');
    expect(byProvider.openai.detail).not.toContain('sk-secret-openai-999999');
    expect((await fetch(`${baseUrl}/api/settings/smoke-providers`, { method: 'POST', headers: ownerHeaders, body: JSON.stringify({ workspaceId: 'personal' }) })).status).toBe(429);

    const start = await fetch(`${baseUrl}/auth/google/start`, { redirect: 'manual' });
    const state = new URL(start.headers.get('location')!).searchParams.get('state')!;
    const cb = await fetch(`${baseUrl}/auth/google/callback?code=abc&state=${state}`, { headers: { Cookie: start.headers.get('set-cookie')!.split(';')[0] }, redirect: 'manual' });
    const angelCookie = cb.headers.getSetCookie().find((c) => c.startsWith('ci_session='))!.split(';')[0];
    const angelOwn = (await (await fetch(`${baseUrl}/api/settings?workspace=angel`, { headers: { Cookie: angelCookie } })).json()) as { canManage: boolean };
    expect(angelOwn.canManage).toBe(false);
    expect((await fetch(`${baseUrl}/api/settings?workspace=personal`, { headers: { Cookie: angelCookie } })).status).toBe(403);
    expect((await fetch(`${baseUrl}/api/settings/models`, { method: 'PUT', headers: { Cookie: angelCookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ workspaceId: 'angel', anthropicModel: 'claude-opus-4-6' }) })).status).toBe(403);
    expect((await fetch(`${baseUrl}/api/settings/smoke-providers`, { method: 'POST', headers: { Cookie: angelCookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ workspaceId: 'angel' }) })).status).toBe(403);
  });
});
