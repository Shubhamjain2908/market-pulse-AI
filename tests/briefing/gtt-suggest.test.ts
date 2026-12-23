import { describe, expect, it } from 'vitest';
import {
  GTT_EXPERIMENTAL_SLEEVE_PCT,
  qtyFromWeight,
  ticketSide,
} from '../../src/briefing/gtt-suggest.js';

describe('gtt-suggest helpers', () => {
  it('floors CNC qty from weight × book / entry', () => {
    expect(qtyFromWeight(1_000_000, 5, 1325)).toBe(37);
    expect(qtyFromWeight(1_000_000, null, 1325)).toBeNull();
    expect(qtyFromWeight(0, 5, 1325)).toBeNull();
  });

  it('picks protective SELL when stop is below entry', () => {
    expect(ticketSide(1325, 1293)).toBe('SELL_PROTECTIVE');
    expect(ticketSide(1235, 1259)).toBe('BUY_ENTRY');
  });

  it('keeps experimental sleeve at 20%', () => {
    expect(GTT_EXPERIMENTAL_SLEEVE_PCT).toBe(20);
  });
});
