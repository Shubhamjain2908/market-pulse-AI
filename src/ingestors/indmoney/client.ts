/**
 * INDmoney / INDstocks holdings client (hand-rolled, got + zod, mirrors KiteClient).
 * Docs: https://api-docs.indstocks.com/portfolio_funds/ and https://api-docs.indstocks.com/Users/
 *
 * Auth: TOTP flow (`POST https://api.indmoney.com/generate/token`, `x-api-key` +
 * `{mpin, totp}`), or a static INDMONEY_ACCESS_TOKEN. Token generation is never
 * retried: the API allows 1 token per 60s, a new token kills the previous one,
 * and 5 wrong TOTP codes lock the account for 15 minutes.
 */

import got, { type Got } from 'got';
import { generate } from 'otplib';
import { z } from 'zod';
import { config } from '../../config/env.js';

export interface IndMoneyClientOptions {
  clientId?: string;
  mpin?: string;
  totpSecret?: string;
  accessToken?: string;
  authBase?: string;
  apiBase?: string;
  timeoutMs?: number;
}

const IndMoneyTokenResponseSchema = z.object({
  token: z.string(),
});

const IndMoneyHoldingSchema = z.object({
  security_id: z.string().optional(),
  symbol: z.string(),
  isin: z.string().optional(),
  total_qty: z.number(),
  used_qty: z.number().optional(),
  avg_price: z.number(),
  t1_qty: z.number().optional(),
});

export type IndMoneyHolding = z.infer<typeof IndMoneyHoldingSchema>;

const IndMoneyHoldingsEnvelopeSchema = z.object({
  status: z.string(),
  data: z.array(IndMoneyHoldingSchema).optional(),
  message: z.string().optional(),
});

export class IndMoneyClient {
  private readonly clientId: string;
  private readonly mpin: string | undefined;
  private readonly totpSecret: string | undefined;
  private accessToken: string | undefined;
  private readonly authHttp: Got;
  private readonly apiHttp: Got;

  constructor(opts: IndMoneyClientOptions = {}) {
    this.clientId = opts.clientId ?? config.INDMONEY_CLIENT_ID ?? '';
    this.mpin = opts.mpin ?? config.INDMONEY_MPIN;
    this.totpSecret = opts.totpSecret ?? config.INDMONEY_TOTP_SECRET;
    this.accessToken = opts.accessToken ?? config.INDMONEY_ACCESS_TOKEN;
    const timeout = { request: opts.timeoutMs ?? 30_000 };
    this.authHttp = got.extend({
      prefixUrl: opts.authBase ?? config.INDMONEY_AUTH_BASE,
      timeout,
      retry: { limit: 0 },
      throwHttpErrors: false,
    });
    this.apiHttp = got.extend({
      prefixUrl: opts.apiBase ?? config.INDMONEY_API_BASE,
      timeout,
      retry: {
        limit: 2,
        methods: ['GET'],
        statusCodes: [408, 429, 500, 502, 503, 504],
      },
      throwHttpErrors: false,
    });
  }

  async resolveAccessToken(): Promise<string> {
    const existing = this.accessToken?.trim();
    if (existing) return existing;
    if (!this.clientId || !this.mpin || !this.totpSecret) {
      throw new Error(
        'INDmoney: set INDMONEY_ACCESS_TOKEN or INDMONEY_CLIENT_ID + INDMONEY_MPIN + INDMONEY_TOTP_SECRET.',
      );
    }
    const totp = await generate({ secret: this.totpSecret });
    const res = await this.authHttp.post('generate/token', {
      headers: { 'x-api-key': this.clientId },
      json: { mpin: this.mpin, totp },
      retry: { limit: 0 },
      responseType: 'text',
    });
    if (res.statusCode >= 400) {
      throw new Error(`INDmoney token error (status ${res.statusCode}): ${res.body.slice(0, 200)}`);
    }
    const parsed = this.parseJson(res.body, res.statusCode);
    const token = IndMoneyTokenResponseSchema.parse(parsed).token;
    this.accessToken = token;
    return token;
  }

  async getHoldings(): Promise<IndMoneyHolding[]> {
    const token = await this.resolveAccessToken();
    const res = await this.apiHttp.get('portfolio/holdings', {
      headers: { Authorization: token },
      responseType: 'text',
    });
    const parsed = this.parseJson(res.body, res.statusCode);
    if (res.statusCode >= 400) {
      throw new Error(
        `INDmoney holdings error (status ${res.statusCode}): ${res.body.slice(0, 200)}`,
      );
    }
    const envelope = IndMoneyHoldingsEnvelopeSchema.parse(parsed);
    if (envelope.status !== 'success') {
      throw new Error(
        `INDmoney holdings error (status ${res.statusCode}): ${envelope.message ?? 'unknown error'}`,
      );
    }
    return envelope.data ?? [];
  }

  private parseJson(body: string, statusCode: number): unknown {
    try {
      return JSON.parse(body);
    } catch (err) {
      throw new Error(`INDmoney returned non-JSON (status ${statusCode}): ${body.slice(0, 200)}`, {
        cause: err,
      });
    }
  }
}
