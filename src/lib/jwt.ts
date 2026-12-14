import crypto from 'node:crypto';
import { SignJWT, jwtVerify } from 'jose';
import { env } from '../config/env.js';

const accessSecret = new TextEncoder().encode(env.JWT_ACCESS_SECRET);
const refreshSecret = new TextEncoder().encode(env.JWT_REFRESH_SECRET);

export interface AccessTokenPayload {
  sub: string;
  sid?: number;
  jti?: string;
}

export async function signAccessToken(publicUserId: string, sessionId?: number): Promise<string> {
  return new SignJWT({ sub: publicUserId, ...(sessionId !== undefined ? { sid: sessionId } : {}) })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime(env.JWT_ACCESS_EXPIRES_IN)
    .sign(accessSecret);
}

export async function verifyAccessToken(token: string): Promise<AccessTokenPayload> {
  const { payload } = await jwtVerify(token, accessSecret);
  if (typeof payload.sub !== 'string') {
    throw new Error('Invalid access token subject');
  }
  return {
    sub: payload.sub,
    sid: typeof payload.sid === 'number' ? payload.sid : undefined,
  };
}

export async function signRefreshToken(
  publicUserId: string,
): Promise<{ token: string; tokenHash: string; expiresAt: Date }> {
  const jti = crypto.randomUUID();
  const token = await new SignJWT({ sub: publicUserId, jti })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime(env.JWT_REFRESH_EXPIRES_IN)
    .sign(refreshSecret);

  const { payload } = await jwtVerify(token, refreshSecret);
  const expSeconds = payload.exp ?? Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60;

  return {
    token,
    tokenHash: hashToken(token),
    expiresAt: new Date(expSeconds * 1000),
  };
}

export async function verifyRefreshToken(token: string): Promise<AccessTokenPayload> {
  const { payload } = await jwtVerify(token, refreshSecret);
  if (typeof payload.sub !== 'string') {
    throw new Error('Invalid refresh token subject');
  }
  return { sub: payload.sub, jti: typeof payload.jti === 'string' ? payload.jti : undefined };
}

export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}
