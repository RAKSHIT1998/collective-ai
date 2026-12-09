# Crypto and Swap (Base, real money, your own wallet)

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

## Crypto tab: tokens like stocks

The Crypto tab (`apps/web/lib/cryptoView.tsx`, logic in
`apps/mobile/src/core/markets.ts`) shows the swap tokens like a stock app.

- **List.** Price, 24-hour change, 24-hour volume and market cap for each
  token. Sort by most traded, biggest gainers or market cap. Star tokens for
  a **Watchlist**; **Your coins** shows the tokens in your wallet.
- **Token page.** A candlestick chart for 1D (15-minute candles), 1W
  (4-hour), 1M and 1Y (daily); hover to see open, high, low and close. Below
  it: 24-hour volume, market cap on Base, pool liquidity and 24-hour change.
  A warning shows when the main pool holds under $100K.
- **Buy / Sell.** This is the Swap, embedded with the token preset: buy with
  USDC, or sell for USDC (USDC itself trades against ETH). Same fees,
  checks and disclosures as the Swap tab.
- **What the crowd thinks.** Open Predict questions that mention the token
  ("Ethereum" for ETH, "Bitcoin" for cbBTC) appear with their chance. Those
  are points only.
- **Portfolio.** Once the wallet is connected, balances are read from Base
  directly and valued at current prices. Profit/loss uses average cost over
  the swaps made through Collective **on this device**, recorded in the
  browser's storage with the dollar values from each quote. Coins obtained
  elsewhere have no cost, so they show no profit/loss.

**Data.** GeckoTerminal's free public API (`api.geckoterminal.com`). Prices
refresh every minute, and the last prices show at once while they load. If
it's busy (it allows about 30 requests a minute), the page retries after
10 seconds. A token's 24-hour change comes from its busiest pool, and only
when the token is that pool's base token; stablecoins with no such pool
show "stable". Market cap is GeckoTerminal's figure for the token on Base:
for ETH (WETH) and cbBTC that's only the part on Base.

**Added tokens.** VIRTUAL, WELL, BRETT, DEGEN and ZORA, each checked
on-chain (symbol and decimals) and on GeckoTerminal.

**Testing** (`apps/mobile/__tests__/markets.test.ts`, plus a browser run):

- Unit tests parse real GeckoTerminal responses saved as fixtures: ETH priced
  as WETH, the 24-hour change only from a pool where the token is base, and
  candles ordered oldest first. They also cover the cost-basis maths:
  average cost, realized and unrealized profit, stablecoins not tracked, and
  sales of coins not bought here ignored.
- Browser (headless Chromium, local build): real prices for all 12 tokens,
  sorting and the watchlist, ETH's chart (96 candles for 1D, 42 for 1W, with
  hover), and the two Predict questions about Ethereum on ETH's page.
- A buy of VIRTUAL with 10 USDC through the test wallet: an exact 10 USDC
  approval, then the swap to KyberSwap's router. The position (36.9 VIRTUAL,
  average cost, profit/loss) and the portfolio total matched the made-up
  balances at real prices.
- The phone layout (iPhone 14) has no sideways scrolling.

## Paying people on Base: listings and tips

People publish a Base address (0x…) in **Wallet → Get paid on Base**. It goes into their signed profile as `wallet_base`, and the relay refuses anything that isn't a 0x address of 40 hex characters (or is the zero address). Solana addresses are refused, with a message saying why.

- **Listings.** When a seller has a Base address, Sell offers "Let buyers pay my Base address". The listing then carries `pay_base`, and the item gets a **Pay with crypto on Base** button. A price in USDC or ETH is paid exactly. A price in USD is paid as the same number of USDC (1 USDC ≈ 1 USD, as the page says). For any other currency, the buyer and seller agree the amount and the buyer types it in. After paying, the buyer's app sends the seller an encrypted message with the Basescan link.
- **Tips.** A profile with a Base address shows **Tip**. The tipper picks USDC or ETH and an amount.
- **Money flow.** Everything goes straight from the payer's wallet to the payee's address. Collective never holds the money.
- **Fee.** With `NEXT_PUBLIC_SWAP_FEE_RECEIVER` set, Collective's 0.1% is a *second* transfer on top, so the payee gets the full amount. Checkout shows what the payee gets, the fee and the total. The payment is sent first, and the payer can decline the fee in their wallet; the payment still stands. With no fee address there is no fee.
- **Finality.** Payments on Base are final. Collective can't reverse them or settle disputes, and the page says so.

Testing: there are unit tests for charges, transfer encoding and fees (`apps/mobile/__tests__/basePay.test.ts`) and Go tests for profile and listing validation. In headless Chromium, with two labelled test accounts and a stand-in wallet that recorded transactions instead of sending them, I tested:
- a seller publishing an address, with a Solana address refused;
- listing a 12.5 USD item;
- the buyer's two transfers: 12.5 USDC to the seller and 0.0125 USDC to the fee address;
- the receipt message arriving;
- a 0.005 ETH tip, plus 0.000005 ETH to the fee address;
- the phone layout.

Both USDC transfers were also simulated on Base mainnet (`eth_simulateV1`) against the live fee address, and both succeeded with the expected amounts. No payment with real funds has been made.

## Earn: providing liquidity (Aerodrome classic pools)

**Earn** (under Crypto, next to Markets and Swap) lets people put two tokens into an Aerodrome classic pool on Base and earn a share of its trading fees. Each pool's fee is 0.05%–1% of every trade.

- **Pools.** There are 11 pools, and both tokens in each are on the verified token list. I chose them by asking Aerodrome's router for every pair (`poolFor`), keeping pools with tokens minted, and checking liquidity on GeckoTerminal. Their addresses are in `apps/mobile/src/core/liquidity.ts`. Live numbers are read when the page loads: reserves, supply and fee from Base, and liquidity, 24h volume and prices from GeckoTerminal. The yearly estimate is the last 24 hours of fees × 365 ÷ liquidity, labelled as such. Rates above 100% are flagged as unusual.
- **Deposit.** The person types one amount and the other fills in at the pool's ratio. Each token gets an exact-amount approval, then the router's `addLiquidity`, or `addLiquidityETH` for the ETH side. Each amount may come in up to 0.5% lower before the deposit is refused. LP tokens go to the person's wallet.
- **Position.** This shows the LP balance, the tokens behind it and its value. "Fees ready to collect" reads `claimFees()` as a call from the holder. "Compared with holding" (impermanent loss before fees) uses the deposits made on this device, stored under `collective.lp.v1.<account>`.
- **Withdraw.** The person picks 25%, 50%, 75% or 100%. There is an exact approval of those LP tokens, then `removeLiquidity`, or `removeLiquidityETH` to receive ETH. **Collect fees** calls `claimFees()` on the pool.
- **No staking.** Every classic-pool gauge is marked not alive in Aerodrome's Voter, and the reward periods ended on 22 Oct 2026, so there are no AERO rewards and no staking. The page says so.
- **Disclosures.** The page states the risks: impermanent loss, estimates that change daily, and third-party contract risk. Collective takes **no fee** on liquidity. Taking one would mean extra transfers on every deposit.

Testing:
- **Unit tests:** call encoding, token order, maths, a real GeckoTerminal response and the deposit record (`apps/mobile/__tests__/liquidity.test.ts`).
- **Live simulation:** `LIVE_BASE=1 NODE_USE_ENV_PROXY=1 npx jest liveLiquidity` simulates a full cycle on Base mainnet with `eth_simulateV1`:
  - deposit 0.1 ETH + 151.4 USDC → the expected LP tokens;
  - another account trades 2,000 USDC through the pool → this position can collect 0.003886 USDC, its exact share of the 0.3% fee;
  - withdraw all → 151.4 USDC back and 0 LP left.
- **Browser test:** headless Chromium with a stand-in wallet, real pool data and made-up balances. The page built two deposit transactions (approve USDC, `addLiquidityETH` with 0.05 ETH), a 50% withdrawal (approve LP, `removeLiquidityETH`) and `claimFees`. Those exact transactions were replayed in `eth_simulateV1` on Base mainnet and all succeeded; the withdrawal left half the LP tokens. The phone layout was also checked.
- **Not done:** a deposit with real funds.
