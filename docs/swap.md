# Swap (Base, real money, your own wallet)

The Swap tab lets people swap tokens on Base from their own wallet: MetaMask,
Coinbase Wallet, Rabby or any wallet the browser exposes (EIP-1193).

**Real money, kept apart from Predict.** Predict uses points only, and points
can't be swapped or cashed out.

## How a swap works

1. The page asks KyberSwap's public aggregator for the best route
   (`GET /base/api/v1/routes`). Getting a quote needs no wallet.
2. The person connects their wallet and switches it to Base (the page asks
   the wallet to add Base if it doesn't know it).
3. **Tokens other than ETH:** the wallet first approves KyberSwap's router
   for exactly the amount being swapped, not unlimited. USDT's allowance is
   reset to 0 first, because USDT requires it.
4. The page asks KyberSwap to build the transaction (`POST /route/build`).
   Before the wallet is asked to sign, the page checks (`checkBuilt` in
   `apps/mobile/src/core/swap.ts`):
   - it goes to KyberSwap's known router on Base,
     `0x6131B5fae19EA4f9D964eAc0408E4408b66337b5`;
   - the amount is what was quoted;
   - ETH is sent only when swapping ETH, and only that amount;
   - the expected payout is no lower than the minimum shown.

   Quotes are checked the same way: the right tokens and amount, and
   Collective's fee exactly as configured. Anything else is refused.
5. The wallet signs and sends one transaction. The router swaps across Base's
   exchanges and pays the result straight back to the wallet. If the price
   moves past the chosen limit (0.1%, 0.5% or 1%), the swap reverts and
   nothing is swapped. The network fee is still paid.

Collective never holds funds or keys. No server of ours is involved: the
browser talks to KyberSwap and to the person's wallet.

## Fees, all shown before the wallet asks

- **Collective's fee: 0.1% of the amount paid in.** KyberSwap's router takes
  it in the same transaction and sends it to the address set at build time,
  `NEXT_PUBLIC_SWAP_FEE_RECEIVER`. With no address set, there is no fee and
  the page says "None".
- **Base's network fee.** It's paid to the network and shown as an estimate
  in dollars.
- **The exchanges' own fees** are already in the price.
- **KyberSwap's share of a better price.** If the price comes in better than
  quoted, KyberSwap may keep part of the difference. A simulation on Base
  showed this: about 0.000002 USDC on a 0.001 ETH swap.

## Tokens

ETH, USDC, USDT, DAI, WETH, cbBTC, cbETH and AERO. Each symbol and its
decimals were read from the token's contract on Base.

## Testing

- **Unit tests** (`apps/mobile/__tests__/swap.test.ts`) cover:
  - parsing and formatting amounts, the fee, the minimum and "Max";
  - fee settings (no fee without a valid address);
  - the ERC-20 call encodings;
  - refusing quotes with the wrong router, amount or fee;
  - refusing tampered builds: wrong router, a changed amount, wrong ETH
    value, a payout below the minimum, or malformed data.
- **Browser test** (headless Chromium, local build with the fee receiver set
  to the test address `0x…dEaD`):
  - Quotes and transactions came from the real KyberSwap.
  - The wallet was a test stand-in with made-up balances. It recorded the
    transactions it was asked to sign and sent nothing.
  - The recorded transactions were then simulated on Base mainnet
    (`eth_simulateV1`, with the test account's balance set only inside the
    simulation).
  - **0.01 ETH → USDC:** the simulation succeeded. The fee address got
    exactly 0.00001 ETH (0.1%), and the wallet got 14.88 USDC, above the
    minimum shown.
  - **5 USDC → ETH:** the approval was for exactly 5 USDC to the router. The
    simulation succeeded, the fee address got exactly 0.005 USDC, and the
    wallet got 0.003355 ETH.
  - "Not enough USDC" showed for an amount above the balance.
  - The phone layout (iPhone 14) has no sideways scrolling.
- **Not done:** a real swap with real funds.

## Before charging the fee

- Set `NEXT_PUBLIC_SWAP_FEE_RECEIVER` on the web build to a wallet address
  you control, then rebuild. Fees arrive there directly.
- Earning fees on trades may bring legal and tax obligations where you
  operate. Check them before promoting this widely.
