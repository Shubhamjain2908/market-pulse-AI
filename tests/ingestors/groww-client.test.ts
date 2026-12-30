import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GrowwClient } from '../../src/ingestors/groww/client.js';

interface Recorded {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

describe('GrowwClient', () => {
  let server: Server;
  let baseUrl: string;
  let received: Recorded[] = [];

  beforeEach(async () => {
    received = [];
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => {
        body += c;
      });
      req.on('end', () => {
        received.push({
          method: req.method ?? 'GET',
          url: req.url ?? '',
          headers: req.headers,
          body,
        });
        if (req.url === '/v1/token/api/access') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ token: 'groww-tok', isActive: true }));
          return;
        }
        if (req.url === '/v1/holdings/user' && req.headers.authorization === 'Bearer unauth-tok') {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'Unauthorized' }));
          return;
        }
        if (req.url === '/v1/holdings/user') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              status: 'SUCCESS',
              payload: {
                holdings: [
                  {
                    isin: 'INE545U01014',
                    trading_symbol: 'reliance',
                    quantity: 10,
                    average_price: 100,
                    t1_quantity: 3,
                  },
                ],
              },
            }),
          );
          return;
        }
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: 'FAILURE', error: { code: 'GA004', message: 'nope' } }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('exchanges TOTP for a token and parses holdings', async () => {
    const client = new GrowwClient({
      apiKey: 'groww-key',
      totpSecret: 'A'.repeat(32),
      baseUrl,
    });
    const holdings = await client.getHoldings();

    expect(holdings).toHaveLength(1);
    expect(holdings[0]?.trading_symbol).toBe('reliance');
    expect(holdings[0]?.quantity).toBe(10);
    expect(holdings[0]?.t1_quantity).toBe(3);

    const tokenReq = received.find((r) => r.url === '/v1/token/api/access');
    expect(tokenReq?.method).toBe('POST');
    expect(tokenReq?.headers.authorization).toBe('Bearer groww-key');
    expect(JSON.parse(tokenReq?.body ?? '{}')).toMatchObject({ key_type: 'totp' });
    expect(JSON.parse(tokenReq?.body ?? '{}').totp).toMatch(/^\d{6}$/);

    const holdingsReq = received.find((r) => r.url === '/v1/holdings/user');
    expect(holdingsReq?.headers.authorization).toBe('Bearer groww-tok');
    expect(holdingsReq?.headers['x-api-version']).toBe('1.0');
  });

  it('uses a static access token without a TOTP call', async () => {
    const client = new GrowwClient({ accessToken: 'static-tok', baseUrl });
    await client.getHoldings();
    expect(received.some((r) => r.url === '/v1/token/api/access')).toBe(false);
  });

  it('throws on a FAILURE envelope', async () => {
    const bad = new GrowwClient({ accessToken: 'static-tok', baseUrl: `${baseUrl}/missing` });
    await expect(bad.getHoldings()).rejects.toThrow(/Groww holdings error/);
  });

  it('throws a clear HTTP error on a non-envelope 401 body', async () => {
    const bad = new GrowwClient({ accessToken: 'unauth-tok', baseUrl });
    await expect(bad.getHoldings()).rejects.toThrow(/Groww holdings error \(status 401\)/);
  });
});
