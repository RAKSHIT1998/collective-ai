import { baseAddress, listingCharge, paymentCalls, transferData } from '../src/core/basePay';
import { listingProblem } from '../src/core/market';

const SELLER = '0x2e39d5a07b96412649b75b5af10a0abe884a5131';
const FEE = '0x000000000000000000000000000000000000dEaD';
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';

describe('Base payments', () => {
  it('accepts only real Base addresses', () => {
    expect(baseAddress(SELLER)).toBe(SELLER);
    expect(baseAddress('0x' + '0'.repeat(40))).toBeNull();
    expect(baseAddress('4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T')).toBeNull();
    expect(baseAddress(undefined)).toBeNull();
    expect(listingProblem('books', { title: 'x', price: '1', currency: 'USDC', pay_base: SELLER })).toBeNull();
    expect(listingProblem('books', { title: 'x', price: '1', currency: 'USDC', pay_base: '0x12' })).toMatch(/Base address/);
  });
  it('turns listing prices into an amount on Base', () => {
    expect(listingCharge({ price: '25', currency: 'USDC' })).toBeNull(); // no Base address
    expect(listingCharge({ price: '25.5', currency: 'USDC', pay_base: SELLER })).toMatchObject({ asset: 'USDC', amount: 25_500_000n });
    expect(listingCharge({ price: '0.01', currency: 'ETH', pay_base: SELLER })).toMatchObject({ asset: 'ETH', amount: 10_000_000_000_000_000n });
    expect(listingCharge({ price: '40', currency: 'USD', pay_base: SELLER })).toMatchObject({ asset: 'USDC', amount: 40_000_000n });
    expect(listingCharge({ price: '999', currency: 'INR', pay_base: SELLER })).toMatchObject({ asset: 'USDC', amount: null });
  });
  it('encodes an ERC-20 transfer', () => {
    const d = transferData(SELLER, 1_000_000n);
    expect(d.slice(0, 10)).toBe('0xa9059cbb');
    expect(d).toHaveLength(2 + 8 + 128);
    expect(d.slice(34, 74)).toBe(SELLER.slice(2));
    expect(BigInt('0x' + d.slice(74))).toBe(1_000_000n);
  });
  it('pays the full amount, then the 0.1% fee as its own transfer', () => {
    const { calls, fee } = paymentCalls('USDC', SELLER, 25_000_000n, FEE);
    expect(fee).toBe(25_000n);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual({ to: USDC, data: transferData(SELLER, 25_000_000n), value: '0x0' });
    expect(calls[1]).toEqual({ to: USDC, data: transferData(FEE, 25_000n), value: '0x0' });
    const eth = paymentCalls('ETH', SELLER, 10n ** 16n, FEE);
    expect(eth.calls[0]).toEqual({ to: SELLER, data: '0x', value: '0x' + (10n ** 16n).toString(16) });
    expect(eth.calls[1].value).toBe('0x' + (10n ** 13n).toString(16));
  });
  it('has no fee transfer without a fee address, and refuses bad input', () => {
    expect(paymentCalls('USDC', SELLER, 5n, undefined)).toEqual({ calls: [{ to: USDC, data: transferData(SELLER, 5n), value: '0x0' }], fee: 0n });
    expect(paymentCalls('USDC', SELLER, 5n, FEE).calls).toHaveLength(1); // 0.1% of 5 base units rounds to 0
    expect(() => paymentCalls('USDC', '0x12', 5n, FEE)).toThrow(/Base address/);
    expect(() => paymentCalls('USDC', SELLER, 0n, FEE)).toThrow(/amount/);
  });
});
