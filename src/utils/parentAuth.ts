export const PARENT_AUTH_ITERATIONS = 310_000;
export const PARENT_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const PARENT_SESSION_KEY = 'kids-coins-parent-session-v1';
export const LOCAL_AUTH_KEY = 'kids-coins-parent-auth-v1';
export const LEGACY_PIN_KEY = 'kids-coins-parent-pin';

export interface ParentAuthConfig {
  scheme: 'pbkdf2-sha256';
  salt: string;
  hash: string;
  iterations: number;
  passwordVersion: string;
  updatedAt: string;
}

interface ParentSession {
  scope: string;
  passwordVersion: string;
  expiresAt: number;
  mode: 'server' | 'static';
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  bytes.forEach(byte => { binary += String.fromCharCode(byte); });
  return btoa(binary);
}

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  return Uint8Array.from(binary, char => char.charCodeAt(0));
}

function constantTimeEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) difference |= left[index] ^ right[index];
  return difference === 0;
}

async function derive(password: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: salt as BufferSource, iterations },
    key,
    256,
  );
  return new Uint8Array(bits);
}

export async function createParentAuth(password: string, options?: { allowLegacyPin?: boolean }): Promise<ParentAuthConfig> {
  if (password.length < 8 && !options?.allowLegacyPin) throw new Error('家长密码至少需要 8 位');
  if (!password) throw new Error('家长密码不能为空');
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await derive(password, salt, PARENT_AUTH_ITERATIONS);
  return {
    scheme: 'pbkdf2-sha256',
    salt: bytesToBase64(salt),
    hash: bytesToBase64(hash),
    iterations: PARENT_AUTH_ITERATIONS,
    passwordVersion: crypto.randomUUID(),
    updatedAt: new Date().toISOString(),
  };
}

export async function verifyParentPassword(password: string, config: ParentAuthConfig): Promise<boolean> {
  if (config.scheme !== 'pbkdf2-sha256' || config.iterations < 100_000) return false;
  const actual = await derive(password, base64ToBytes(config.salt), config.iterations);
  return constantTimeEqual(actual, base64ToBytes(config.hash));
}

export function authScope(gistId: string): string {
  return gistId.trim() ? `gist:${gistId.trim()}` : 'local-only';
}

export function saveParentSession(scope: string, passwordVersion: string, mode: 'server' | 'static'): void {
  const session: ParentSession = {
    scope,
    passwordVersion,
    mode,
    expiresAt: Date.now() + PARENT_SESSION_TTL_MS,
  };
  localStorage.setItem(PARENT_SESSION_KEY, JSON.stringify(session));
}

export function readParentSession(scope: string, passwordVersion: string): ParentSession | null {
  try {
    const session = JSON.parse(localStorage.getItem(PARENT_SESSION_KEY) || 'null') as ParentSession | null;
    if (!session || session.scope !== scope || session.passwordVersion !== passwordVersion || session.expiresAt <= Date.now()) {
      clearParentSession();
      return null;
    }
    return session;
  } catch {
    clearParentSession();
    return null;
  }
}

export function clearParentSession(): void {
  localStorage.removeItem(PARENT_SESSION_KEY);
}

export function readLocalAuth(): ParentAuthConfig | undefined {
  try {
    return JSON.parse(localStorage.getItem(LOCAL_AUTH_KEY) || 'null') || undefined;
  } catch {
    return undefined;
  }
}

export function writeLocalAuth(config: ParentAuthConfig): void {
  localStorage.setItem(LOCAL_AUTH_KEY, JSON.stringify(config));
}

export async function postParentAuth(action: 'verify' | 'status' | 'logout', body: Record<string, unknown>): Promise<Response | null> {
  if (action === 'verify') {
    // Confirm the auth API without sending a password to a static host.
    const capability = await fetch('/api/auth/capabilities', { cache: 'no-store' }).catch(() => null);
    if (!capability?.ok) return null;
    const config = await capability.json().catch(() => null);
    if (config?.kidScoreParentAuth !== true) return null;
    return fetch('/api/auth/verify', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }).catch(() => new Response(null, { status: 503 }));
  }
  try {
    const response = await fetch(`/api/auth/${action}`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (response.status === 404 || response.status === 503) return null;
    return response;
  } catch {
    return null;
  }
}
