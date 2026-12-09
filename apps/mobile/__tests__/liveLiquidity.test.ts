// Live check against Base mainnet, run with LIVE_BASE=1 (and NODE_USE_ENV_PROXY=1
// behind a proxy). Nothing is sent: eth_simulateV1 runs the transactions on a
// copy of today's chain, with a made-up test account given 10 ETH and
// 10,000 USDC through state overrides.
import { keccak_256 } from '@noble/hashes/sha3.js';
import {
  AERO_ROUTER, POOLS, SEL, addLiquidityCall, atLeast, balanceOfCall, claimFeesCall, ethCalls, pairAmount, removeLiquidityCall,
  reservesAB, underlying, words,
} from '../src/core/liquidity';
import { BASE_RPC, approveData } from '../src/core/swap';

const live = process.env.LIVE_BASE ? describe : describe.skip;
const ME = '0x00000000000000000000000000000000c011ec71';
const TRADER = '0x00000000000000000000000000000000c011ec72';
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const pad = (s: string) => s.replace(/^0x/, '').toLowerCase().padStart(64, '0');
const usdcSlot = (owner: string) => '0x' + hex(keccak_256(Buffer.from(pad(owner) + pad('9'), 'hex')));

async function simulate(calls: { from: string; to: string; data: string; value?: string }[]) {
  const amount = '0x' + (10_000n * 10n ** 6n).toString(16).padStart(64, '0');
  const body = {
    jsonrpc: '2.0', id: 1, method: 'eth_simulateV1',
    params: [{
      blockStateCalls: [{
        stateOverrides: {
          [USDC]: { stateDiff: { [usdcSlot(ME)]: amount, [usdcSlot(TRADER)]: amount } },
          [ME]: { balance: '0x' + (10n * 10n ** 18n).toString(16) }, [TRADER]: { balance: '0x' + (10n ** 18n).toString(16) },
        },
        calls,
      }],
      traceTransfers: true, validation: false,
    }, 'latest'],
  };
  const r = await fetch(BASE_RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const j = (await r.json()) as { result?: { calls: { status: string; returnData: string; error?: unknown; logs: { address: string; topics: string[]; data: string }[] }[] }[]; error?: unknown };
  if (!j.result) throw new Error(JSON.stringify(j.error));
  return j.result[0].calls;
}

live('Aerodrome liquidity on Base (simulated)', () => {
  it('deposits ETH + USDC, earns fees from a trade, collects them and withdraws', async () => {
    const pool = POOLS.find((p) => p.a === 'WETH' && p.b === 'USDC' && !p.stable)!;
    const [res, sup] = await ethCalls([{ to: pool.address, data: SEL.getReserves }, { to: pool.address, data: SEL.totalSupply }]);
    const [r0, r1] = words(res!);
    const { a: ra, b: rb } = reservesAB(pool, r0, r1);
    const supply = words(sup!)[0];
    const eth = 10n ** 17n; // 0.1 ETH
    const usdc = pairAmount(eth, ra, rb);
    const expectLp = (eth * supply) / ra;
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 1200);
    const add = addLiquidityCall(pool, { a: eth, b: usdc, minA: atLeast(eth, 50), minB: atLeast(usdc, 50) }, ME, deadline);

    // A trader sells 2,000 USDC into the pool directly (transfer, then swap for 99% of the quoted WETH).
    const [quote] = await ethCalls([{ to: pool.address, data: '0xf140a35a' + pad((2_000n * 10n ** 6n).toString(16)) + pad(USDC) }]);
    const wethOut = (words(quote!)[0] * 99n) / 100n;
    const swap = '0x022c0d9f' + pad(wethOut.toString(16)) + pad('0') + pad(TRADER) + pad('80') + pad('0');

    const lpOf = { from: ME, to: pool.address, data: balanceOfCall(ME) };
    const calls = await simulate([
      { from: ME, to: USDC, data: approveData(AERO_ROUTER, usdc) },
      { from: ME, to: add.to, data: add.data, value: add.value },
      lpOf,
      { from: TRADER, to: USDC, data: '0xa9059cbb' + pad(pool.address) + pad((2_000n * 10n ** 6n).toString(16)) },
      { from: TRADER, to: pool.address, data: swap },
      { from: ME, ...claimFeesCall(pool) },
    ]);
    calls.forEach((c, i) => expect([i, c.status]).toEqual([i, '0x1']));
    const lp = words(calls[2].returnData)[0];
    console.log('deposited', eth, 'wei +', usdc, 'USDC units → LP', lp, '(expected about', expectLp, ')');
    expect(lp).toBeGreaterThan((expectLp * 99n) / 100n);
    const [fee0, fee1] = words(calls[5].returnData);
    console.log('fees collected after a 2,000 USDC trade: token0', fee0, 'token1', fee1);
    // USDC is token1 here (0x8335… > 0x4200…): 0.3% of 2,000 USDC × our share of the pool.
    expect(fee1).toBeGreaterThan(0n);

    // Withdraw everything: approve the LP tokens, then removeLiquidityETH.
    const back = underlying(lp, supply + lp, ra + eth, rb + usdc);
    const rm = removeLiquidityCall(pool, lp, atLeast(back.a, 100), atLeast(back.b, 100), ME, deadline);
    const calls2 = await simulate([
      { from: ME, to: USDC, data: approveData(AERO_ROUTER, usdc) },
      { from: ME, to: add.to, data: add.data, value: add.value },
      { from: ME, to: pool.address, data: approveData(AERO_ROUTER, lp) },
      { from: ME, to: rm.to, data: rm.data, value: rm.value },
      lpOf,
    ]);
    calls2.forEach((c, i) => expect([i, c.status]).toEqual([i, '0x1']));
    expect(words(calls2[4].returnData)[0]).toBe(0n);
    const usdcBack = calls2[3].logs.filter((l) => l.address.toLowerCase() === USDC && l.topics[2]?.endsWith(pad(ME)));
    console.log('withdrew: USDC transfers to me', usdcBack.map((l) => BigInt(l.data)), 'expected about', back.b);
    expect(usdcBack.length).toBe(1);
  }, 60_000);
});
