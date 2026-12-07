# Predict (points only) and Spaces

## Predict

People ask yes/no questions and others trade **YES** and **NO** shares in
them with **points**. The price of a share is the chance the crowd gives that
answer; each share on the right side pays 1 point when the question is
answered, and shares can be sold back at any time before trading closes.

Points are a game score:

- They can't be bought, sold, cashed out or sent to anyone.
- No money is involved anywhere, and nothing here takes payment.

Real-money betting is deliberately **not** built: it is gambling, which needs
a licence in most countries, and it would expose people to losses.

### Two kinds of question

- **Market-maker questions** (`market: "lmsr"`, the default for new
  questions and for the bot's). People buy and sell shares against an
  automated market maker, so there is always a price and someone to trade
  with. The design idea comes from prediction markets such as Polymarket;
  no code from any of them is used.
- **Pool questions** (no `market` field: questions asked before market makers
  were added). People stake points on a side and the winners share the pool.
  These still work and score as before.

### Events

Four event kinds are added to the community protocol
(`network/community/community.go`), signed like every other event:

| Kind | Fields | Meaning |
|---|---|---|
| `predict` | `channel`: crypto, sports, world, tech, culture or fun; `content`: JSON `{q, closes, resolves, rule, oracle?, market?, b?}` | A question. Trading closes at `closes` (at least 1 minute and at most 90 days after it is asked). The author answers it at or after `closes`, by `resolves` at the latest (within 30 days). `market: "lmsr"` makes it a market-maker question with liquidity `b` (50–10000). |
| `trade` | `reply_to`: a market-maker question; `channel`: `yes` or `no`; `content`: JSON `{buy: points}` (1–10000) or `{sell: "shares"}` (up to 6 decimals), plus an optional `min` | A buy or a sale. `min` is the fewest shares (buy) or points (sale) the trader accepts. |
| `bet` | `reply_to`: a pool question; `channel`: `yes` or `no`; `content`: points, 1–10000 | A call on a pool question. |
| `resolve` | `reply_to`: the question; `channel`: `yes`, `no` or `void`; `content`: evidence (up to 500 characters) | The answer. |

### What relays enforce

Every relay checks these rules for events however they arrive: published,
submitted by an account, or gossiped from another relay
(`backend/internal/community/predictions.go`):

- **Trades.** A trade must name a market-maker question, be dated within
  2 minutes of the relay's clock, and arrive before the close. Trades on pool
  questions and bets on market-maker questions are refused.
- **Bets.** A bet must name a question the relay has. It must be dated
  between the question's creation and its close. It must also *arrive*
  before the close, with the 10-minute clock-skew margin. So nobody can
  backdate a bet once the answer is known.
- **Answers.** Only the question's author can answer it, once, after it
  closes.
- **Deletions.** Questions, trades, bets and answers can't be deleted, so a
  losing position can't be withdrawn.

### What clients compute

There is no score server. Each browser fetches the signed events
(`GET /v1/relay/predictions?since=` from every relay, merged and
signature-checked). It then replays them in time order with the same rules
(`apps/mobile/src/core/predict.ts`), so every browser gets the same table:

- **Seasons.** A season is a calendar month (UTC). Everyone starts it with
  1000 points.
- **Daily bonus.** The first call of each UTC day adds 100 points.
- **Which trades and bets count.** A buy or bet counts only if the person
  had the points at that moment, and a sale only if they had the shares.
- **The market maker.** It uses the logarithmic market scoring rule (LMSR):
  cost `C = b·ln(e^(yes/b) + e^(no/b))`, and the YES price is
  `1 / (1 + e^((no − yes)/b))`. A buy of `x` points gets the shares that
  raise `C` by `x`; a sale pays the fall in `C`. Amounts are kept in
  millionths of a point and rounded in the market maker's favour, so every
  browser gets exactly the same digits. A trade whose result is worse than
  its `min` (the price moved before it landed) is skipped. The app sets
  `min` at 98% of the preview it showed, and waits for fresh prices before
  it lets you confirm.
- **Market-maker payouts.** Each share on the right side pays 1 point. A
  `void` answer gives back what each person put in, less what they already
  took out by selling. The market maker is not a person: it can lose at most
  `b·ln 2` points per question, which simply adds points to the game.
- **Your total.** Points to spend, plus points staked in open pool questions,
  plus your shares at the current price. The leaderboard ranks by it.
- **Pool payouts.** When the author answers, the winning side gets its stakes back
  and shares the losing side's points in proportion to its stakes. Fractions
  of a point are dropped.
- **Refunds.** A `void` answer refunds every stake, and so does a question
  that nobody took the other side of. An unanswered question keeps its
  stakes locked.
- **Displayed chance.** On a market-maker question it is the price. On a
  pool question the "% yes" shown is `(yes + 50) / (yes + no + 100)`,
  so one bet can't swing it to 0 or 100.
- **Extras.** Streaks are consecutive days with a call. The badges are 3- or
  7-day streak, Sharp (5+ wins at 60%+), High roller (a 1000+ point call) and
  Against the crowd (won a call made when the pool said 30% or less). The
  top 10 get a title: Oracle, Seer or Sharp caller.

### In the app

- Each market-maker question shows a price chart (every trade is a step),
  the points traded and the number of traders.
- **Buy YES / Buy NO** opens a preview: shares you get, average price, what
  you'd get if right, and the chance after your trade. If you hold shares,
  the card shows what they're worth now and a **Sell** button.
- **Portfolio** lists your positions: shares, what you put in and took out,
  what they're worth now, and your profit or loss, open questions first.
- People asking a question choose how much one trade moves the price
  (liquidity 100, 200 or 500).

### Trust: what this does and doesn't guarantee

- An author can answer their own question dishonestly. Their answer is
  signed and public, so everyone can see who answered what. The page tells
  people to judge askers by their answers.
- Someone can make many keys to collect starting points. Each key needs
  proof of work per event, but nothing stops this outright. Points are worth
  nothing, so the only prize is the leaderboard.
- A relay that is down while a question closes can't take late bets.
  Different relays can hold different subsets of events until they sync, so
  two browsers on different relays can briefly see different tables.

## Daily Calls bot

`@dailycalls` is an automated account, labelled as a bot on its profile and
on every question. It runs inside `cmd/newsbot` (turn it off with
`NEWSBOT_PREDICTIONS=off`).

- **Asking.** Each UTC day before 16:00 it asks three crypto questions:
  - Bitcoin above a line;
  - Ethereum above a line;
  - "Will Solana beat Ethereum today?".

  Each line is the current price, rounded. They are market-maker questions
  (liquidity 300), and trading closes at 18:00 UTC.
- **Answering.** After 00:00 UTC it answers from CoinGecko's public price
  history: the price nearest midnight, within 15 minutes. The evidence quotes
  the prices.
- **No price.** If no price is published within a day, it answers `void` and
  every stake is refunded.

Limits:

- Only crypto prices: there is no free, reliable public source wired in for
  sports results. Cricket and other questions are asked by people.
- On Render's free plan the relay and the bot sleep after 15 idle minutes, so
  a round is only asked once someone has woken the relay that day. An answer
  can come late; it still uses the price at midnight.
- This sandbox can't reach CoinGecko or Coinbase. The bot was tested against
  local stand-ins serving made-up prices, including one where CoinGecko
  always refuses.

## Spaces

Spaces are open topic rooms (`/cricket`, `/ai`, …) built on channel posts,
which the protocol already had:

- A space is just a name. Anyone starts one by posting in it, every relay
  carries it, and nobody owns it or can close it.
- The Spaces tab lists the spaces active on your relays in the last 30 days,
  merged, plus the default ones.
- Moderation works as for any post: authors can delete their own posts, and
  relays that follow network moderation drop removed ones.

Fixed along the way: the relay's channel list failed with an internal error
as soon as anyone had a timeline post (posts with no channel). It now leaves
those out. A regression test is in `backend/tests/predict_test.go`.
