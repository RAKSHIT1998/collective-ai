import {
  FEE_BPS, GAS_RESERVE, KYBER_ROUTER, NATIVE, TOKENS, allowanceData, approveData, balanceOfData, checkBuilt, checkQuote,
  decodeUint, feeConfig, feeOf, formatUnits, minOut, parseUnits, quoteUrl, spendable, tokenBySymbol, valueLoss, venues,
} from '../src/core/swap';
import type { Built, Quote, RouteSummary } from '../src/core/swap';

const ETH = tokenBySymbol('ETH')!;
const USDC = tokenBySymbol('USDC')!;
const ME = '0x1111111111111111111111111111111111111111';
const FEE = feeConfig('0x000000000000000000000000000000000000dEaD')!;

describe('swap amounts', () => {
  it('parses and formats decimals exactly', () => {
    expect(parseUnits('1.5', 6)).toBe(1_500_000n);
    expect(parseUnits('.25', 18)).toBe(250_000_000_000_000_000n);
    expect(parseUnits('0.0000001', 6)).toBeNull(); // too many decimals
    expect(parseUnits('-1', 6)).toBeNull();
    expect(parseUnits('1e3', 6)).toBeNull();
    expect(parseUnits('', 6)).toBeNull();
    expect(formatUnits(1_489_870n, 6)).toBe('1.48987');
    expect(formatUnits(1_234_567_000_000_000_000_000n, 18, 2)).toBe('1,234.56');
    expect(formatUnits(5n, 18)).toBe('0');
  });
  it('works out the fee, the minimum and what Max may spend', () => {
    expect(FEE_BPS).toBe(10);
    expect(feeOf(1_000_000_000_000_000n, FEE_BPS)).toBe(1_000_000_000_000n); // 0.1% of 0.001 ETH, as seen on Base
    expect(minOut(1_000_000n, 50)).toBe(995_000n);
    expect(spendable(ETH, GAS_RESERVE + 7n)).toBe(7n);
    expect(spendable(ETH, 1n)).toBe(0n);
    expect(spendable(USDC, 5n)).toBe(5n);
  });
  it('only takes a fee with a real address', () => {
    expect(feeConfig(undefined)).toBeNull();
    expect(feeConfig('')).toBeNull();
    expect(feeConfig('0x123')).toBeNull();
    expect(feeConfig('0x' + '0'.repeat(40))).toBeNull();
    expect(FEE).toEqual({ receiver: '0x000000000000000000000000000000000000dEaD', bps: 10 });
  });
  it('lists only tokens with valid addresses and distinct symbols', () => {
    expect(new Set(TOKENS.map((t) => t.symbol)).size).toBe(TOKENS.length);
    for (const t of TOKENS) expect(t.address).toMatch(/^0x[0-9a-fA-F]{40}$/);
  });
});

describe('ERC-20 call data', () => {
  it('encodes balanceOf, allowance and approve', () => {
    expect(balanceOfData(ME)).toBe('0x70a08231' + '0'.repeat(24) + '1'.repeat(40));
    expect(allowanceData(ME, KYBER_ROUTER)).toHaveLength(2 + 8 + 128);
    expect(approveData(KYBER_ROUTER, 255n).endsWith('0'.repeat(62) + 'ff')).toBe(true);
    expect(decodeUint('0x' + '0'.repeat(62) + '0a')).toBe(10n);
    expect(decodeUint('0x')).toBe(0n);
  });
});

describe('quote and build checks', () => {
  const summary: RouteSummary = {
    tokenIn: NATIVE.toLowerCase(), amountIn: '1000000000000000', amountInUsd: '1.50',
    tokenOut: USDC.address.toLowerCase(), amountOut: '1489869', amountOutUsd: '1.49',
    gas: '330498', gasUsd: '0.006',
    extraFee: { feeAmount: '10', chargeFeeBy: 'currency_in', isInBps: true, feeReceiver: FEE.receiver.toLowerCase() },
    route: [[{ exchange: 'aerodrome' }, { exchange: 'uniswap-v3' }], [{ exchange: 'aerodrome' }]],
  };
  const q: Quote = { summary, router: KYBER_ROUTER, at: 0 };
  const built: Built = { amountIn: summary.amountIn, amountOut: '1489870', data: '0xe21fd0e9abcd', routerAddress: KYBER_ROUTER, transactionValue: summary.amountIn };

  it('builds the quote URL with the fee only when there is one', () => {
    expect(quoteUrl(ETH, USDC, 1n, FEE)).toContain('feeAmount=10');
    expect(quoteUrl(ETH, USDC, 1n, FEE)).toContain('chargeFeeBy=currency_in');
    expect(quoteUrl(ETH, USDC, 1n, null)).not.toContain('fee');
  });
  it('accepts a matching quote and refuses a wrong router, swap or fee', () => {
    expect(checkQuote(summary, KYBER_ROUTER, ETH, USDC, 1_000_000_000_000_000n, FEE)).toBeNull();
    expect(checkQuote(summary, ME, ETH, USDC, 1_000_000_000_000_000n, FEE)).toMatch(/router/);
    expect(checkQuote(summary, KYBER_ROUTER, ETH, USDC, 2n, FEE)).toMatch(/not for this swap/);
    expect(checkQuote(summary, KYBER_ROUTER, ETH, USDC, 1_000_000_000_000_000n, { ...FEE, bps: 30 })).toMatch(/expected fee/);
    expect(checkQuote(summary, KYBER_ROUTER, ETH, USDC, 1_000_000_000_000_000n, null)).toMatch(/unexpected fee/);
  });
  it('accepts a matching build and refuses tampered ones', () => {
    const min = minOut(1_489_869n, 50);
    expect(checkBuilt(built, q, ETH, min)).toBeNull();
    expect(checkBuilt({ ...built, routerAddress: ME }, q, ETH, min)).toMatch(/router/);
    expect(checkBuilt({ ...built, amountIn: '1' }, q, ETH, min)).toMatch(/amount changed/);
    expect(checkBuilt({ ...built, transactionValue: '2000000000000000' }, q, ETH, min)).toMatch(/wrong amount of ETH/);
    expect(checkBuilt({ ...built, transactionValue: '0' }, { ...q, summary: { ...summary, tokenIn: USDC.address } }, USDC, min)).toBeNull();
    expect(checkBuilt(built, q, USDC, min)).toMatch(/wrong amount of ETH/);
    expect(checkBuilt({ ...built, amountOut: '1000' }, q, ETH, min)).toMatch(/below your minimum/);
    expect(checkBuilt({ ...built, data: 'nope' }, q, ETH, min)).toMatch(/malformed/);
  });
  it('summarises venues and value lost', () => {
    expect(venues(summary)).toEqual(['aerodrome', 'uniswap-v3']);
    expect(valueLoss(summary)).toBeCloseTo(0.00667, 4);
  });
});
