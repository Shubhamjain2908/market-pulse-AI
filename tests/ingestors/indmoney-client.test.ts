import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { IndMoneyClient } from '../../src/ingestors/indmoney/client.js';

interface Recorded {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

describe('IndMoneyClient', () => {
  let server: Server;
  let baseUrl: string;
  let received: Recorded[] = [];
  let authStatus = 200;

  beforeEach(async () => {
    received = [];
    authStatus = 200;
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
        if (req.url === '/generate/token') {
          res.writeHead(authStatus, { 'content-type': 'application/json' });
          res.end(
            authStatus === 200
              ? JSON.stringify({ token: 'ind-tok', expires_in: 1752557400 })
              : JSON.stringify({ error: 'bad totp' }),
          );
          return;
        }
        if (req.url === '/portfolio/holdings' && req.headers.authorization === 'unauth-tok') {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'Unauthorized' }));
          return;
        }
        if (req.url === '/portfolio/holdings') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              status: 'success',
              data: [
                {
                  security_id: '18520',
                  symbol: 'cupid',
                  isin: 'INE509F01029',
                  total_qty: 1,
                  avg_price: 217.3,
                  t1_qty: 1,
                },
              ],
            }),
          );
          return;
        }
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: 'error', message: 'nope' }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('exchanges MPIN + TOTP and sends bare Authorization token on holdings', async () => {
    const client = new IndMoneyClient({
      clientId: 'client-id',
      mpin: '1234',
      totpSecret: 'A'.repeat(32),
      authBase: baseUrl,
      apiBase: baseUrl,
    });
    const holdings = await client.getHoldings();

    expect(holdings).toHaveLength(1);
    expect(holdings[0]?.symbol).toBe('cupid');
    expect(holdings[0]?.total_qty).toBe(1);

    const tokenReq = received.find((r) => r.url === '/generate/token');
    expect(tokenReq?.method).toBe('POST');
    expect(tokenReq?.headers['x-api-key']).toBe('client-id');
    const tokenBody = JSON.parse(tokenReq?.body ?? '{}');
    expect(tokenBody.mpin).toBe('1234');
    expect(tokenBody.totp).toMatch(/^\d{6}$/);

    const holdingsReq = received.find((r) => r.url === '/portfolio/holdings');
    expect(holdingsReq?.headers.authorization).toBe('ind-tok');
  });

  it('does not retry token generation on a 4xx response', async () => {
    authStatus = 400;
    const client = new IndMoneyClient({
      clientId: 'client-id',
      mpin: '1234',
      totpSecret: 'A'.repeat(32),
      authBase: baseUrl,
      apiBase: baseUrl,
    });
    await expect(client.getHoldings()).rejects.toThrow(/INDmoney token error/);
    expect(received.filter((r) => r.url === '/generate/token')).toHaveLength(1);
  });

  it('throws a clear HTTP error on a non-envelope 401 body', async () => {
    const bad = new IndMoneyClient({
      accessToken: 'unauth-tok',
      authBase: baseUrl,
      apiBase: baseUrl,
    });
    await expect(bad.getHoldings()).rejects.toThrow(/INDmoney holdings error \(status 401\)/);
  });

  it('uses a static access token without a token call', async () => {
    const client = new IndMoneyClient({
      accessToken: 'static-tok',
      authBase: baseUrl,
      apiBase: baseUrl,
    });
    await client.getHoldings();
    expect(received.some((r) => r.url === '/generate/token')).toBe(false);
  });
});
