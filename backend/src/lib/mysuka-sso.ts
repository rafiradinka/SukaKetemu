import crypto from 'crypto';
import type { createRemoteJWKSet, JWTPayload } from 'jose';
import { z } from 'zod';
import { redis, REDIS_KEYS } from './redis';

let cachedJwks: ReturnType<typeof createRemoteJWKSet> | null = null;

function getJwks(createJwks: typeof createRemoteJWKSet) {
  if (!cachedJwks) {
    const jwksUrl = process.env.MYSUKA_JWKS_URL || 'https://mysuka.web.id/.well-known/jwks.json';
    cachedJwks = createJwks(new URL(jwksUrl));
  }
  return cachedJwks;
}

export class SsoError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly errorCode: string,
    public readonly errorDescription: string
  ) {
    super(errorDescription);
  }
}

export function generatePkceTransaction() {
  const state = crypto.randomBytes(32).toString('base64url');
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto
    .createHash('sha256')
    .update(codeVerifier)
    .digest('base64url');
  const txBinding = crypto.randomBytes(24).toString('base64url');

  return { state, codeVerifier, codeChallenge, txBinding };
}

function getHandoffPayloadSchema() {
  const issuer = process.env.MYSUKA_ISSUER || 'https://mysuka.web.id';
  const clientId = process.env.MYSUKA_CLIENT_ID || 'sukaketemu';

  return z.object({
    iss: z.literal(issuer),
    aud: z.literal(clientId),
    sub: z.string().uuid(),
    iat: z.number(),
    exp: z.number(),
    jti: z.string().min(8),
    typ: z.literal('mysuka_sso'),
    service_id: z.literal('sukaketemu'),
    sid: z.string().optional(),
    profile: z.object({
      nim_nip: z.string().nullable().optional(),
      email: z.string().email(),
      name: z.string().min(1),
      role: z.string(),
      status: z.string(),
      photo_url: z.string().nullable().optional(),
    }),
  });
}

export type VerifiedHandoffClaims = z.infer<ReturnType<typeof getHandoffPayloadSchema>> & {
  profile: { status: 'active' };
};

export function validateHandoffClaims(payload: JWTPayload): VerifiedHandoffClaims {
  const parsed = getHandoffPayloadSchema().safeParse(payload);
  if (!parsed.success) {
    throw new SsoError(400, 'invalid_grant', 'Klaim handoff JWT tidak valid.');
  }

  const now = Math.floor(Date.now() / 1000);
  if (parsed.data.iat > now + 30) {
    throw new SsoError(400, 'invalid_grant', 'Timestamp iat token tidak valid.');
  }

  if (parsed.data.profile.status !== 'active') {
    throw new SsoError(403, 'access_denied', 'Akun My-SUKA tidak aktif atau diblokir.');
  }

  return parsed.data as VerifiedHandoffClaims;
}

/**
 * Menukar one-time authorization code (TTL maks 30 dtk) di server-to-server
 */
export async function exchangeAuthorizationCode(code: string, codeVerifier: string) {
  const issuer = process.env.MYSUKA_ISSUER || 'https://mysuka.web.id';
  const response = await fetch(`${issuer}/api/sso/exchange`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      grant_type: 'authorization_code',
      client_id: process.env.MYSUKA_CLIENT_ID || 'sukaketemu',
      client_secret: process.env.MYSUKA_CLIENT_SECRET,
      code,
      redirect_uri: process.env.MYSUKA_CALLBACK_URL,
      code_verifier: codeVerifier,
    }),
    signal: AbortSignal.timeout(5000),
  });

  if (response.status === 403) {
    throw new SsoError(403, 'access_denied', 'Akun tidak aktif atau tidak diizinkan.');
  }
  if (!response.ok) {
    throw new SsoError(400, 'invalid_grant', 'Authorization code is invalid or expired.');
  }

  const data = (await response.json()) as { access_token?: string };
  if (!data.access_token) {
    throw new SsoError(400, 'invalid_grant', 'Authorization code is invalid or expired.');
  }
  return data.access_token;
}

/**
 * Verifikasi penuh Handoff JWT (RS256, JWKS, claims, status active, & replay protection jti)
 */
export async function verifyHandoffJwt(token: string): Promise<VerifiedHandoffClaims> {
  const issuer = process.env.MYSUKA_ISSUER || 'https://mysuka.web.id';
  const clientId = process.env.MYSUKA_CLIENT_ID || 'sukaketemu';

  let payload: JWTPayload;
  try {
    const { createRemoteJWKSet, jwtVerify } = await import('jose');
    const verified = await jwtVerify(token, getJwks(createRemoteJWKSet), {
      algorithms: ['RS256'],
      issuer,
      audience: clientId,
      clockTolerance: 30, // Maks 30 detik sesuai kontrak
    });
    payload = verified.payload;
  } catch {
    throw new SsoError(400, 'invalid_grant', 'Signature atau masa berlaku handoff token tidak valid.');
  }

  const claims = validateHandoffClaims(payload);

  // Deduplikasi jti (anti-replay): SET NX mengembalikan null jika jti sudah pernah dipakai
  const jtiTtl = Math.max(claims.exp - Math.floor(Date.now() / 1000), 60);
  const isFresh = await redis.set(REDIS_KEYS.ssoJti(claims.jti), '1', {
    nx: true,
    ex: jtiTtl,
  });
  if (!isFresh) {
    throw new SsoError(400, 'invalid_grant', 'Token handoff sudah pernah digunakan.');
  }

  return claims;
}

export function validateBackchannelLogoutClaims(payload: JWTPayload) {
  const issuer = process.env.MYSUKA_ISSUER || 'https://mysuka.web.id';
  const clientId = process.env.MYSUKA_CLIENT_ID || 'sukaketemu';

  const schema = z.object({
    iss: z.literal(issuer),
    aud: z.literal(clientId),
    sub: z.string().uuid(),
    iat: z.number(),
    exp: z.number(),
    jti: z.string().min(8),
    typ: z.literal('mysuka_backchannel_logout'),
    sid: z.string().optional(),
  });

  const parsed = schema.safeParse(payload);
  if (!parsed.success) {
    throw new SsoError(400, 'invalid_grant', 'Logout token claims tidak valid.');
  }

  const now = Math.floor(Date.now() / 1000);
  if (parsed.data.iat > now + 30) {
    throw new SsoError(400, 'invalid_grant', 'Timestamp iat logout token tidak valid.');
  }

  return parsed.data;
}

export async function verifyBackchannelLogoutJwt(token: string) {
  const issuer = process.env.MYSUKA_ISSUER || 'https://mysuka.web.id';
  const clientId = process.env.MYSUKA_CLIENT_ID || 'sukaketemu';

  const { createRemoteJWKSet, jwtVerify } = await import('jose');
  const { payload } = await jwtVerify(token, getJwks(createRemoteJWKSet), {
    algorithms: ['RS256'],
    issuer,
    audience: clientId,
    clockTolerance: 30,
  });

  return validateBackchannelLogoutClaims(payload);
}
