import { MARKET_TOKENS, candlesUrl, ledger, parseCandles, parseTokens, rangeChange, tokensUrl, unrealized } from '../src/core/markets';
import type { Fill } from '../src/core/markets';
import { TOKENS, tokenBySymbol } from '../src/core/swap';
// Real responses from GeckoTerminal (Base), saved on 2026-12-07.
import tokensBody from './fixtures/gt-tokens.json';
import ohlcvBody from './fixtures/gt-ohlcv.json';

const ETH = tokenBySymbol('ETH')!, USDC = tokenBySymbol('USDC')!, VIRTUAL = tokenBySymbol('VIRTUAL')!, CBBTC = tokenBySymbol('cbBTC')!;

describe('market data', () => {
  it('lists every swap token once, ETH standing in for WETH', () => {
    expect(MARKET_TOKENS.map((t) => t.symbol)).not.toContain('WETH');
    expect(MARKET_TOKENS.length).toBe(TOKENS.length - 1);
    expect(tokensUrl([ETH, tokenBySymbol('WETH')!])).toMatch(/multi\/0x4200000000000000000000000000000000000006\?include=top_pools$/);
  });
  it('parses the multi-token response, with ETH priced as WETH', () => {
    const rows = parseTokens([ETH, USDC, VIRTUAL, CBBTC], tokensBody);
    expect(rows.map((r) => r.token.symbol)).toEqual(['ETH', 'USDC', 'VIRTUAL']); // cbBTC wasn't in the response
    for (const r of rows) { expect(r.price).toBeGreaterThan(0); expect(r.volume24h).toBeGreaterThanOrEqual(0); }
    expect(rows[0].price).toBeGreaterThan(100);
    expect(Math.abs(rows[1].price - 1)).toBeLessThan(0.05);
    expect(typeof rows[2].change24h).toBe('number'); // VIRTUAL is its top pool's base token
    expect(rows[2].pool).toMatch(/^0x[0-9a-f]+$/);
  });
  it('only takes a pool\'s 24h change when the token is its base', () => {
    const body = {
      data: [{ id: 'base_0xa', attributes: { address: USDC.address.toLowerCase(), price_usd: '1.0' }, relationships: { top_pools: { data: [{ id: 'base_0xp' }] } } }],
      included: [{ id: 'base_0xp', attributes: { address: '0xp', price_change_percentage: { h24: '6.3' } }, relationships: { base_token: { data: { id: 'base_0xweth' } } } }],
    };
    expect(parseTokens([USDC], body)[0].change24h).toBeNull();
  });
  it('parses candles oldest first and works out the change', () => {
    const cs = parseCandles(ohlcvBody);
    expect(cs.length).toBe(5);
    for (let i = 1; i < cs.length; i++) expect(cs[i].t).toBeGreaterThan(cs[i - 1].t);
    for (const c of cs) { expect(c.h).toBeGreaterThanOrEqual(Math.max(c.o, c.c) - 1e-6); expect(c.l).toBeLessThanOrEqual(Math.min(c.o, c.c) + 1e-6); }
    expect(rangeChange([{ t: 1, o: 100, h: 0, l: 0, c: 0, v: 0 }, { t: 2, o: 0, h: 0, l: 0, c: 110, v: 0 }])).toBeCloseTo(10);
    expect(parseCandles({})).toEqual([]);
    expect(candlesUrl('0xp', ETH, '1D')).toContain('ohlcv/minute?aggregate=15&limit=96');
  });
});

describe('cost basis', () => {
  const f = (at: number, from: string, to: string, amountIn: number, amountOut: number, usdIn: number, usdOut: number): Fill => ({ at, hash: 'h' + at, from, to, amountIn, amountOut, usdIn, usdOut });
  it('averages cost on buys and books profit on sells', () => {
    const m = ledger([
      f(1, 'USDC', 'ETH', 100, 0.1, 100, 99.9),  // bought 0.1 ETH for $100
      f(2, 'USDC', 'ETH', 150, 0.1, 150, 149.8), // and 0.1 more for $150: avg $1250
      f(3, 'ETH', 'USDC', 0.1, 140, 140.2, 140), // sold half for $140
    ]);
    const eth = m.get('ETH')!;
    expect(eth.qty).toBeCloseTo(0.1);
    expect(eth.cost).toBeCloseTo(125);
    expect(eth.realized).toBeCloseTo(15);
    expect(unrealized(eth, 1500, 0.1)).toBeCloseTo(25);
    expect(m.has('USDC')).toBe(false); // stablecoins aren't tracked
  });
  it('ignores sells of tokens not bought here, and caps at what is held', () => {
    const m = ledger([f(1, 'USDC', 'VIRTUAL', 10, 40, 10, 10), f(2, 'VIRTUAL', 'USDC', 100, 30, 30, 30)]);
    const v = m.get('VIRTUAL')!;
    expect(v.qty).toBe(0);
    expect(v.realized).toBeCloseTo(30 * 0.4 - 10); // only the 40 bought here count
    expect(unrealized({ symbol: 'X', qty: 10, cost: 20, realized: 0 }, 3, 4)).toBeCloseTo(4 * 3 - 8);
  });
});
