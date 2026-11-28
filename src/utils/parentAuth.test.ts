import assert from 'node:assert/strict';
import test from 'node:test';
import {
  PARENT_SESSION_KEY,
  authScope,
  clearParentSession,
  createParentAuth,
  postParentAuth,
  readParentSession,
  saveParentSession,
  verifyParentPassword,
} from './parentAuth';

test('static hosting receives only a capability check, without a password', async (context) => {
  const fetchMock = context.mock.method(globalThis, 'fetch', async () =>
    new Response('Not found', { status: 404 }));
  assert.equal(await postParentAuth('verify', { password: 'test-fixture-password' }), null);
  assert.equal(fetchMock.mock.callCount(), 1);
  assert.deepEqual(fetchMock.mock.calls[0].arguments, ['/api/auth/capabilities', { cache: 'no-store' }]);
});

class MemoryStorage {
  private values = new Map<string, string>();
  getItem(key: string) { return this.values.get(key) ?? null; }
  setItem(key: string, value: string) { this.values.set(key, value); }
  removeItem(key: string) { this.values.delete(key); }
  clear() { this.values.clear(); }
  key(index: number) { return [...this.values.keys()][index] ?? null; }
  get length() { return this.values.size; }
}

Object.defineProperty(globalThis, 'localStorage', { value: new MemoryStorage(), configurable: true });

test('salted hashes verify only the correct password', async () => {
  const record = await createParentAuth('correct horse battery staple');
  assert.equal(await verifyParentPassword('correct horse battery staple', record), true);
  assert.equal(await verifyParentPassword('wrong password', record), false);
  assert.notEqual(record.hash, 'correct horse battery staple');
});

test('the same password gets a different salt, hash, and version', async () => {
  const first = await createParentAuth('a sufficiently long password');
  const second = await createParentAuth('a sufficiently long password');
  assert.notEqual(first.salt, second.salt);
  assert.notEqual(first.hash, second.hash);
  assert.notEqual(first.passwordVersion, second.passwordVersion);
});

test('an existing short legacy PIN can be migrated but cannot be newly created', async () => {
  await assert.rejects(() => createParentAuth('1234'), /至少需要 8 位/);
  const migrated = await createParentAuth('1234', { allowLegacyPin: true });
  assert.equal(await verifyParentPassword('1234', migrated), true);
  assert.notEqual(migrated.hash, '1234');
});

test('persistent sessions are scoped and invalidated by password version changes', () => {
  localStorage.clear();
  const scope = authScope('gist-one');
  saveParentSession(scope, 'version-one', 'static');
  assert.ok(readParentSession(scope, 'version-one'));
  assert.equal(readParentSession(authScope('gist-two'), 'version-one'), null);

  saveParentSession(scope, 'version-one', 'static');
  assert.equal(readParentSession(scope, 'version-two'), null);
  assert.equal(localStorage.getItem(PARENT_SESSION_KEY), null);
  clearParentSession();
});
