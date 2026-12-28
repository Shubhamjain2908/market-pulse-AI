import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const generateSessionMock = vi.hoisted(() => vi.fn());

vi.mock('../../src/ingestors/kite/client.js', () => ({
  KiteClient: class {
    loginUrl() {
      return 'https://kite.example/login';
    }
    generateSession(requestToken: string) {
      return generateSessionMock(requestToken);
    }
  },
}));

vi.mock('node:readline/promises', () => ({
  createInterface: () => ({
    question: async () => 'reqtoken12345678',
    close: () => {},
  }),
}));

vi.mock('node:child_process', () => ({ exec: () => {} }));

import { resolveKiteAccessToken } from '../../src/agents/portfolio-sync.js';
import { closeDb, getDb, migrate } from '../../src/db/index.js';
import { extractRequestToken, runKiteLogin, upsertEnvVar } from '../../src/ingestors/kite/auth.js';

describe('extractRequestToken', () => {
  it('parses request_token from a redirect URL', () => {
    expect(
      extractRequestToken(
        'https://127.0.0.1:3001/auth/callback?request_token=abc123XYZ&action=login',
      ),
    ).toBe('abc123XYZ');
  });

  it('accepts a bare alphanumeric token', () => {
    expect(extractRequestToken('abc123XYZ')).toBe('abc123XYZ');
  });

  it('returns null for empty or invalid input', () => {
    expect(extractRequestToken('')).toBeNull();
    expect(extractRequestToken('not-a-token')).toBeNull();
  });
});

describe('runKiteLogin', () => {
  let dbPath: string;
  let db: ReturnType<typeof getDb>;
  let dir: string;
  let envPath: string;

  beforeEach(() => {
    dbPath = join(tmpdir(), `mp-kite-login-${Date.now()}-${Math.random()}.db`);
    db = getDb({ path: dbPath });
    migrate(db);
    dir = mkdtempSync(join(tmpdir(), 'mp-env-login-'));
    envPath = join(dir, '.env');
    generateSessionMock.mockReset();
  });

  afterEach(() => {
    closeDb();
    rmSync(dir, { recursive: true, force: true });
    for (const suffix of ['', '-wal', '-shm']) {
      try {
        rmSync(`${dbPath}${suffix}`);
      } catch {
        // best effort
      }
    }
  });

  it('persists the fresh access_token to SQLite config so scheduler reads it first', async () => {
    db.prepare(
      `INSERT INTO config (key, value, updated_at) VALUES ('kite_access_token', 'OLD', CURRENT_TIMESTAMP)`,
    ).run();
    generateSessionMock.mockResolvedValue({
      access_token: 'NEW',
      user_id: 'U1',
      user_name: 'User',
    });

    const res = await runKiteLogin(envPath, db);
    expect(res.accessToken).toBe('NEW');
    expect(resolveKiteAccessToken(db)).toBe('NEW');
    expect(readFileSync(envPath, 'utf8')).toContain('KITE_ACCESS_TOKEN=NEW');
  });
});

describe('upsertEnvVar', () => {
  let dir: string;
  let path: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mp-env-'));
    path = join(dir, '.env');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('creates the file when absent', () => {
    upsertEnvVar(path, 'KITE_ACCESS_TOKEN', 'abc123');
    expect(readFileSync(path, 'utf8')).toBe('KITE_ACCESS_TOKEN=abc123\n');
  });

  it('appends a new key without disturbing existing lines', () => {
    writeFileSync(path, 'KITE_API_KEY=keykeykey\n# important comment\n');
    upsertEnvVar(path, 'KITE_ACCESS_TOKEN', 'abc123');
    expect(readFileSync(path, 'utf8')).toBe(
      'KITE_API_KEY=keykeykey\n# important comment\nKITE_ACCESS_TOKEN=abc123\n',
    );
  });

  it('replaces every assignment line and appends the key at the end', () => {
    writeFileSync(
      path,
      'KITE_API_KEY=keykeykey\nKITE_ACCESS_TOKEN=oldoldold\n# trailing comment\n',
    );
    upsertEnvVar(path, 'KITE_ACCESS_TOKEN', 'newnewnew');
    expect(readFileSync(path, 'utf8')).toBe(
      'KITE_API_KEY=keykeykey\n# trailing comment\nKITE_ACCESS_TOKEN=newnewnew\n',
    );
  });

  it('removes duplicate key lines so only one value remains', () => {
    writeFileSync(path, 'KITE_ACCESS_TOKEN=first\nFOO=bar\nKITE_ACCESS_TOKEN=second\n');
    upsertEnvVar(path, 'KITE_ACCESS_TOKEN', 'third');
    expect(readFileSync(path, 'utf8')).toBe('FOO=bar\nKITE_ACCESS_TOKEN=third\n');
  });

  it('matches export-prefixed and spaced assignments', () => {
    writeFileSync(path, 'export  KITE_ACCESS_TOKEN  =oldtoken\nNEXT=1\n');
    upsertEnvVar(path, 'KITE_ACCESS_TOKEN', 'fresh');
    expect(readFileSync(path, 'utf8')).toBe('NEXT=1\nKITE_ACCESS_TOKEN=fresh\n');
  });

  it('handles a file without trailing newline', () => {
    writeFileSync(path, 'FOO=bar');
    upsertEnvVar(path, 'KITE_ACCESS_TOKEN', 'xyz');
    expect(readFileSync(path, 'utf8')).toBe('FOO=bar\nKITE_ACCESS_TOKEN=xyz\n');
  });
});
