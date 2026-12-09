import gt from './fixtures/gt-aero-pools.json';
import {
  AERO_ROUTER, POOLS, SEL, addLiquidityCall, atLeast, feeApr, loadDeposits, pairAmount, parseGtPools, poolToken, recordDeposit,
  removeLiquidityCall, reservesAB, sorted, underlying, vsHolding, words,
} from '../src/core/liquidity';

const ME = '0x1111111111111111111111111111111111111111';
const wethUsdc = POOLS.find((p) => p.a === 'WETH' && p.b === 'USDC' && !p.stable)!;
const usdcAero = POOLS.find((p) => p.a === 'USDC' && p.b === 'AERO')!;
const arg = (data: string, i: number) => data.slice(10 + i * 64, 10 + (i + 1) * 64);

describe('pools', () => {
  it('lists unique pools of verified tokens', () => {
    expect(new Set(POOLS.map((p) => p.address)).size).toBe(POOLS.length);
    for (const p of POOLS) {
      expect(p.address).toMatch(/^0x[0-9a-f]{40}$/);
      expect(() => poolToken(p.a)).not.toThrow();
      expect(() => poolToken(p.b)).not.toThrow();
    }
  });
  it('orders tokens as the contract does and maps reserves back', () => {
    const [t0, t1] = sorted(wethUsdc);
    expect([t0.symbol, t1.symbol]).toEqual(['WETH', 'USDC']);
    expect(reservesAB(wethUsdc, 5n, 7n)).toEqual({ a: 5n, b: 7n });
    const [u0] = sorted(usdcAero); // USDC 0x8335… < AERO 0x9401…
    expect(u0.symbol).toBe('USDC');
    const flipped = { ...usdcAero, a: 'AERO', b: 'USDC' };
    expect(reservesAB(flipped, 5n, 7n)).toEqual({ a: 7n, b: 5n });
  });
});

describe('router calls', () => {
  const dl = 1_900_000_000n;
  it('deposits ETH as value with addLiquidityETH', () => {
    const c = addLiquidityCall(wethUsdc, { a: 10n ** 17n, b: 150_000_000n, minA: 99n * 10n ** 15n, minB: 149_000_000n }, ME, dl);
    expect(c.to).toBe(AERO_ROUTER);
    expect(c.data.slice(0, 10)).toBe(SEL.addLiquidityETH);
    expect(BigInt(c.value)).toBe(10n ** 17n);
    expect(arg(c.data, 0)).toBe(poolToken('USDC').address.slice(2).toLowerCase().padStart(64, '0'));
    expect(BigInt('0x' + arg(c.data, 1))).toBe(0n); // volatile
    expect(BigInt('0x' + arg(c.data, 2))).toBe(150_000_000n);
    expect(BigInt('0x' + arg(c.data, 3))).toBe(149_000_000n);
    expect(BigInt('0x' + arg(c.data, 4))).toBe(99n * 10n ** 15n);
    expect(arg(c.data, 5)).toBe(ME.slice(2).padStart(64, '0'));
    expect(BigInt('0x' + arg(c.data, 6))).toBe(dl);
  });
  it('uses addLiquidity without value when neither side is ETH', () => {
    const c = addLiquidityCall(usdcAero, { a: 10n, b: 20n, minA: 9n, minB: 19n }, ME, dl);
    expect(c.data.slice(0, 10)).toBe(SEL.addLiquidity);
    expect(c.value).toBe('0x0');
    expect(c.data.length).toBe(10 + 9 * 64);
  });
  it('withdraws to ETH with removeLiquidityETH', () => {
    const c = removeLiquidityCall(wethUsdc, 1234n, 5n, 6n, ME, dl);
    expect(c.data.slice(0, 10)).toBe(SEL.removeLiquidityETH);
    expect(BigInt('0x' + arg(c.data, 2))).toBe(1234n);
    expect(BigInt('0x' + arg(c.data, 3))).toBe(6n); // USDC minimum
    expect(BigInt('0x' + arg(c.data, 4))).toBe(5n); // ETH minimum
  });
  it('refuses empty amounts', () => {
    expect(() => addLiquidityCall(wethUsdc, { a: 0n, b: 1n, minA: 0n, minB: 0n }, ME, dl)).toThrow('Enter an amount.');
    expect(() => removeLiquidityCall(wethUsdc, 0n, 0n, 0n, ME, dl)).toThrow('Nothing to withdraw.');
    expect(() => addLiquidityCall(wethUsdc, { a: 1n, b: 1n, minA: 0n, minB: 0n }, 'nope', dl)).toThrow('bad address');
  });
});

describe('maths', () => {
  it('pairs amounts at the pool ratio and applies slippage', () => {
    expect(pairAmount(10n ** 18n, 100n * 10n ** 18n, 150_000n * 10n ** 6n)).toBe(1500n * 10n ** 6n);
    expect(() => pairAmount(1n, 0n, 1n)).toThrow('empty');
    expect(atLeast(10_000n, 50)).toBe(9_950n);
  });
  it('works out the tokens behind LP tokens', () => {
    expect(underlying(25n, 100n, 400n, 800n)).toEqual({ a: 100n, b: 200n });
    expect(underlying(1n, 0n, 1n, 1n)).toEqual({ a: 0n, b: 0n });
  });
  it('estimates the yearly fee return from a day', () => {
    expect(feeApr(100_000, 30, 1_000_000)).toBeCloseTo(10.95, 2);
    expect(feeApr(1, 30, 0)).toBeNull();
  });
  it('compares with holding', () => {
    // Deposited 1 ETH + 1,000 USDC; ETH doubled; the pool now holds 0.7071 ETH + 1,414.2 USDC for us.
    expect(vsHolding({ a: 0.7071, b: 1414.2 }, { a: 1, b: 1000 }, { a: 2000, b: 1 })).toBeCloseTo(-171.6, 0);
  });
  it('splits ABI words', () => {
    expect(words('0x' + '1'.padStart(64, '0') + '2'.padStart(64, '0'))).toEqual([1n, 2n]);
    expect(words('0x')).toEqual([]);
  });
});

describe('GeckoTerminal', () => {
  it('reads liquidity, volume and prices per side (real response)', () => {
    const m = parseGtPools(gt);
    const aero = m.get(usdcAero.address)!;
    expect(aero.tvl).toBeGreaterThan(1_000_000);
    expect(aero.prices.get('USDC')).toBeCloseTo(1, 1);
    expect(aero.prices.get('AERO')).toBeLessThan(5);
    const weth = m.get(wethUsdc.address)!;
    expect(weth.prices.get('WETH')).toBeGreaterThan(500);
    expect(weth.prices.get('USDC')).toBeCloseTo(1, 1);
  });
});

describe('deposits on this device', () => {
  it('adds and scales down on withdrawal', () => {
    const store = new Map<string, string>();
    const s = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
    recordDeposit(s, ME, 'p', { add: { a: 1, b: 100 } });
    recordDeposit(s, ME, 'p', { add: { a: 1, b: 100 } });
    expect(loadDeposits(s, ME).p).toEqual({ a: 2, b: 200 });
    recordDeposit(s, ME, 'p', { withdrawFraction: 0.25 });
    expect(loadDeposits(s, ME).p).toEqual({ a: 1.5, b: 150 });
    recordDeposit(s, ME, 'p', { withdrawFraction: 1 });
    expect(loadDeposits(s, ME).p).toBeUndefined();
    expect(loadDeposits(s, ME.toUpperCase().replace('0X', '0x'))).toEqual({});
  });
});
