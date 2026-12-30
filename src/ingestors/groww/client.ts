/**
 * Groww Trade API holdings client (hand-rolled, got + zod, mirrors KiteClient).
 * Docs: https://groww.in/trade-api/docs/curl/portfolio
 *
 * Auth: TOTP flow (`POST /v1/token/api/access` with key_type "totp") or a
 * static GROWW_ACCESS_TOKEN. Note: Groww docs say the TOTP flow needs daily
 * approval on the Groww Cloud API keys page — verify on the real account.
 */

import got, { type Got } from 'got';
import { generate } from 'otplib';
import { z } from 'zod';
import { config } from '../../config/env.js';

export interface GrowwClientOptions {
  apiKey?: string;
  totpSecret?: string;
  accessToken?: string;
  baseUrl?: string;
  timeoutMs?: number;
}

const GrowwTokenResponseSchema = z.object({
  token: z.string(),
});

const GrowwHoldingSchema = z.object({
  isin: z.string().optional(),
  trading_symbol: z.string(),
  quantity: z.number(),
  average_price: z.number(),
  t1_quantity: z.number().optional(),
});

export type GrowwHolding = z.infer<typeof GrowwHoldingSchema>;

const GrowwHoldingsEnvelopeSchema = z.object({
  status: z.string(),
  payload: z
    .object({
      holdings: z.array(GrowwHoldingSchema),
    })
    .optional(),
  error: z
    .object({
      code: z.string().optional(),
      message: z.string().optional(),
    })
    .optional(),
});

export class GrowwClient {
  private readonly apiKey: string;
  private readonly totpSecret: string | undefined;
  private accessToken: string | undefined;
  private readonly http: Got;

  constructor(opts: GrowwClientOptions = {}) {
    this.apiKey = opts.apiKey ?? config.GROWW_API_KEY ?? '';
    this.totpSecret = opts.totpSecret ?? config.GROWW_TOTP_SECRET;
    this.accessToken = opts.accessToken ?? config.GROWW_ACCESS_TOKEN;
    this.http = got.extend({
      prefixUrl: opts.baseUrl ?? config.GROWW_API_BASE,
      timeout: { request: opts.timeoutMs ?? 30_000 },
      retry: {
        limit: 2,
        methods: ['GET'],
        statusCodes: [408, 429, 500, 502, 503, 504],
      },
      headers: { Accept: 'application/json', 'X-API-VERSION': '1.0' },
      throwHttpErrors: false,
    });
  }

  async resolveAccessToken(): Promise<string> {
    const existing = this.accessToken?.trim();
    if (existing) return existing;
    if (!this.apiKey || !this.totpSecret) {
      throw new Error('Groww: set GROWW_ACCESS_TOKEN or GROWW_API_KEY + GROWW_TOTP_SECRET.');
    }
    const totp = await generate({ secret: this.totpSecret });
    const res = await this.http.post('v1/token/api/access', {
      headers: { Authorization: `Bearer ${this.apiKey}` },
      json: { key_type: 'totp', totp },
      retry: { limit: 0 },
      responseType: 'text',
    });
    const parsed = this.parseJson(res.body, res.statusCode);
    if (res.statusCode >= 400) {
      throw new Error(`Groww token error (status ${res.statusCode}): ${res.body.slice(0, 200)}`);
    }
    const token = GrowwTokenResponseSchema.parse(parsed).token;
    this.accessToken = token;
    return token;
  }

  async getHoldings(): Promise<GrowwHolding[]> {
    const token = await this.resolveAccessToken();
    const res = await this.http.get('v1/holdings/user', {
      headers: { Authorization: `Bearer ${token}` },
      responseType: 'text',
    });
    const parsed = this.parseJson(res.body, res.statusCode);
    if (res.statusCode >= 400) {
      throw new Error(`Groww holdings error (status ${res.statusCode}): ${res.body.slice(0, 200)}`);
    }
    const envelope = GrowwHoldingsEnvelopeSchema.parse(parsed);
    if (envelope.status !== 'SUCCESS') {
      const detail = envelope.error?.message ?? envelope.error?.code ?? 'unknown error';
      throw new Error(`Groww holdings error (status ${res.statusCode}): ${detail}`);
    }
    return envelope.payload?.holdings ?? [];
  }

  private parseJson(body: string, statusCode: number): unknown {
    try {
      return JSON.parse(body);
    } catch (err) {
      throw new Error(`Groww returned non-JSON (status ${statusCode}): ${body.slice(0, 200)}`, {
        cause: err,
      });
    }
  }
}
