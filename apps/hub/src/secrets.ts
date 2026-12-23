import { createHash, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { WorkspaceIdSchema } from '@councilit/shared';

const HKDF_SALT = 'councilit-hkdf-v1';
const MIN_MASTER_SECRET_LENGTH = 16;
const DEV_SENTINELS = new Set(['dev-owner-key', 'dev-runner-secret']);

export function deriveHkdfKey(masterSecret: string, info: string, encoding: 'hex' | 'base64url' = 'base64url'): string {
  return Buffer.from(hkdfSync('sha256', masterSecret, HKDF_SALT, info, 32)).toString(encoding);
}

export interface ResolveHubSecretsInput {
  masterSecret?: string;
  ownerAdminKey?: string;
  runnerSecret?: string;
  sessionSecret?: string;
  isLocalDev: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface ResolvedHubSecrets {
  masterSecretConfigured: boolean;
  ownerAdminKey: string;
  ownerAdminKeys: string[];
  sessionSecret: string;
  sessionVerifySecrets: string[];
  getRunnerSecrets(workspaceId: string): string[];
  verifyBootstrapSecret(candidate: string): boolean;
}

const dedupe = (values: Array<string | undefined>): string[] => [...new Set(values.filter((v): v is string => Boolean(v)))];

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8'), bb = Buffer.from(b, 'utf8');
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

function isPlaceholderSecret(val: string): boolean {
  return val.toLowerCase().startsWith('replace-with-') || DEV_SENTINELS.has(val);
}

export function resolveHubSecrets(input: ResolveHubSecretsInput): ResolvedHubSecrets {
  const env = input.env ?? process.env;
  const rawMaster = (input.masterSecret ?? env.COUNCIL_MASTER_SECRET ?? '').trim();
  if (rawMaster && !input.isLocalDev && (rawMaster.length < MIN_MASTER_SECRET_LENGTH || isPlaceholderSecret(rawMaster))) {
    throw new Error(`COUNCIL_MASTER_SECRET must be at least ${MIN_MASTER_SECRET_LENGTH} characters and non-placeholder in production.`);
  }

  const masterSecretConfigured = rawMaster.length > 0;
  const allowDevOwner = input.isLocalDev || input.ownerAdminKey === 'dev-owner-key';
  const allowDevRunner = input.isLocalDev || input.runnerSecret === 'dev-runner-secret';

  const derivedOwner = masterSecretConfigured ? deriveHkdfKey(rawMaster, 'councilit:owner-bootstrap:v1', 'base64url') : '';
  const rawLegacyOwner = (input.ownerAdminKey ?? env.COUNCIL_OWNER_KEY ?? '').trim();
  const validLegacyOwner = rawLegacyOwner && (allowDevOwner || rawLegacyOwner !== 'dev-owner-key') ? rawLegacyOwner : '';
  const ownerAdminKeys = dedupe([derivedOwner, validLegacyOwner, !derivedOwner && !validLegacyOwner && input.isLocalDev ? 'dev-owner-key' : '']);
  const ownerAdminKey = ownerAdminKeys[0] ?? '';

  const derivedSession = masterSecretConfigured ? deriveHkdfKey(rawMaster, 'councilit:session:v1', 'hex') : '';
  const legacySession = (input.sessionSecret ?? env.COUNCIL_SESSION_SECRET ?? '').trim();
  const ownerDerivedSession = validLegacyOwner
    ? createHash('sha256').update(`ci-session:${validLegacyOwner}`).digest('hex')
    : !derivedSession && !legacySession && ownerAdminKey
      ? createHash('sha256').update(`ci-session:${ownerAdminKey}`).digest('hex')
      : '';
  const sessionVerifySecrets = dedupe([derivedSession, legacySession, ownerDerivedSession]);
  const sessionSecret = sessionVerifySecrets[0] ?? randomBytes(32).toString('hex');
  if (sessionVerifySecrets.length === 0) sessionVerifySecrets.push(sessionSecret);

  const explicitPersonalRunner = (input.runnerSecret ?? env.COUNCIL_RUNNER_SECRET ?? '').trim();
  const getRunnerSecrets = (workspaceId: string): string[] => {
    const parsedWs = WorkspaceIdSchema.safeParse(workspaceId.trim().toLowerCase());
    if (!parsedWs.success) return [];
    const normWs = parsedWs.data;
    const wsEnvKey = `COUNCIL_RUNNER_SECRET_${normWs.toUpperCase()}`;
    const hasWsOverride = Object.prototype.hasOwnProperty.call(env, wsEnvKey);
    const wsLegacy = (env[wsEnvKey] ?? '').trim();
    const legacyFallback = hasWsOverride ? wsLegacy : normWs === 'personal' ? explicitPersonalRunner : '';
    const derivedWs = masterSecretConfigured ? deriveHkdfKey(rawMaster, `councilit:runner:${normWs}:v1`, 'base64url') : '';
    const devFallback = !derivedWs && !legacyFallback && !hasWsOverride && normWs === 'personal' && input.isLocalDev ? 'dev-runner-secret' : '';
    return dedupe([derivedWs, legacyFallback, devFallback]).filter((s) => allowDevRunner || s !== 'dev-runner-secret');
  };

  const bootstrapCandidates = dedupe([rawMaster, ...ownerAdminKeys]).filter((s) => input.isLocalDev || s !== 'dev-owner-key');
  const verifyBootstrapSecret = (candidate: string): boolean => {
    if (!candidate) return false;
    let matched = false;
    for (const secret of bootstrapCandidates) {
      if (safeEqual(candidate, secret)) matched = true;
    }
    return matched;
  };

  return { masterSecretConfigured, ownerAdminKey, ownerAdminKeys, sessionSecret, sessionVerifySecrets, getRunnerSecrets, verifyBootstrapSecret };
}
