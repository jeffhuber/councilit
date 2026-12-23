import { describe, expect, it } from 'vitest';
import { redactSensitiveData, scanSensitiveData } from '../src/pii.js';

describe('Pre-Flight Secret & PII Guard', () => {
  it('detects PEM private keys (header-only and full block) without exposing key body', () => {
    const headerMatches = scanSensitiveData('Config: -----BEGIN OPENSSH PRIVATE KEY-----');
    expect(headerMatches).toHaveLength(1);
    expect(headerMatches[0]).toMatchObject({ kind: 'private_key', preview: '-----BEGIN *** PRIVATE KEY-----' });

    const fullPem = 'Key:\n-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEAsecretBody123\n-----END RSA PRIVATE KEY-----\nDone';
    expect(redactSensitiveData(fullPem)).toEqual({ redacted: 'Key:\n[REDACTED:PRIVATE_KEY]\nDone', count: 1 });
    const truncatedPem = 'Key:\n-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,AABBCC\n\nMHcCAQEEIPartialSecretBody123';
    const truncRes = redactSensitiveData(truncatedPem);
    expect(truncRes.count).toBe(1);
    expect(truncRes.redacted).toBe('Key:\n[REDACTED:PRIVATE_KEY]');
  });

  it('detects AWS access keys and API tokens (Anthropic, OpenAI, GitHub classic/PAT, Slack) with safe previews', () => {
    const aws = 'AKIAIOSFODNN7EXAMPLE';
    const anthropic = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456';
    const openai = 'sk-proj-abcdefghijklmnopqrstuvwxyz123456';
    const github = 'ghp_1234567890abcdefghij1234567890abcdef';
    const githubPat = 'github_pat_11AAAAAA0123456789abcdef_XYZ0123456789';
    const slack = 'xoxb-123456789012-345678901234-abcdefgh';

    const matches = scanSensitiveData(`${aws}\n${anthropic}\n${openai}\n${github}\n${githubPat}\n${slack}`);
    expect(matches.map((m) => m.kind)).toEqual(['aws_key', 'api_token', 'api_token', 'api_token', 'api_token', 'api_token']);
    for (const raw of [aws, anthropic, openai, github, githubPat, slack]) {
      for (const m of matches) expect(m.preview).not.toContain(raw.slice(-8));
    }
  });

  it('detects valid US SSNs and rejects invalid area/group/serial patterns', () => {
    expect(scanSensitiveData('Taxpayer SSN: 123-45-6789.')).toMatchObject([{ kind: 'ssn', preview: '***-**-6789' }]);
    expect(scanSensitiveData('000-12-3456 666-12-3456 901-12-3456 123-00-4567 123-45-0000 id-123-45-6789-x')).toHaveLength(0);
  });

  it('detects Luhn-valid credit cards and rejects invalid 16-digit order IDs and over-long runs', () => {
    const matches = scanSensitiveData('Visa 4111-1111-1111-1111 and Amex 3782 822463 10005 and Order 2026 4242 4242 4242 4242');
    expect(matches.map((m) => [m.kind, m.preview])).toEqual([
      ['credit_card', '****-****-****-1111'],
      ['credit_card', '****-****-****-0005'],
      ['credit_card', '****-****-****-4242'],
    ]);
    expect(scanSensitiveData('Order 4111-1111-1111-1112, ID 1234567812345678, zeros 0000 0000 0000 0000, long 4111111111111111111111')).toHaveLength(0);
  });

  it('redacts adjacent spans cleanly, preserves surrounding text, and is idempotent', () => {
    const { redacted, count } = redactSensitiveData('Use AKIAIOSFODNN7EXAMPLE|sk-1234567890123456789012|123-45-6789 end.');
    expect(count).toBe(3);
    expect(redacted).toBe('Use [REDACTED:AWS_KEY]|[REDACTED:API_TOKEN]|[REDACTED:SSN] end.');
    expect(scanSensitiveData(redacted)).toHaveLength(0);
    expect(redactSensitiveData('Clean text.')).toEqual({ redacted: 'Clean text.', count: 0 });
  });

  it('runs in linear time on a 100k-character adversarial string', () => {
    const adversarial = '-----BEGIN PRIVATE KEY----- '.repeat(1500) + 'sk-proj-short '.repeat(2500) + '4111 '.repeat(6000) + 'normal text '.repeat(2000);
    expect(adversarial.length).toBeGreaterThan(100_000);
    const t0 = performance.now();
    const matches = scanSensitiveData(adversarial);
    expect(matches.length).toBe(1500);
    expect(performance.now() - t0).toBeLessThan(500);
  });
});
