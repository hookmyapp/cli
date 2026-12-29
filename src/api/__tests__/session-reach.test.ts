import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { forceTokenRefresh, rescopeWorkspaceToken } from '../client.js';
import { saveCredentials } from '../../auth/store.js';

// AIT-831: a browser login switches to its workspace before the MCP key is
// minted. A session that lost its reach there would mint a one-organization key.
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hma-reach-'));
  vi.stubEnv('HOOKMYAPP_CONFIG_DIR', dir);
  vi.stubEnv('HOOKMYAPP_API_URL', 'https://test.example.com');
  vi.stubEnv('HOOKMYAPP_API_KEY', '');
  // One body for both endpoints: WorkOS answers snake_case, /auth/rescope camelCase.
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    access_token: 'new', refresh_token: 'r2', accessToken: 'new', refreshToken: 'r2',
  })));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test.each([
  ['a workspace switch', () => rescopeWorkspaceToken('ws_TEST0001')],
  ['a token refresh', () => forceTokenRefresh()],
])('%s keeps the reach of the session, and never adds it to an older one', async (_name, renew) => {
  for (const reach of [{ allOrganizations: true as const }, {}]) {
    await saveCredentials({ accessToken: 'old', refreshToken: 'r1', expiresAt: 0, ...reach });
    await renew();
    const saved = JSON.parse(readFileSync(join(dir, 'credentials.json'), 'utf-8'));
    expect(saved.accessToken).toBe('new');
    expect(saved.allOrganizations).toBe(reach.allOrganizations);
  }
});
