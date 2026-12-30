# The indexer API, for a front end

```
https://telos.alcor.exchange/api/bridge
```

No authentication, `access-control-allow-origin: *`, JSON throughout. The
indexer only reads (`GET`); beside it under the same base, the courier serves
deposit addresses, their estimates and fees (`/v1/deposit-addresses`, `/v1/fees`). Every response is `cache-control: no-store` but
the public aggregates, shared for a few seconds (see *Polling*).

This document is served by the API it describes, at
`https://telos.alcor.exchange/api/bridge/docs` — so it cannot describe a version
other than the one answering you.

**Writing a bot rather than a front end?** The same bridge from the signing
side — every action to push on WAX, Telos, Ethereum and BSC, memo formats,
units, releases and failure modes, in one file meant to be handed to a
developer or an AI assistant:
[`/docs/bot`](https://telos.alcor.exchange/api/bridge/docs/bot).

**Taking deposits from other chains into your project?** Deposit addresses —
one per user, paid out to your account with your memo — in
[Deposit addresses](#deposit-addresses-deposits-from-other-chains-no-wallet).
Addresses that swap on the way (POL in, BNB out) are in
[An address that swaps](#an-address-that-swaps-beta).

**The contract** is [`/openapi.yaml`](https://telos.alcor.exchange/api/bridge/openapi.yaml)
(OpenAPI 3.1): every public path, parameter and field there keeps its name and
meaning; new fields and new values of an open list may appear, so read what you
know and pass over the rest. `/v1/stats`, `/v1/volume`, `/v1/upkeep`,
`/v1/finalizer-keys`, `/v1/savanna/branch` and the keepers' `/v1/<chain>` are
for whoever runs the bridge and may change.

**Two words for where a transfer stands.** `state` — `in_progress`,
`action_needed`, `delivered`, `returned` — is the stable one, for a program to
branch on; it is on `/v1/activity` and on every transfer row. `status` is the
detailed lifecycle below, for people and support, and may gain values.

**To follow transfers**, open [`/v1/stream`](#get-v1stream): a snapshot, then each
change as an event, and after a drop exactly what was missed.

The rule this is built to: **a front end never constructs a proof and never
decides which one is cheaper.** It asks what is outstanding, asks for the proof,
and sends the transaction. Everything about retention windows, merkle branches
and settlement tracks stays on the server.

---

## The model

A **crossing** is one transfer in one direction. Its `key` names what is being
proved, not just the transfer:

| key | what it is | where its transaction goes |
|---|---|---|
| `d:<chainId>:<nonce>` | a deposit, a source chain → Telos | Telos: `proveroot` + `credit` |
| `w:<id>` | a withdrawal, Telos → a source chain | the source chain: `release`, or `expire` past the deadline |
| `v:<id>` | the rollback of a withdrawal | Telos: `proveroot` + `voided`, which refunds |

A withdrawal that is rolled back has both `w:` and `v:` — at different times, on
different chains. That is why they are separate keys.

**A deposit key carries its chain, a withdrawal key does not**, and the asymmetry
is in where the number comes from. A deposit is numbered by the vault's own
counter, one counter per chain, so `d:1` named a deposit on every route at once. A
withdrawal is numbered by the bridge, which is shared, so its id is already unique
everywhere. Changed on 2026-09-21 when the second route went live; a database
written before that has its deposit keys rewritten on startup.

The chain a crossing belongs to is also a field — `domain` — on every transfer,
so nothing has to parse a key to find out. It is a **string**: an EVM chain id
(`"1"`, `"56"`), or for an Antelope chain the first eight bytes of its chain id
(WAX is `"1181148696416462999"`, past what a JSON number carries exactly).
On a WAX crossing `evm_address` holds the WAX account name, and `token` the
`(contract, symbol)` pair packed as the ledger's route has it.

### `status`

```
deposit      seen ──▶ provable ──▶ credited
                               └─▶ parked ──▶ forwarded
                                          └─▶ bounced
withdrawal   burned ──▶ provable ──▶ released
                                └─▶ expired ──▶ refunded
```

`provable` is the indexer's own word: a complete proof is stored and the
crossing can be finished by anyone, at any time. It is the state that makes the
deadline stop mattering.

A deposit with a `memo`, or to an account that does not exist yet, is `parked`
instead of `credited`: booked on Telos, not handed on. The operator's relayer
pushes `forward`, which transfers it to the beneficiary with that memo —
`forwarded`. If the beneficiary refuses it for an hour, anyone may `bounce` it:
it becomes a withdrawal `w:<id>` owned by the bridge, back to the sending
address with no fee, and the deposit reads `bounced`. That withdrawal is
settled like any other; the depositor has gas on that chain, since they
deposited from it.

### `flags`

Computed per request, because they are functions of the clock. Render these:

| flag | means |
|---|---|
| `unfrozen` | burned, no proof stored. The one with a real clock on it |
| `past-deadline` | `release` is refused from here on; `expire` is what unlocks the refund |
| `stuck` | proved for over half an hour and still waiting on the bridge's own pusher: a deposit uncredited, or a withdrawal with a delivery `fee` the courier has not released. Offer the push to anyone from here |
| `rolled-back` | voided on the far side; the refund is what is outstanding |
| `held` | a parked deposit still not handed on after ten minutes. The funds are on Telos and someone has to look |
| `over-limit` | a deposit larger than its route's cap leaves room for. Telos will not credit it as things stand |
| `daily-limit` | a withdrawal larger than what the vault still lets out today. It waits for the limit to refill |

A held, over-limit or daily-limit crossing also has its `progress` say so:
`stage` is the reason in words, `waitingOn` is `bridge`, and `etaSeconds` is
when the daily limit fits it, or null when nothing can tell. Show the stage
as written. The words are deliberately the same whatever the cause.

### `track`

Which proof a request will come back with, without having to ask for it. It
means different things in the two directions.

**A withdrawal**, on the EVM side:

| | gas | when |
|---|---|---|
| `light` | measured 144k-176k | a root covering this burn is already trusted; one call |
| `hard` | measured 2,395,047 + 176,202 | no such root, or the leaf window no longer reaches. Two calls. The first figure scales with the quorum and is mostly storage, not cryptography |

**A deposit**, on the Antelope side:

| | ready after | when |
|---|---|---|
| `fast` | the route's `min_confirmations` — about 2.4 minutes at twelve on Ethereum; the whole wait is `/v1/chains` → `timing.depositFast` | the route accepts unfinalized proofs and the depth is there |
| `finalized` | the source chain's own figure, from `/v1/chains` → `timing.deposit` | always, once the block finalizes |

`null` when neither is available yet. The finalized wait is **per chain** and the
spread is more than an order of magnitude — about 32 seconds on BSC, about 17
minutes on Ethereum — so it is served rather than written down here.

---

## For a front end: a withdrawal to Ethereum, start to finish

Every call below is permissionless and the contracts check what they are
given. The user can do it all from their wallet, or put a delivery fee in the
burn's memo and let our courier send step 3 for them.

1. **Burn on Telos.** A transfer of the canonical token to the bridge with memo
   `<chainId>:<address>[:<fee>]`, or the token's `withdraw` when the far side
   needs a memo — see [Starting a withdrawal](#starting-a-withdrawal-on-telos).
   The response carries the withdrawal id; the key is `w:<id>`.
2. **Wait for the proof.** Poll `GET /v1/transfers/w:<id>` until `hasProof` is
   true, or `GET /v1/pending` for everything ready at once. The finality
   certificate takes Telos about a minute and a half after the burn.
3. **Fetch and send** — with a `<fee>` in the memo the courier does this within
   a minute or two (the fee to ask is `GET /v1/fees` → `withdrawal`), and the
   row reads "Being delivered on …"; without one, the user does.
   `GET /v1/proofs/w:<id>` — one object, Solidity struct
   order, with both contract addresses inside. On `track: "hard"` send one
   transaction, `submitAndRelease`, to `hard.releaseTo` from the user's
   wallet (~1.05M gas); on `track: "light"` the root is already trusted and it is
   `release` alone (~0.4M). Code in [A withdrawal, on Ethereum](#a-withdrawal-on-ethereum).
   Past `deadline` the same body goes to `expire` instead, and the tokens come
   back on Telos.

That is the whole path. It does **not** depend on the light client holding
Telos's current finalizer generation: the proof carries the certificate's own
signers, and the contract only counts how many of the seats it holds are among
them. Two generations of lag leave at least 17 of 21; the threshold is 15.

**Upkeep, optional.** `GET /v1/upkeep` lists what would keep the light client
current, ready to send, and a UI may offer it to whoever is connected — as a
"maintain the bridge" button, never as a gate in front of a withdrawal:

- `advancePolicy` moves the held generation forward, one step at a time
  (`submitRoot` then `installPolicy`, ~2.2M + 0.4M gas per step). Listed only
  once finalizers have really left — out of Telos's policy a whole day, not
  rotated out for twelve hours — so that two or fewer seats of spare weight are
  left (`policy.quorum.spare`); `urgent` at none.
- `registerKey` teaches the light client the key of a finalizer that signs for
  Telos now and that it has never seen. Listed only then, and always `urgent`:
  a certificate that key signed cannot be verified until it is registered.
  Registered producers not finalizing are in `GET /v1/finalizer-keys`, not here.

### WAX, both ways

WAX is on the same ledger as an Antelope chain, and the same endpoints carry it.
`GET /v1/chains` has a source with `"id": "wax"` and `"kind": "antelope"`; what
differs from an EVM source is what a form needs to know:

- **Addresses are account names**: 1–12 characters of `a-z`, `1-5` and `.`
  (`accountFormat` on the source). Validate against that, not as hex.
- **Routes carry `antelopeToken`** — `{ contract, symbol, precision }` — instead
  of an ERC-20 address. That is the token to read a balance of on WAX and to
  send to the vault: `eosio.token WAX` on the backing route, `wrap.alcor USDC`,
  `USDT`, `ETH`, `BNB`, `POL` on the spokes (the mirrors, issued by the vault).
- **Telos → WAX** is a transfer to the bridge with `withdrawMemo`,
  `<domain>:<wax account>[:<fee>[:<memo>]]` — the memo, after a fee of `0`, is
  what the payout on WAX carries (an exchange's deposit memo). No transaction
  on WAX: the relayer proves it and the vault pays (a mirror is minted). About
  two minutes (`timing.withdrawal`).
- **WAX → Telos** is a transfer to `contracts.vault` (`bridge.alcor` on WAX) of
  the route's token with `depositMemo`, `<telos account>[:<note>]`, signed on
  WAX. About fifty seconds later it is on the account's balance on Telos
  (`timing.deposit`), or delivered with the note.
- **How soon it shows.** A WAX deposit is a `seen` row in `/v1/transfers`
  within a few seconds of its block, with `src_tx`, `account`, `amount` and
  `memo`; `credited` follows when the proof lands on Telos. A Telos burn is a
  `burned` row within a second or two, `released` a few seconds after the
  relayer pays it on WAX. Nothing on this route waits for the slow pass.
- **Bounds.** `available` is what may still go: the vault's holding for the
  backing route, the room under the cap for a spoke; `withdrawableNow` is that
  or `maxWithdrawal`, whichever is less. There is no daily meter on the WAX
  vault, so `outflowLeft` is null.
- **`active`** folds in the vault's pause flag on WAX, both light clients being
  bootstrapped, and the blockroot keeper following; `upkeep` shows each light
  client's schedule generation against the chain's — the relayers keep those,
  nothing here is for a user to send.

In `/v1/transfers` a WAX crossing has `domain` `"1181148696416462999"`,
`evm_address` the WAX account name, `token` the packed `(contract, symbol)`
that `symbol`/`precision` are resolved from, `src_tx`/`dst_tx` the WAX and
Telos transactions.

### XPR Network, both ways

XPR Network is the same kind of chain as WAX and every point above holds for it
under its own source, `"id": "xpr"`, domain `"4057084141687023600"`:

- **Tokens**: `eosio.token XPR` and `mon3y EASY` on the backing routes,
  `wrap.alcor USDC`, `USDT`, `ETH`, `BNB` on XPR for the spokes. The vault is
  `bridge.alcor` on XPR too.
- **Timing** is slower than WAX on the way in: 21 producers sign in turn, and
  two rounds of 15 take about three minutes (`timing.deposit`). The way out is
  the same two minutes.
- **`upkeep`** carries `xprOnTelos` and `telosOnXpr` where WAX has `waxOnTelos`
  and `telosOnWax`; the keeper is at `/v1/xpr`.

### Vaulta, both ways

Vaulta (formerly EOS) runs Savanna, as Telos does, and the same contracts and
endpoints carry it under `"id": "vaulta"`, domain `"12439917377594391589"` —
twenty digits, past int64 as well as what a JSON number carries; keep it a
string end to end. Every point under WAX holds, with these differences:

- **Tokens**: `core.vaulta A` on the backing route, `wrap.alcor USDC`, `USDT`,
  `ETH` on Vaulta for the spokes. The vault is `bridge.alcor` on Vaulta too.
- **`strategy`** is `savanna`: blocks are proved by finality certificates
  (`savannalc` both ways, `vlt.lc.alcor` on Telos and `tls.lc.alcor` on
  Vaulta), not producer rounds.
- **Timing** is seconds both ways, with no producer rounds to wait for. The
  figures are an estimate until production is measured, and say so:
  `timing.*.measured` is `false`.
- **`upkeep`** has `kind: "finalizer policies"`, with `vaultaOnTelos` and
  `telosOnVaulta` as `{ held, active, lag }` in finalizer-policy generations
  (`active` is the newest the chain has published, pending or in force).
  `keeper` is always `null`: there is no blockroot keeper and no `/v1/vaulta`;
  the relayers prove everything, and a lag means one of them is behind.
- **`active`** folds in the vault's pause flag and both light clients holding a
  policy; there is no keeper to wait for.

### Sui, both ways

Sui is its own kind of chain, `"kind": "sui"`, `"id": "sui"`, domain
`"3856007665771390095"` (the first eight bytes of its chain identifier). On only
where the instance has `SUI_GRAPHQL`. Hops and swap plans go through Sui like
any chain: a deposit to `hop.alcor` (or `route.alcor`) with the memo in the
deposit, a way back of `<sui domain>:0x<64 hex digits>`.

- **Objects**, in `contracts`: the `vault` (shared), the `package` that defines
  it and the `telosClient` (shared). Read them from here, never from your own
  source: they are what the ledger's route names.
- **Routes** carry `coinType` (what to deposit, as a wallet takes it) instead
  of `token`, and the vault's own numbers: `vaultCap`, `vaultHeld`,
  `depositableNow`, `outflowPerDay`, `outflowLeft`, `withdrawableNow`, all in
  canonical units. `vaultEnabled` false: the vault refuses deposits of it.
- **A deposit** is one Move call from the user's Sui wallet, in a programmable
  transaction: split the amount off a coin, then
  `<package>::vault::deposit<coinType>(vault, coin, telos_to, refund_to, 0, 0, memo)`
  and transfer the coin it returns (the dust below one canonical unit) back to
  the sender. `telos_to` is the Telos account as its 64-bit name, `refund_to`
  the sender's Sui address, `memo` empty. The relayer proves it on Telos in
  seconds; it is a row in `/v1/transfers` like any other.
- **A withdrawal** starts on Telos as on every route: the bridge token to
  `bridge.alcor` with the memo `3856007665771390095:0x<64 hex>[:<fee>]`. With a
  fee (`GET /v1/fees` → `sui`) the courier releases it on Sui; without one the
  recipient's wallet does, with `/v1/proofs/w:<id>` (below): the root, then
  `release_entry` — one programmable transaction. Past the deadline,
  `expire_entry` instead; the relayer then reissues it on Telos.
- **`strategy`** is `committee`: a checkpoint is final once the epoch's
  committee certified it. `committee` says which epoch `lightClient.account`
  holds.

### NEAR, both ways

NEAR is its own kind of chain, `"kind": "near"`: `"id": "near"`, domain
`"14338890689662875897"` on mainnet, and `"id": "near-testnet"`, domain
`"15529777497819211366"` on testnet (the first eight bytes of each genesis
hash). On only where the instance has `NEAR_RPC` / `NEAR_TESTNET_RPC`, and only
once the ledger has a route to it. Hops and swap plans go through NEAR like any
chain; in a hop memo a NEAR account is written as on Telos,
`<near domain>:0x<sha256 of the account id>`, with the account id itself as the
memo the far side pays out with — `…|<way back>|<account id>` (`/v1/routes` →
`how`), or `…:<fee>:<account id>|<way back>` — so that anyone may release it for
the owner. `/v1/swap/plan` takes the account id and writes both itself.

- **Addresses.** On Telos every NEAR account is the sha256 of its account id:
  the vault, each token (the NEP-141 contract's id; native NEAR is `NEAR`), each
  recipient. `contracts.vault` is the vault's account id (the route's gateway
  names it, checked against the route), `contracts.vaultAddress` its sha256.
  The vault holds the Telos light client too, so `contracts.telosClient` is the
  same account; `telosClient.generation` is the finalizer generation it seats.
- **Routes** carry `nearToken` (the NEP-141 contract, or `NEAR`) instead of
  `token`, and the vault's own numbers: `vaultCap`, `vaultHeld`,
  `depositableNow`, `outflowPerDay`, `outflowLeft`, `withdrawableNow`, all in
  canonical units. `vaultEnabled` false: the vault refuses deposits of it.
- **A deposit** is one call from the user's NEAR wallet. A token:
  `ft_transfer_call` on the token contract with `receiver_id` = the vault,
  `amount` (raw units), and `msg` = `{"telos_to":"<telos account>"}` (optional
  `refund_to`, `memo`); what does not divide into whole canonical units is
  returned by the token. Native NEAR: `deposit_near({"args":{"telos_to":…}})`
  on the vault with the amount attached — a whole number of canonical units,
  nothing is returned. The relayer proves it on Telos in seconds.
- **A withdrawal** starts on Telos as on every route: the bridge token to
  `bridge.alcor` with the memo `<domain>:0x<sha256 of the NEAR account id>:<fee>:<account id>`
  (the vault's view `address_of({"id": "alice.near"})` returns that hash;
  `GET /v1/chains` → `withdrawMemo`). With a fee (`GET /v1/fees` → `near`) the
  courier releases it on NEAR; with `0` the recipient's wallet does, with
  `/v1/proofs/w:<id>` (below).
  Past the deadline, `expire` instead; the relayer then reissues it on Telos.
- **`strategy`** is `approvals`: a head is final once more than two thirds of
  its epoch's block-producer stake approved it. `provedTop` is the newest head
  `lightClient.account` accepted.

### TON, both ways

TON is its own kind of chain, `"kind": "ton"`: `"id": "ton"`, domain
`"1703391080095596199"` on mainnet, and `"id": "ton-testnet"`, domain
`"9385363029257814633"` on testnet (the first eight bytes of each zero state's
root hash). On only where the instance has `TON_TONCENTER` /
`TON_TESTNET_TONCENTER`, and only once the ledger has a route to it. In a hop
memo a TON account is written as on Telos, `<ton domain>:0x<64 hex digits>`.
The native coin is `GRAM` on every route, reserve and plan (9 decimals); the
other route is `USDT`. **`strategy`** is `simplex`: a block is final once the
validator set's certificate signs it.

- **Addresses.** On Telos every TON account is its workchain-0 address itself,
  `0x` and 64 hex digits: the vault, each jetton master (native TON is 64
  zeros), each recipient. The front end converts `EQ…` / `UQ…` and refuses any
  other workchain; the vault pays the hash on workchain 0. `contracts.vault` is
  the vault (`0:<hex>`); it holds the Telos light client too, so
  `contracts.telosClient` is the same contract.
- **Deposits.** TON with a text comment (`<telos account>` or `<telos account>
  <memo>`), or the vault's `Deposit` message from a dApp. Jettons only from a
  dApp, as a transfer whose forward payload is the same, with a
  `forward_ton_amount` of at least 0.01 TON (0.05 for a reference-style jetton):
  a wallet app's one-nanoton transfer leaves the jettons on the vault's wallet
  unlogged. Each route lists `tonJetton` (the master, null for TON) and
  `vaultWallet`. The TON relayer proves the log on Telos.
- **Withdrawals.** On Telos the memo is
  `1703391080095596199:0x<64 hex>[:<fee>[:<comment>]]`. With a fee
  (`GET /v1/fees` → `ton`) the courier settles it on TON in about two minutes;
  the fourth field is sent with the payout as a TON text comment (an exchange's
  memo; fee `0` when there is none). Without a fee the recipient's wallet does:
  `/v1/proofs/w:<id>` answers with `ton.messages`: TON
  Connect's `{ address, amount, payload }` — `SubmitRoot` unless the root is
  trusted, carrying the keys of signers the vault's client does not hold (up to
  six, one on a policy transition), then
  `Release` (or `Expire` past the deadline): two messages at most, one TON
  Connect request. A vault behind Telos still takes them as long as the
  signers carry its seats; only when it does not is `catchUp` set (see below).

### Ethereum ↔ WAX, through Telos

Two source chains never meet directly: Ethereum to WAX is a deposit to Telos
and a withdrawal from it. The hop contract, `hop.alcor` on Telos, makes that one
transfer for the user — nothing is signed on Telos and nothing is claimed there.

- **Which pairs exist** is `GET /v1/routes`: every asset, every pair of chains,
  with `via: "telos"` on a hop, whether it is `open` (and a `reason`
  when not), its `min`/`max` in canonical units, and `how` to start it.
- **Ethereum → WAX** is an ordinary `deposit` on Ethereum with `telosTo` set to
  `hop.alcor`, `refundTo` the user's own address, and the memo
  `<wax domain>:<wax account>|1:<user's address>` — where it goes, then where it
  goes back to if WAX never pays it. Check first that the WAX account exists: the
  bridge cannot see WAX accounts, and one that does not exist costs the user a
  week before the tokens come back.
- **WAX → Ethereum** is a transfer on WAX to the vault (`bridge.alcor`) with the
  memo `hop.alcor:1:<0x address>|<wax domain>:<wax account>`. The Ethereum leg is
  then a withdrawal like any other, `w:<id>`: the user releases it from their own
  wallet (see *A withdrawal to Ethereum, start to finish*).
- **Delivered by the courier.** The leg out may carry a fee, as a withdrawal
  from Telos does: `<domain>:<recipient>:<fee>|<way back>`, for example
  `hop.alcor:56:<0x address>:<fee>|<wax domain>:<wax account>`. The fee is in
  canonical units of the token, out of the amount, and goes to whoever releases
  the leg: the courier takes it from `/v1/pending` and releases it, so the user
  needs no wallet or gas on the EVM chain. What to ask is the courier's
  `GET /v1/fees` → `withdrawal` for that chain and token. The
  amount less the fee must still be at least the leg's minimum, or the hop is
  refused. The way back carries no fee (`<domain>:<recipient>` only); a leg
  voided over there comes back whole, its fee too. The leg's row on
  `/v1/transfers` has the `fee`; above zero, the release button is the
  courier's, until the leg is flagged `stuck`.
- **A memo for the far side** — the payout's memo on WAX, XPR, Vaulta or TON,
  the account id to NEAR — goes after the leg's fee,
  `<domain>:<recipient>:<fee>:<memo>|<way back>` (fee `0` when there is none),
  or as a third part, `<leg>|<way back>|<memo>`; not both. The journey on
  `/v1/hops` shows it as `memo`.
- **Following it** is `GET /v1/hops?party=<address or account>` for a list, or
  `GET /v1/hops/<deposit key>` for one. Each is one journey with a `status` a
  person understands. On `/v1/transfers` the two legs are two rows, and each
  carries a `hop` field pointing at the other and at the journey.
- **When it goes wrong, it goes back.** A hop the contract refuses — no memo, a
  bad one, a closed route, an amount out of bounds — never leaves the deposit:
  an hour later it is sent back to `refundTo` on the chain it came from. A leg
  the far chain never pays is voided at its deadline and sent to the way back.
  A deposit to `hop.alcor` with no memo is refused like any other bad one.

### Swaps: any token in, any token out, one signature

A crossing can start with a swap on an EVM chain, swap in the middle on Telos,
and end with a swap on an Antelope chain. Every address and format below comes
from `GET /v1/chains`: `swaps` on each source, and `settlement.swaps` /
`settlement.hopMemo` on Telos. `swaps` is `null` wherever the contract is not
deployed, and then that leg does not exist.

- **The swap memo.** A crossing pays out to `bridgeroute` — `swaps.route`,
  `route.alcor` — instead of the user, with the memo `swaps.memo.format`:

      <to>|<least out>@<token contract>|<deadline>[|<back>]
      alice|403.5737 TLM@alien.worlds|1760300000
      56:0x5b38…ddc4|99.500000 USDT@wrap.alcor|1760300000|137:0x5b38…ddc4

  `to` is where the token bought goes, `back` where the token that arrived goes
  if it is never swapped; `back` left out is `to`. Each is an account on the
  chain the order is on, or — **on Telos only** — a leg, `<domain>:<recipient>`,
  on a chain the bridge reaches from Telos: an EVM address with its chain id,
  an account with an Antelope chain's domain. A leg may end in a courier fee,
  `<domain>:<recipient>:<fee>`, in canonical units of the token delivered there
  (the one bought for `to`, the one that arrived for `back`), and the token less
  the fee must clear that leg's minimum; `back` left out is `to` without its fee.
  `to` as a leg may also carry the memo the far side pays out with, after its
  fee — zero or not — as a withdrawal's: `<domain>:<recipient>:<fee>:<memo>`.
  To NEAR `/v1/swap/plan` writes the account id there
  (`14338890689662875897:0x<sha256>:0:alice.near|…`), so anyone may release the
  withdrawal for the owner; it leaves it out when the order would pass 256
  bytes. `back` carries none.
  The least is written as
  swap.alcor writes an asset, its decimals giving the precision; the deadline
  is unix seconds, at most `swaps.memo.maxWait` ahead.

  The executor swaps it on Alcor's pools and orderbooks within seconds of the
  payout. Either the token asked for — at least the least — is delivered to
  `to`, or the token that arrived is delivered to `back`. A memo the contract
  cannot read, a deadline already passed, a token that does not exist, a token
  that has no route to `to`'s chain, or a least under that route's minimum:
  delivered to `back` as it arrived. Refused, and the crossing goes home the way
  a refused deposit does, only when `to` or `back` is neither an account nor a
  leg, or `back` is a leg the token that arrived could never be withdrawn to.
  The account `back` names can take the tokens as they arrived at any time with
  `route.alcor::cancel(id)`; an order whose `back` is a leg ends by `refund` at
  its deadline.

- **To a leg** — the swap in the middle. On Telos, a delivery to a leg is a
  transfer to `hop.alcor` with that leg as where it goes, and the same place
  without a fee as where it goes back to: a withdrawal to the leg, owned by the
  hop, with the leg's fee. Following it is that withdrawal, `swap.onward`
  (below). A withdrawal to an EVM chain, TON, NEAR or Sui is released by the
  courier when it pays a fee, else from the user's own wallet; one to an
  Antelope chain is delivered by the relayer, and anyone may push it without
  the relayer from `/v1/proofs/w:<id>` (below). If the far side voids it,
  `hop.alcor::recover` sends it to the same leg again. A delivery the ledger
  refuses for now — over the leg's `max_withdrawal`, the route closed or out of
  backing — leaves the order waiting until it fits or its deadline passes.

  Telos is the only place where an order can be delivered to another chain.
  So EVM → EVM with a different token is a swap on Telos: Polygon USDC to BSC
  USDT is a deposit on Polygon with `telosTo: route.alcor`, `refundTo` the
  user, and the memo `56:<address>|<least>@wrap.alcor|<deadline>|137:<address>`.
  The token bought has to be one the bridge carries to `to`'s chain
  (`wrap.alcor`, with a route there in `/v1/chains`).

- **Where it goes in.** To Telos: from an EVM chain, a deposit with `telosTo`
  `route.alcor` and the swap memo as the deposit's memo; from WAX, XPR or
  Vaulta, a transfer to the vault with the memo `route.alcor:<swap memo>`. To
  WAX, XPR or Vaulta: the hop's third part — deposit to `hop.alcor` with
  `<domain>:route.alcor|<way back>|<swap memo>` (`settlement.hopMemo`); from
  Telos it is a withdrawal's fourth field, `<domain>:route.alcor:0:<swap memo>`.
  There `to` and `back` are accounts on that chain. The whole memo has to fit in
  `maxBytes` (256); EVM to EVM with both legs is about 135.

- **Swap at the start** (Ethereum, BSC, Polygon). `GET /v1/swap/quote` returns the
  `Swap` half of `AlcorRouter.swapAndDeposit` (an ERC-20, signed over with
  Permit2) or `swapNativeAndDeposit` (the native coin as value). The `Delivery`
  half is what a plain deposit takes — `telosTo`, `fillFee`, `filler`, `memo` —
  and `refundTo` is always the sender. So EVM → swap → WAX is the router with
  `telosTo: hop.alcor` and the hop memo above. AlcorRouter is not deployed
  anywhere yet: `swaps` is `null` on every EVM chain.

- **Following it.** On `/v1/transfers` the row whose payout made an order carries
  `swap`:

  ```json
  { "chain": "telos", "id": 12, "status": "swapped",
    "to": "56:0x5b38…ddc4", "back": "137:0x5b38…ddc4",
    "input": "100.000000 USDC@wrap.alcor", "least": "99.500000 USDT@wrap.alcor",
    "deadline": 1760300000,
    "paid": [{ "to": "56:0x5b38…ddc4", "asset": "99.731200 USDT@wrap.alcor" }],
    "onward": ["w:412"],
    "summary": "delivered as 99.731200 USDT",
    "payoutTx": "…", "closedTx": "…" }
  ```

  `status` is `swapping`, `swapped`, `unread`, `late`, `expired`,
  `cancelled`, `over cap` or `returned` (a market order the executor gave up
  on). `paid` says what was delivered where. `onward` lists the
  withdrawals that carry a delivery to a leg on — follow `/v1/transfers/w:412`
  for the rest of the journey, including the release on an EVM chain; it is
  empty for a delivery on the order's own chain, and until the indexer has
  read the withdrawal (seconds). A hop's journey (`/v1/hops/<key>`) carries the
  same `swap` at the top.

## Deposit addresses: deposits from other chains, no wallet

For a project that takes deposits from other chains: each user gets an address
of their own. Whatever they send there — from a wallet or straight from an
exchange, the native coin included — reaches the account you named on Telos,
WAX, XPR Network or Vaulta. No wallet connection, no signature and no gas on the
user's side. The address is permanent: the same request always answers it, and
it works again and again. Served by the courier, beside the indexer under the
same base URL. An address can also swap every deposit on the way and deliver
another token on another chain: [An address that swaps](#an-address-that-swaps-beta).

```
user sends USDC on BNB Smart Chain to their address
  → forwarded into the bridge (≈15 s)            ← the gas, out of the deposit, ≤ 1%
  → Telos (≈30 s)
  → paid out on WAX to `to`, with `memo` (≈2 min)
```

### Get the address

One network per request: ask for the address on the network the user sends
from.

```
POST /v1/deposit-addresses
{ "chain": "wax", "to": "yourproject", "memo": "user-42", "on": "bsc" }
```

| field | |
|---|---|
| `chain` | where it is paid out: `telos`, `wax`, `xpr`, `vaulta` (also `mainnet`, `bsc`, `polygon`, `ton`, `near`, `sui`: below) |
| `to` | the account paid. It must exist; the bridge's own accounts are refused |
| `on` | the network the user sends from, by its id in `/v1/fees`: an EVM chain (`mainnet`, `bsc`, `polygon`, …), `ton`, `sui`, `solana`. The address is watched on that network only |
| `memo` | optional. The memo the payout carries, so one account of yours tells its users apart. 1–64 characters of `A-Z a-z 0-9 . _ - :`. Part of the address: another memo is another address. Only for `telos`, `wax`, `xpr`, `vaulta` |

Call it whenever you show the address — it answers the same one. The same
destination on another network is the same request with another `on`. The
answer (trimmed):

```json
{
  "id": "0xb4b257e395f84f586479548d624302384d65ec58",
  "destination": { "chain": "wax", "to": "yourproject" },
  "memo": "user-42",
  "deposit": {
    "id": "bsc", "name": "BNB Smart Chain", "chainId": 56,
    "address": "0xb4b257e395f84f586479548d624302384d65ec58",
    "tokens": [ { "symbol": "USDT", "token": "0x55d3…7955", "decimals": 18,
                  "min": "5000000000000000000", "max": "15449853123000000000000", "least": "…" } ]
  },
  "feeCap": "1%"
}
```

- **`deposit.address`** is the address to show, on network `deposit.id`. On the
  EVM chains it is the same address on each, but it is watched only on the
  networks you asked for it on: ask for it on every network you show it for.
  Money sent on a network nobody asked for waits at the address until someone
  does.
- **`id`** names the registration: ask its status, stream and estimate by it
  (or by `deposit.address`).
- **`deposit.tokens`**: what it takes there, with `min` and `max` in raw units of
  that token for this destination (`max` null: no limit) and `least`, the
  minimum to send. Show only these.
- **NEAR** addresses cost to open, so a new one takes a captcha and is handed
  out on alcor.exchange only for now. Need NEAR for your users? Ask us.
- **Errors**: `INVALID_REQUEST` (400) where a deposit would only come back — no
  such account, a bad memo, a chain that takes no memo, a network this
  destination has no address on; show the message. `RATE_LIMITED` (429): 20 new
  addresses (a destination on a network) an hour from one client, 2000 a day in
  all; an address asked for on that network before always answers. Registering
  from your server for many users? Ask us to raise it.

### Show it

- The address, a copy button, a QR of the **plain** address (exchanges scan
  plain addresses, not `ethereum:` URIs).
- The one network it is for, by name, and in large letters: **sending on any
  other network may lose the money.**
- The tokens and their minimum (`least`). Less than the minimum waits at the
  address until more arrives.
- "You can withdraw straight from an exchange to this address."

### What it costs

There is no bridge fee. The only cost is the gas of forwarding the deposit into
the bridge, taken out of the deposit and **never more than 1%** of it. The
payout on Telos, WAX, XPR and Vaulta is ours.

`GET /v1/fees`, per network and token: `deposit` — what a forward costs now,
raw units, before the 1% cap — and `forwardsFrom`, the least the courier
forwards now: below it the 1% does not pay the gas and the deposit waits. It
matters on Ethereum, where gas is dear; show the larger of `min` and
`forwardsFrom` as "send at least". So the user receives

```
received = sent − min(deposit fee, 1% of sent)
```

### How it arrives

| chain | the payout |
|---|---|
| WAX, XPR, Vaulta | a `transfer` from `bridge.alcor` of the token there — `wrap.alcor` for USDC, USDT, ETH, BNB, POL; the chain's own contract for its coin (`eosio.token`, `core.vaulta`) — memo exactly your `memo` (empty without one) |
| Telos | a `transfer` from `bridge.alcor` of a `wrap.alcor` token, memo `<your memo>\|<chain id>:<the deposit address>` — read your memo up to the first `\|`. Without one: memo `alcor bridge deposit` to a plain account, empty to a contract |

**If `to` is a contract**, on the transfer it is notified of:

1. **Check what arrived.** `get_first_receiver()` is the token contract you
   expect and `from` is `bridge.alcor`. Anyone can notify you of a fake token's
   transfer.
2. **Never refuse it.** An `eosio::check` that fails on our transfer fails the
   payout: the tokens go back to the deposit address and wait there for
   support. If you cannot use them, take them and settle with your user your
   own way.
3. The memo is only your tag: no `|`, at most 64 bytes.

### Follow it

- `GET /v1/deposit-addresses/<address>` (any of its addresses: `0x…`, `UQ…`,
  NEAR, Sui) every 10 s or so while you wait for money: `pending` lists what is
  at the address and not forwarded yet — `raw` units, `since`, and `reason`
  while something keeps it there (too small for the gas, a failed forward with
  `nextTry`); `forwards` the last 20 that went in; `held` what came back. Show
  "received, forwarding…" between the user's withdrawal from an exchange and
  the bridge's first event. 404 for an address never registered.
- From the forward on, the crossing is an ordinary transfer:
  [`/v1/stream`](#get-v1stream)`?party=<the deposit address>`, or
  [`/v1/hops`](#get-v1hops)`?party=<the deposit address>` for WAX, XPR and
  Vaulta (a journey through `hop.alcor`, with `memo` on it).
- **Timing**, measured: the forward ≈15 s on the EVM chains, about a minute on
  TON, NEAR and Sui; then to Telos Ethereum 3–17 min, BNB Smart Chain ≈30 s,
  Polygon ≈40 s, TON ≈20 s, NEAR and Sui ≈10 s; then ≈2 min on to WAX or XPR,
  ≈15 s to Vaulta. `GET /v1/chains` → `timing` has the live numbers.

### When something goes wrong

Nothing is sent back to whoever sent it: an exchange's hot wallet would not
credit it. What cannot be delivered comes back **to the deposit address and
waits there for support**, under `held`.

- **Below `min`**: waits at the address until more arrives.
- **Above `max`**: a token is forwarded in parts; a native coin goes whole and
  waits on Telos until the limit allows.
- **A token not in `tokens`**: not forwarded; it waits, support can return it.
- **Native dust**: a native balance below the bridge's minimum, left beside a
  token that is forwarded, goes to the courier (at most 0.001 ETH / 0.001 BNB /
  1 POL).
- **The recipient refuses the payout** (a contract that fails it): back to the
  address, `held`.

To `mainnet`, `bsc`, `polygon`, `ton`, `near` or `sui` an address takes no memo
and carries no delivery fee: the recipient releases the payout there (see
*Sending the transaction*).

### Check the address yourself

If our API were broken into, it could answer an address that leads elsewhere.
The EVM address is pure math over constants you can hard-code, so compute it and
refuse an answer that differs:

```ts
import { encodeAbiParameters, getContractAddress, keccak256 } from 'viem';

const FACTORY = '0x6bc5481445aaed9e37db72fdbd989b857a15c362'; // the same on Ethereum, BSC and Polygon
const DOMAINS = { wax: '1181148696416462999', xpr: '4057084141687023600', vaulta: '12439917377594391589' };

/** An Antelope account name as the uint64 the contract takes. */
function nameToUint64(name: string): bigint {
  const CHARS = '.12345abcdefghijklmnopqrstuvwxyz';
  if (!/^[a-z1-5.]{1,12}$/.test(name) || name.endsWith('.')) throw new Error(`not an account name: ${name}`);
  let value = 0n;
  for (let i = 0; i < name.length; i++) value |= BigInt(CHARS.indexOf(name[i])) << BigInt(59 - 5 * i);
  return value;
}

/** The Telos account credited, and the leg on from there. */
function destinationOf(chain: 'telos' | keyof typeof DOMAINS, to: string, memo = ''): [bigint, string] {
  if (chain === 'telos') return [nameToUint64(to), memo];
  nameToUint64(to);
  return [nameToUint64('hop.alcor'), `${DOMAINS[chain]}:${to}${memo ? `:0:${memo}` : ''}`];
}

export function depositAddress(chain: 'telos' | keyof typeof DOMAINS, to: string, memo = ''): `0x${string}` {
  const [telosTo, leg] = destinationOf(chain, to, memo);
  const implementation = getContractAddress({ from: FACTORY, nonce: 1n });
  const clone = `0x3d602d80600a3d3981f3363d3d373d3d3d363d73${implementation.slice(2).toLowerCase()}5af43d82803e903d91602b57fd5bf3` as const;
  const salt = keccak256(encodeAbiParameters([{ type: 'uint64' }, { type: 'string' }], [telosTo, leg]));
  return getContractAddress({ opcode: 'CREATE2', from: FACTORY, salt, bytecodeHash: keccak256(clone) });
}

// getAddress(body.deposit.address) !== depositAddress('wax', 'yourproject', 'user-42') → show no address, tell us.
```

What the factory's `addressOf(telosTo, leg)` answers on chain:

| chain | to | memo | address |
|---|---|---|---|
| `telos` | `alice` | | `0x242333bB7361fA6C9B716951a415341e9f45D7F8` |
| `telos` | `alice` | `user-42` | `0xBFb070595FA98dB30cfb4aFe9ec59bA27C881D70` |
| `wax` | `alice` | | `0xA1AD9334E53e7136B3962cdcECf7Ef2c82F86a29` |
| `wax` | `alice` | `user-42` | `0xB4b257E395f84F586479548D624302384D65Ec58` |

The TON, NEAR, Sui and Solana addresses come from those chains' own factories;
take them from the answer (`deposit.address`, asked with that `on`).

### An address that swaps (beta)

The same address, but every deposit is swapped on Telos into the token you name
and delivered to `to` on its chain: USDC on Polygon in, GRAM on TON out, in a few
minutes, with nothing for the user to sign.

```
user sends 10 USDC on Polygon to their address
  → forwarded into the bridge (≈15 s)
  → Telos (≈40 s): swapped into GRAM at the venues there
  → delivered on TON to `to` (≈1 min)              ← the delivery fee, in GRAM
```

```
POST /v1/deposit-addresses
{ "chain": "ton", "to": "UQCL…h8IC", "token": "GRAM", "refund": "0x4451…3C5C", "on": "polygon" }
```

- `chain`, `to`: where the token bought goes — an EVM chain, TON, NEAR or Sui
  (delivered by the courier), WAX, XPR or Vaulta (by the relayers), or a Telos
  account. No `memo` here.
- `token`: what to buy.
- `refund` (optional, strongly advised): where a deposit that cannot be swapped
  goes back, on the chain it came from. **The user's own wallet, never an
  exchange's deposit address.** Part of the address. Without it, such money
  waits at the address for support. The refund address is on `on`, the network
  the user sends from (on TON or Sui its address there), and the address is
  then offered on that kind of network only.

The answer adds `buys` and `refund`. `deposit.tokens` lists what the address
takes there — never the token it buys — with:

- `min`: at least $5 worth, and enough to pay the way out. Less waits at the
  address until more arrives. It moves with prices: read it again before you
  show it.
- `max`: the most one deposit swaps, set by the depth on Telos (now about
  $800 of a dollar token, 2 BNB, 0.7 ETH, 950 GRAM).

#### The rate

The swap happens when the deposit reaches Telos, at the venues' price of that
moment. Show an estimate, and say "at the rate when your deposit arrives":

```
GET /v1/deposit-addresses/<address>/estimate?chain=polygon&token=USDC&amount=10000000
```

```json
{
  "address": "0x955d03ed82609645fce12416784ae74450ff021c",
  "send": { "chain": "polygon", "token": "USDC", "amount": "10000000", "decimals": 6,
            "min": "5000000", "max": "800000000" },
  "possible": true,
  "receive": { "chain": "ton", "to": "0x8bf0…bb87", "symbol": "GRAM", "precision": 9,
               "expected": "8.63", "least": "8.301618172" },
  "fees": { "forward": "4157", "delivery": "0.05" },
  "priceImpact": "0.18"
}
```

`receive.to` is the recipient as the registration keeps it (a TON one as `0x`
and 64 hex: show the user the address they typed). Decimals carry no trailing
zeros.

- `chain`: the network the user sends on, one the address was asked for on
  (`deposit.id`); `token` one of its `tokens`; `amount` raw units, like `min` and `max`.
- `receive.expected`: what the venues on Telos would pay now, every fee taken
  out. Show this one.
- `receive.least`: the big exchanges' price now, less the tolerance (10%), less
  the fees. The swap pays at least this, or it does not happen (below). The
  tolerance is a guard against a pool gone wrong, not a fee: the swap pays what
  the venues pay.
- `fees.forward`: raw units of the token sent that the way into the bridge
  takes — the forward's gas, and on TON 0.02 TON the address and the vault keep;
  `fees.delivery`: the delivery fee, in the token bought, already out of both.
- `possible: false` with `reason` (shown as is) for a deposit that would not be
  swapped now: under `min`, over `max`, gas too dear to forward it, the venues
  further from the exchanges' price than the tolerance.

Before an address is asked for — a swap form quoting as the user types — the
same estimate needs none:

```
GET /v1/swap-estimate?chain=polygon&token=USDC&amount=10000000&to=wax&buys=WAX
```

`to` and `buys` are the register's `chain` and `token`; the answer is the one
above without `address` and `receive.to`. Nothing is registered. Quote a
deposit address with one of these two, not with `/v1/swap/plan`: the address
always swaps on Telos, through the route, while the planner finds a wallet the
best way it can, often on another chain (WAX's own pools, say). The two agree
while Telos's pools follow the market and part when one does not — then the
planner promises what the address will not pay, and `swap-estimate` says the
deposit would wait.

Measured 2026-11-13: 10 USDC (Polygon) → 8.63 GRAM (TON), −0.6% in all; 2 GRAM
(TON) → 0.003445 BNB (BSC), −5% — near the minimum, the fixed fees weigh.

#### Follow it

As any deposit address (*Follow it* above): `pending` until it is forwarded,
then the crossing on `/v1/stream?party=<the deposit address>`. Its `swap` says
where the swap stands — `swapping`, then `swapped` with `paid` (what went
where) and `onward` (the withdrawal on to the far chain, `w:<id>`); `returned`
or `over cap` when it went back instead. Follow `onward[0]` for the last leg. A few cents of the token sent
that an order book's lot size leaves over are not delivered.

#### When it does not swap

- The venues off the exchanges' price by more than the tolerance: the order
  waits, tried again every 15 seconds; after 6 hours it goes back to `refund`,
  or to the address to wait for support.
- Too small to pay its delivery (gas jumped since): back after 10 minutes.
- Over `max`: a token goes in parts of at most `max`, each swapped at its own
  moment's price; a native coin (ETH, BNB, POL, GRAM…) over it is not forwarded
  and waits at the address for support.
- A token not in `tokens`, or the token it buys: not swapped, it waits at the
  address for support.

### Withdrawals

No address is needed the other way: whoever holds the tokens withdraws them. On
WAX, a transfer to `bridge.alcor`:

```
wrap.alcor::transfer  yourproject → bridge.alcor  "100.000000 USDC"
  memo "hop.alcor:56:0x<recipient>:<fee>|1181148696416462999:yourproject"
```

- `56` is BNB Smart Chain (`1` Ethereum, `137` Polygon). With `<fee>` — the
  `withdrawal` of `GET /v1/fees` for that network and token — our courier
  delivers it in a minute or two; without the fee field the recipient releases
  it on that chain themselves.
- After `|`: where it comes back to if it is never delivered.
- To an exchange on WAX, XPR or Vaulta that wants a deposit memo, the memo
  follows the fee: `<domain>:<account>:0:<memo>`.

Every flow, with what to sign on each chain:
[`/docs/bot`](https://telos.alcor.exchange/api/bridge/docs/bot).

---

## Endpoints

### `GET /docs`

This document, as `text/markdown`. Shipped inside the image, so it always
matches the build that serves it. `/docs/bot` is the same bridge from the
signing side.

### `GET /health`

Both followers, lag, alarms, storage, recent incidents. `status` is
`following` | `catching-up` | `degraded`; `alarms` is a list of sentences meant
to be shown to a human as they are.

Besides the infrastructure, `alarms` names the crossings an operator should
look at:
- deposits held on Telos for over an hour;
- deposits over their route's cap;
- withdrawals waiting on a vault's daily limit;
- every withdrawal of the last 24 hours that took at least half of its route's
  `maxWithdrawal`.

A crossing is named by its key (`w:441`, `d:1:138`), as `/v1/transfers/<key>`
and `/v1/activity/<key>` take it.

```json
{
  "instance": "telos-production",
  "status": "following",
  "alarms": [],
  "savanna": { "chain": "telos", "at": 489599838, "head": 489599839, "behind": 1, "mismatches": 0 },
  "sources": [{ "chain": "mainnet", "at": 26091656, "head": 26091656, "behind": 0, "wiring": "as configured" }],
  "histories": [{ "chain": "telos", "at": 495384480, "lib": 495384482, "behind": 2, "lastError": null }],
  "trustedRoots": 2,
  "committee": { "stored": 1363, "head": 1363, "lagPeriods": 0 },
  "ram": [
    { "chain": "telos", "account": "bridge.alcor", "used": 943396, "quota": 3302986, "free": 2359590 },
    { "chain": "telos", "account": "hop.alcor", "used": 343520, "quota": 1403250, "free": 1059730 },
    { "chain": "wax", "account": "bridge.alcor", "used": 402590, "quota": 1677339, "free": 1274749 }
  ],
  "transfers": { "deposit.seen": 1, "withdrawal.provable": 1, "withdrawal.refunded": 1 }
}
```

`committee.lagPeriods` above 1 means deposits will start failing: the Ethereum
sync committee cannot skip a period. It is an operator alarm, not a user one.

`ram` is what the bridge's own Antelope accounts have left for the rows they pay
for themselves: the ledger and the hop on Telos, `route.alcor` on Telos, WAX,
XPR and Vaulta, the vaults (`bridge.alcor`) on WAX, XPR and Vaulta, and the
relayers' accounts below. Out of it, every credit and every withdrawal on every route
fails until someone buys more, so an account under `RAM_ALARM_BYTES` (250 000 by
default) is an alarm too. Read once a minute. The relayers' own accounts pay for
every block they prove to a light client; list them in `RELAYER_RAM_ACCOUNTS` as
`<chain>:<account>[:<bytes>]` (`telos:payer:300000,xpr:relayer`) and each one under
its own `<bytes>`, or `RELAYER_RAM_ALARM_BYTES` (32 000 by default), is an alarm as
well. An account whose single write is large needs a bar above it: NEAR's relayer
writes an epoch's producer set, ~146 KB, at once.

`histories` is the indexer's own history of each Antelope chain, read from
irreversible blocks of its state-history socket. One more than ten minutes
behind its chain's last irreversible block, or not advancing for ten, is an
alarm; `lastError` says why — a lost socket, or a gap the node no longer holds.

A crossing waiting on the bridge three times past its route's usual time, and at
least fifteen minutes, is an alarm whatever stopped it — a relayer down or out of
RAM, a follower stuck — unless a hold already explains it.

### `GET /v1/chains`

What this deployment is connected to, and how far along each side is. One answer
for "is everything moving?" across every chain there is a route to, rather than
for the pair this process was configured with.

```json
{
  "settlement": {
    "id": "telos",
    "accounts": { "bridge": "bridge.alcor", "…": "…" },
    "at": 489841501, "head": 489841502, "leaves": 9554846,
    "note": "one state-history stream and one finality tree serve every source chain"
  },
  "sources": [
    {
      "id": "bsc", "chainId": 56, "strategy": "parlia",
      "head": 132231549,
      "provedTop": { "block": 132224274, "hash": "0x…", "at": "…", "signers": 9 },
      "behind": 7275,
      "lightClient": { "account": "bsc.lc.alcor", "contract": "0x…" },
      "gateway": "bsc.g.alcor",
      "contracts": { "vault": "0x…", "withdrawals": "0x…" },
      "upkeep": { "kind": "validator sets", "action": "updateset",
                  "stored": 132224000, "chain": 132231000, "lag": 7 },
      "active": { "deposits": true, "withdrawals": true },
      "timing": {
        "deposit": {
          "seconds": 32, "range": [1, 65], "measured": true,
          "human": "about 32 s (1 s\u201365 s)",
          "parts": [
            { "what": "BNB Smart Chain confirms the deposit", "seconds": 2 },
            { "what": "the bridge delivers it to Telos", "seconds": 30 }
          ]
        },
        "withdrawal": { "seconds": 32, "range": [1, 64], "measured": true,
                        "human": "about 32 s (1 s\u201364 s)", "parts": […] }
      },
      "routes": [{ "symbol": "BNB", "scale": "10000000000",
                   "available": "1240000000", "minWithdrawal": "1000000", "maxWithdrawal": "50000000",
                   "outflowLeft": "30000000", "withdrawableNow": "30000000",
                   "deposits": true, "withdrawals": true }]
    }
  ]
}
```

Only the routes of the vault this deployment follows on each chain are listed;
routes of a retired vault stay on Telos, closed, and are left out.

The WAX source has the same shape with a few fields of its own:

```json
{
  "id": "wax", "name": "WAX", "kind": "antelope", "strategy": "producers",
  "chainId": "1064487b…", "domain": "1181148696416462999",
  "head": 458599140,
  "provedTop": { "block": 458590370, "hash": "1b5588a2…", "signers": 6 },
  "lightClient": { "account": "wax.lc.alcor", "contract": "tls.lc.alcor" },
  "gateway": "wax.g.alcor",
  "contracts": { "vault": "bridge.alcor", "withdrawals": "bridge.alcor", "mirror": "wrap.alcor" },
  "upkeep": { "kind": "producer schedules",
              "waxOnTelos": { "held": 937, "active": 937, "lag": 0 },
              "telosOnWax": { "held": 7901, "active": 7901, "lag": 0 },
              "keeper": { "status": "following", "committed": 458599031, "head": 458599140 } },
  "active": { "deposits": true, "withdrawals": true },
  "timing": { "deposit": { "seconds": 50, "…": "…" }, "withdrawal": { "seconds": 107, "…": "…" } },
  "accountFormat": "^[a-z1-5.]{1,12}$",
  "routes": [
    { "kind": "backing", "symbol": "WAX", "precision": 8, "token": null,
      "antelopeToken": { "contract": "eosio.token", "symbol": "WAX", "precision": 8 },
      "available": "0", "withdrawableNow": "0", "outflowLeft": null,
      "withdrawMemo": "1181148696416462999:<account>", "depositMemo": "<telos account>[:<note>]", "…": "…" },
    { "kind": "spoke", "locked": "0", "symbol": "USDC", "precision": 6, "token": null,
      "antelopeToken": { "contract": "wrap.alcor", "symbol": "USDC", "precision": 6 },
      "available": "10000000000", "withdrawableNow": "2000000000", "…": "…" }
  ]
}
```

`lightClient.account` is the WAX light client on Telos and `lightClient.contract`
the Telos light client on WAX; `contracts.vault` holds WAX and issues the
mirrors on `contracts.mirror`. A `spoke` route holds no collateral over there:
`locked` is what Telos keeps for the mirror, and `available` is the room under
its cap. See [WAX, both ways](#wax-both-ways) for what a form does with these.

Bounds on a withdrawal to a chain, all in canonical units:

| field | what it is | where it is enforced |
|---|---|---|
| `available` | what that chain's vault holds for the supply circulating on Telos — the asset is one token on Telos, but each chain pays out only what arrived there | Telos refuses more before anything burns |
| `maxWithdrawal` | the largest single withdrawal the route opens | Telos refuses more |
| `minWithdrawal` | the smallest one; the route's `min_deposit`, which holds both ways | Telos refuses less |
| `outflowPerDay` | the vault's daily allowance for the token; `null` when unmetered (every WAX, XPR and Vaulta route) | the vault |
| `outflowLeft` | what is left of it right now; `null` when the token has no limit | the vault: more is accepted on Telos, then waits on the far side for the limit to refill |

`withdrawableNow` is the least of the three: the most that burns now **and**
pays out today. Show it next to the chain in a withdrawal form. When the vault
could not be read, the route has `outflowError` instead of `withdrawableNow` —
unknown, which is not the same as unlimited.

Bounds on a deposit from a chain, the same units:

| field | what it is |
|---|---|
| `minDeposit` | the smallest deposit the route credits; the vault refuses less before it locks anything |
| `cap` | what may be held for the route, checked on Telos; `"0"` where only the vault caps its own balance (`vaultCap`). On an Antelope route the bound on what is held over there (backing) or on the mirror's supply locked here (spoke) |
| `fastMax` | the largest deposit credited on an unfinalized proof, with `minConfirmations` blocks on top; `"0"` means every deposit waits for finality. An Antelope proof is final, so a WAX route has no fast path |
| `vaultMinDeposit` | on an EVM, Sui, NEAR or TON route: the vault's own floor, raw units of the token; under it the vault refuses (`BelowMinimum`) before the route's `minDeposit` is ever asked |
| `vaultCap`, `vaultHeld` | on an EVM, Sui, NEAR or TON route: the vault's own cap on what it holds of the token, and its balance now; `vaultCap` is `null` when uncapped |
| `depositableNow` | the most one deposit can still add: `vaultCap − vaultHeld` on those routes, the room under the Telos `cap` on the WAX backing route, the mirror `locked` on a WAX spoke (no more can come home than went out); `null` when nothing caps it. Above it the vault refuses with `CapExceeded`, so a form should say so before anyone signs |
| `vaultEnabled` | the vault takes this token at all (`AssetDisabled` otherwise) |

`provedTop` is the highest block this deployment has **proved on Telos**, read out
of the light client's own table — not the highest it has seen. `behind` is the gap
to the chain's head, and on a healthy route it is however long nobody has needed a
proof, not a backlog.

`upkeep` is what each consensus costs to keep provable, and it is the one field
worth alarming on. It reports whatever that chain's mechanism actually waits for,
which is a different thing for each consensus:

| strategy | `kind` | what goes wrong |
|---|---|---|
| `beacon` | sync committee | a period is skipped and no deposit can be proved until it is walked |
| `parlia` | validator sets | `lag` above zero: deposits newer than `stored` wait |
| `milestone` | validator set | `current: false`: Heimdall's set moved and the polygon relayer has not installed it yet; proofs wait |
| `producers` | producer schedules | `lag` above zero: the relayer has not proved a schedule change yet (WAX, XPR) |
| `savanna` | finalizer policies | `lag` above zero: the relayer has not proved a policy transition yet (Vaulta) |
| `committee`, `approvals`, `simplex` | — | Sui, NEAR, TON: `upkeep` is `null`; the relayer keeps the light client current as it proves, and a lag shows in `provedTop` / `behind` |

A sync committee rotates about once a day, a Parlia validator set every seven
and a half minutes and Heimdall's about hourly; none of the rotations can be
skipped.

#### `active` — the flag to grey a button on

Four facts have to agree before a direction is open, and they live in four
places: the mechanism (this repo), the contracts (the far chain), the route
(Telos), and the vault's own pause flags (the far chain again). Any one of them
closes the direction, so the endpoint reports the conjunction and names every
reason it is false:

```json
"active": { "deposits": true, "withdrawals": false,
            "reason": "withdrawals are paused at the vault" }
```

The vault flags are read from the vault on every request, which is the half a
front end cannot infer: a guardian halting a vault touches nothing on Telos, so a
status built from the bridge's tables alone would show a halted chain as open. A
vault that does not answer counts as closed, not as open — unknown is not the
same as fine.

#### `timing` — how long each direction takes

Per chain, because the answer is per chain by more than an order of magnitude:

| chain | deposit | withdrawal |
|---|---|---|
| BNB Smart Chain | about 32 s (1–65 s) | about 32 s |
| Ethereum | about 17 min (13–20); about 3 min on the fast path | about 55 s |
| Polygon PoS | about 38 s (5–80 s) | about 34 s |
| WAX | about 50 s | about 2 min |
| XPR Network | about 3 min | about 2 min |
| Vaulta | about 7 s | about 12 s |
| Sui | about 6 s | about 22 s |
| NEAR | about 8 s | about 22 s |
| TON | about 18 s | about 17 s |

A withdrawal's figure for Sui, NEAR and TON includes the recipient's release,
or the courier's when the memo paid a fee.

Withdrawals are quick everywhere for one reason: the slow half of a crossing is
always the chain being **proved**, and on that side it is Telos, which finalizes
in a second. What is left is a relayer's poll and one transaction.

Deposits differ because the proof differs. BSC carries finality in its own
headers. Ethereum needs two epochs. Polygon is proved from a Heimdall milestone
over the block; a deposit that path has not closed in half an hour falls back
to a checkpoint proved through Ethereum, about forty minutes more.
`src/chains/eta.ts` carries the measurement behind every figure.

`range` is `[fastest, slowest]` in seconds and `seconds` is the typical case.
Nothing here is a single number: a relayer's poll can fire at once or a minute
later, and an epoch boundary can be missed. `measured: false` marks an estimate
not yet observed on mainnet (Vaulta, Sui, NEAR, TON today).

### `GET /v1/pending`

The queue of everything waiting for somebody to sign. This is the screen.

```
?account=alcor     only that Antelope account's crossings
?address=0x…       only that EVM address's
?chain=mainnet     only what is pushed there
?ready=true        only what can be signed right now
```

```json
{
  "pending": [
    {
      "key": "w:1",
      "direction": "withdrawal",
      "action": "submitRoot + release (~1.05M gas)",
      "pushOn": "mainnet",
      "ready": true,
      "reason": "burned and not yet released",
      "proof": "/v1/proofs/w:1",
      "account": "alcor",
      "evmAddress": "0x17942036d5b3c5b7e4017f2db12aacd0b7680b8a",
      "amount": "10000000",
      "symbol": "ETH",
      "precision": 8,
      "deadline": { "at": 1790693001, "secondsLeft": 874200,
                    "what": "after this it can no longer be claimed, only cancelled and refunded on Telos" }
    }
  ],
  "count": 1
}
```

`pushOn` is the chain the transaction goes to: `telos` for everything settled
on Telos (credits, refunds, the operator's rotations), otherwise the far chain
by its registry id. Every transfer's item carries `symbol` and `precision`, the
units of `amount` — null for a token the bridge lists no route for.

A deposit's `deadline` exists only on a beacon chain (Ethereum): its finalized
proof carries one beacon header per slot back to the block, and the indexer
builds none longer than 4096 of them — about 13.6 hours. BSC, Polygon and the
Antelope chains have no such clock, so their deposits carry no `deadline`.

A deposit's `action` says which proof it would come with — `proveroot + credit
(fast, 40 confirmations)` or `(finalized)` — and `ready` is decided from the
confirmation count alone, so polling this costs no beacon requests.

Items that are **not** ready are listed too, with the reason. A deposit waiting
two minutes for confirmations is normal; one that has been waiting nine hours is
what you need to show. Do not filter them out by default.

`direction` here is finer than on a transfer: `withdrawal`, `withdrawal-expire`,
`withdrawal-rollback`, `deposit`, `finalizer-key`, and `committee` for the one
operator item, which also carries `"admin": true`.

A `finalizer-key` item is not anyone's transfer and needs no one's permission:
a producer finalizing Telos whose key that chain's light client has never seen.
Until it is registered every withdrawal to that chain fails, so a UI can offer
it to whoever is withdrawing there — one transaction, about 470k gas, with the
arguments at `/v1/finalizer-keys`.

### `GET /v1/finalizer-keys`

The finalizer keys each withdrawal chain's `TelosLightClient` does not know,
with the `registerKey` call that teaches it. Anyone may send it; the call
carries the key's proof of possession, which the contract checks, so the
sender vouches for nothing.

```
?chain=mainnet     only that chain
```

```json
{
  "asOf": 1790693001,
  "activeGeneration": 149,
  "chains": [
    {
      "chain": "mainnet",
      "name": "Ethereum",
      "lightClient": "0xd6716330ce88b83b4d35b516e5b0abc2536c5651",
      "known": 29,
      "missing": [
        {
          "finalizer": "powernoru112",
          "keyId": "0xa0e0c440…",
          "inPolicy": false,
          "registerKey": {
            "to": "0xd6716330ce88b83b4d35b516e5b0abc2536c5651",
            "signature": "registerKey(bytes,bytes)",
            "args": ["0x<96-byte key>", "0x<192-byte proof of possession>"],
            "gas": 470000
          }
        }
      ]
    }
  ],
  "unknownToHistory": []
}
```

`inPolicy: true` is the urgent kind: that producer is in Telos's active or
pending finalizer policy, and withdrawals to the chain fail until the key is
registered. Those, and only those, also appear in `/v1/pending`. `false` is a
registered producer not finalizing yet — registering it early is what keeps
the day it starts from being an outage. Missing ones come urgent first.

Refreshed every ten minutes. `unknownToHistory` lists policy keys with no
registration in Telos history to take a proof of possession from; it should
always be empty.

### `GET /v1/upkeep`

The maintenance the bridge needs right now, and the transactions that do it.
Built for a front end that wants to offer them to whoever is connected: every
EVM step here is permissionless, and the contract checks what it is given, so
the sender vouches for nothing and only pays gas.

```
?chain=mainnet     only that chain
```

```json
{
  "asOf": 1790726775,
  "todo": [
    { "chain": "mainnet", "action": "advancePolicy", "count": 1, "urgent": false, "anyone": true }
  ],
  "chains": [
    {
      "chain": "mainnet",
      "name": "Ethereum",
      "lightClient": "0xd6716330ce88b83b4d35b516e5b0abc2536c5651",
      "policy": {
        "held": 151,
        "active": 152,
        "lag": 1,
        "quorum": { "threshold": 15, "present": 18, "spare": 3 },
        "steps": [
          {
            "generation": 152,
            "telosBlock": 491407774,
            "submitRoot": {
              "to": "0xd6716330ce88b83b4d35b516e5b0abc2536c5651",
              "signature": "submitRoot((uint32,…),(uint32,…),bytes,bytes,bytes32[],(bytes,bytes,bytes))",
              "args": { "finality": { "…": "…" }, "claimed": { "…": "…" }, "bits": "0x…", "signature": "0x…", "policyKeys": ["0x…"], "pending": { "policy": "0x…", "bits": "0x…", "signature": "0x…" } },
              "gas": 2200000
            },
            "installPolicy": {
              "to": "0xd6716330ce88b83b4d35b516e5b0abc2536c5651",
              "signature": "installPolicy(bytes)",
              "args": ["0x<packed policy>"],
              "gas": 400000
            }
          }
        ]
      },
      "keys": { "known": 32, "missing": 0, "inPolicy": 0 },
      "consensus": { "kind": "sync committee", "action": "updcommit", "stored": 1870, "head": 1870, "lag": 0 },
      "errors": []
    }
  ]
}
```

`todo` is the short answer, one line per thing to do:

| `action` | what it is | `anyone` |
|---|---|---|
| `advancePolicy` | the chain's `TelosLightClient` trails Telos by `count` generations, and finalizers who left have brought `policy.quorum.spare` to two or fewer | `true` when `policy.steps` has something to send |
| `registerKey` | `count` finalizers sign for Telos with keys the light client has never seen; the calls are in `/v1/finalizer-keys` | `true` |
| `updcommit` / `updateset` | the Telos-side light client for this chain is `count` periods (epochs, for BSC) behind; the relayer pushes these | `false` |

`urgent: true` means withdrawals or deposits are failing, or are about to,
until it is done. **`advancePolicy` is maintenance, not a prerequisite**: a
withdrawal is verified against whoever signed its certificate, and the light
client only counts how many of its own seats are among them — 15 of 21. A
rotation moves two seats, so a client two generations behind still sees at
least 17 of the current signers, and a fresh withdrawal releases without any
step here. What lag costs is that a finalizer Telos has *removed* keeps its
seat until the policy moves. `policy.quorum` counts it: `present` is the held
seats' weight whose finalizers were in Telos's policy within the last day — the
standby rotation hands a seat back in twelve hours, so it does not count as
leaving — and `spare` is `present − threshold`. At two or fewer the step is
offered and `/health` raises an alarm (the watch says it on Telegram), so the
policy moves while there is still weight to spare; at none it is `urgent` and
withdrawals there must walk a handover first. `/health` says the same of the
Telos clients on TON, Sui and NEAR, counted against the stored policy of the
generation each seats, with the script that advances it. `quorum` is null when
it could not be read; then `urgent` falls back to three generations of lag.

`registerKey` is the one that can block: a certificate signed by a key the
light client has never seen cannot be verified at all, so when `keys.inPolicy`
is above zero, the calls in `/v1/finalizer-keys` come before any withdrawal
signed by that finalizer.

**Advancing the policy.** `policy.steps` is oldest first, and each step is two
transactions, `submitRoot` then `installPolicy`, to `lightClient`. Send one
step's pair and wait for both to land before the next: a handover is signed by
the generation it hands over from, so the light client has to hold it first.
`submitRoot.args` has the same shape as a withdrawal's `hard.submitRoot`, so the
same encoder serves both. A step someone else already took reverts; refetch and carry on.

`policy.blocked` appears when the light client needs a generation with no
stored handover. The indexer stores each one a few seconds after Telos
publishes it; if it missed one and state-history has since pruned it, only the
policy admin's `setPolicy` moves the light client on. It is also a `/health`
alarm.

Refreshed every minute.

### `GET /v1/transfers`

```
?account= &address= &party= &direction= &status= &flag= &limit= &before=
```

`party` is either side, matched exactly: a row whose Telos `account` or whose
`evm_address` (the far chain's sender or recipient) it names. `before` is a unix second, for paging: pass the `src_time` of the last row you
have. `limit` defaults to 50, caps at 500. Rows are newest first.

```json
{
  "key": "d:1181148696416462999:3", "direction": "deposit", "ref": 3, "status": "credited",
  "chain": "wax", "domain": "1181148696416462999",
  "account": "carol", "evm_address": "carol.wam",
  "amount": "2000000000", "amountHuman": "20 WAX",
  "asset": { "symbol": "WAX", "precision": 8, "contract": "eosio.token" },
  "symbol": "WAX", "precision": 8, "token": "00a6823403ea30550857415800000000",
  "src_block": 458605094, "src_time": 1790789587, "src_tx": "5ac0df3b…",
  "dst_block": 491538543, "dst_time": 1790789646, "dst_tx": "b1879643…",
  "deadline": null, "secondsToDeadline": null, "memo": null, "fee": null,
  "flags": [], "hasProof": false, "track": null,
  "progress": { "stage": "Arrived on Telos", "percent": 100, "etaSeconds": null, "exact": true, "waitingOn": null },
  "state": "delivered"
}
```

`state` is the row's place in the four words `/v1/activity` uses; `status` the
detailed step. For a hop the row is one leg — the journey's own `state` is on
`/v1/activity/<deposit key>`.

`fee` is a withdrawal's delivery fee, canonical units out of `amount`, signed
with the burn. Above zero the courier releases it and the owner has nothing to
send; zero or null leaves the release to the owner.

**What to render.** `chain` is the far chain by its registry id (`mainnet`,
`wax`), `asset` the token as a person knows it — `symbol`, `precision`, and
where it lives over there: `address` for an ERC-20, `contract` for an Antelope
token — and `amountHuman` is `amount` already formatted with them. `account`
is the Telos side, `evm_address` the far side: a hex address on an EVM chain,
an account name on WAX. Times are unix seconds from the block.

Both transactions travel with every crossing: `src_tx` where it started and
`dst_tx` where it landed, on the two different chains. A rollback takes a third
— burned here, expired there, reissued here — and that one is `refund_tx`.

They are filled from the stream as the actions go by. A crossing the stream did
not see whole is completed from the indexer's own history of each chain on the
next reconcile pass: the token and the crediting transaction from Telos's
`credit`, the WAX transactions from the vault's `deplog` and `release`. So every
row ends up with both halves.

`src_*` is where the crossing started, `dst_*` where it was settled. Times are
unix seconds and come from the **block**, not from when the indexer saw it.

`amount` is canonical units as a decimal string — a `uint64` on chain, so keep
it a string or a `BigInt` rather than a number. **It means nothing without
`precision`**: `1000000` is `0.01 ETH` on one route and `1.000000 USDT` on
another. Both travel with every row:

```js
const shown = `${Number(t.amount) / 10 ** t.precision} ${t.symbol}`
```

`symbol` and `precision` come from the listing the bridge holds on chain, read
fresh, so an asset listed a minute ago renders correctly with no deploy. They
are `null` only when the route a transfer used has since been removed, and there
is nothing left to resolve them from.

`GET /v1/transfers/<key>` returns one of these.

**`progress`** is on every row, so nothing has to be computed in the browser:

```json
"progress": { "stage": "7 of 12 confirmations on Ethereum", "percent": 53,
              "etaSeconds": 65, "exact": true, "waitingOn": "bridge" }
```

Confirmations are counted the way the ledger counts them: blocks built on top
of the deposit's own, so a deposit is creditable at `minConfirmations`, and the
count here, in `/v1/pending` and in a fast proof's `confirmations` is the same
number.

`stage` says what is happening now; `percent` is 0–100; `etaSeconds` is how long
until the bridge's own part is done. `exact` is true where it is counted from
the chain (confirmations on a fast route) and false where it is estimated from
measured timings (WAX producers confirming, Ethereum finalizing) — an estimate
stops at 95 and never claims to be finished. `waitingOn` is `"bridge"`,
`"user"` — a withdrawal to an EVM chain, TON, NEAR or Sui with no delivery fee,
ready for the user to release ("Ready to claim on …", `etaSeconds: null`) — or
null once there is nothing left to do. With a fee the courier releases it: the
stage reads "Being delivered on …" and `waitingOn` stays `"bridge"`.

**`hop`** is null unless the row is one leg of a hop through `hop.alcor`. On the
deposit it names the withdrawal that carried it on; on a withdrawal, the deposit
(or, for a way back, the hop it returns):

```json
"hop": {
  "journey": "d:1:42", "next": "w:118",
  "to":   { "domain": "1181148696416462999", "recipient": "alice.wam", "chain": "wax" },
  "back": { "domain": "1", "recipient": "0xab…", "chain": "mainnet" }
}
```

On a withdrawal the second field is `"from": "d:1:42"` instead of `next`. A
withdrawal a `route.alcor` order sent on Telos — the token bought, or the one
that arrived going back — also names the order, how it ended (a `swap.status`)
and the deposit that paid it in; `order` is null on any other leg:

```json
"order": { "chain": "telos", "id": 9, "status": "expired", "deposit": "d:56:9" }
```

### `GET /v1/routes`

```
?symbol= &from= &to=
```

Every way an asset can go, as pairs of chains by registry id: straight to and
from Telos, and between two source chains through the hop contract.

```json
{ "symbol": "USDC", "precision": 6,
  "from": "mainnet", "to": "wax", "via": "telos",
  "open": true, "min": "2000000", "max": "2000000000",
  "how": { "deposit": { "token": "0xa0b8…", "telosTo": "hop.alcor",
                        "memo": "1181148696416462999:<account>|1:<your address>" } } }
```

`via` is null for a direct crossing. `open` is false with a `reason` when either
end is closed or the hop contract is not deployed. `min` and `max` are canonical
units; `max` is null where nothing bounds it. A deposit's `min` (from a chain,
directly or as a hop's first leg) is the route's minimum or the vault's own
floor (`vaultMinDeposit` in `/v1/chains`), whichever is more: the vault refuses
under its floor, and the route on Telos may sit lower (it also bounds
withdrawals, which take the route's alone). On a hop they are the tightest of
everything the contract checks: `min` the floors of the route it goes on by and
the route it would come back by; `max` the route it goes on by and what the
first chain may still take in. The way back's ceiling does not bound a hop: if
the far chain voids one larger than a withdrawal back may be, `recover` waits
until it fits (see `GET /v1/hops`).

`how` is what to send on the first chain: `deposit` on an EVM chain (the vault's
`deposit`, `telosTo` and `memo` filled in), `transfer` on an Antelope one (to the
vault, with `memo`). The `<…>` parts are the user's to fill. Recomputed every 30
seconds, from the same reads as `/v1/chains`.

### `GET /v1/hops`

```
?party= &limit= &before= &recover=true
```

Journeys through `hop.alcor`, newest first. `recover=true` lists instead only
the journeys waiting on a `recover` — a leg voided over there and not sent back
yet. `party` matches anyone to it: the
depositor, the recipient over there, the way back — a `0x` address or an account
name. `before` is a unix second, the deposit's `src_time` of the last journey you
have. A journey is listed from the moment its deposit is seen on the far chain
— seconds after a WAX transfer, a block after an Ethereum deposit — as
`arriving`, with `to` and `back` read from its memo until the hop opens.
`memo` is what the far side pays out with (a deposit address's memo, an
account factory's request), null when there is none.

```json
{ "key": "d:1:42", "status": "sending",
  "from": { "domain": "1", "address": "0xab…", "chain": "mainnet" },
  "to":   { "domain": "1181148696416462999", "recipient": "alice.wam", "chain": "wax" },
  "back": { "domain": "1", "recipient": "0xab…", "chain": "mainnet" },
  "memo": null,
  "deposit": { …a transfer row… },
  "legs": [ { "key": "w:118", "returning": false, "quantity": "5.000000 USDC",
              "to": { … }, "tx": "…", "at": 1790…, "transfer": { …a transfer row… } } ],
  "recover": null }
```

| `status` | meaning |
|---|---|
| `arriving` | the deposit is on its way to Telos |
| `bounced` | the hop refused it; it went back to where it came from |
| `sending` | carried on, on its way to the far chain |
| `delivered` | paid out over there — done |
| `returning` | the far chain voided it; on its way to the way back |
| `returned` | paid out at the way back — done |

A journey has its own `progress`, the same shape: the deposit is the first half,
the onward leg the second, and `etaSeconds` runs through the onward leg when a
relayer pays it (WAX) and up to the user's release when they do (Ethereum).

`recover` is non-null while a voided leg waits in the hop contract: the action
that sends it back. The relayer pushes it within a minute for a first leg;
anyone may. A way back that was voided as well — its account over there does
not exist, or refuses — the relayer leaves alone, since it would only be voided
again: its last leg has `returning: true`, and whoever fixes the way back pushes
the `recover`. So does a voided leg larger than the way back's `max_withdrawal`
(Ethereum's is the vault's daily outflow): `recover` is refused, the tokens wait
in the hop contract, and it goes through once the route takes the amount.

`GET /v1/hops/<deposit key>` returns one of these.

### `GET /v1/swap/plan`

One token on one chain to another token on another chain: everything to show
it and to sign it, or why it cannot go now.

```
/v1/swap/plan?from=xpr:XPR&to=vaulta:A&amount=1233
             &recipient=bob&sender=erin[&slippageBps=50][&deadlineSeconds=1800][&courierFee=<units>]
```

`from` and `to` are `<chain>:<SYMBOL>`, chains as `/v1/chains` names them
(`telos` included). On an Antelope chain any token can be named with its
contract, `xpr:LOAN@loan.token`; the bridge's own tokens need only the symbol
(`vaulta:A` is `A@core.vaulta`, `xpr:USDC` is `USDC@wrap.alcor`). On an EVM
chain only the bridge's tokens, by symbol. `amount` is in whole tokens.
`recipient` receives on the destination, `sender` is the user on the source.
`courierFee`, for a destination the courier delivers to — an EVM chain, TON,
NEAR or Sui — is what the last leg pays the courier to release it: canonical
units of the token out, the courier's `/v1/fees` `withdrawal` for that chain
and token. It goes into the leg's memo (`56:<address>:<fee>`, on NEAR
`<domain>:0x<sha256>:<fee>:<account>`) and out of `to`; left out or `0`, the
user releases it. To an Antelope chain the relayer delivers and on Telos there
is no last leg: a fee there is `INVALID_REQUEST`. A TON `recipient` may be
written in any form — `UQ…`, `EQ…`, `0:…` or `0x` + 64 hex — and the plan
answers it as `0x` + 64 hex, on the basechain only. To NEAR the courier needs
the account's name in the order; where it would not fit 256 bytes, a plan with
a fee is not possible (without one it is, released from the wallet).

A journey swaps in up to two of three places, and the plan answers the way that
delivers the most:

- **at the source**, on an Antelope chain: the user's own transaction swaps on
  Alcor there and sends what it bought to the bridge, in one signature. The
  transfer to the bridge sends the swap's least; what the swap gives above it
  stays with the sender (`leftover`).
- **on Telos**, by `route.alcor`, which sends what it bought on to the
  destination.
- **at the destination**, on an Antelope chain, by `route.alcor` there: the
  crossing (a hop through Telos, or a withdrawal from it) pays out to it with the
  swap memo.

Never on Telos and at the destination both, and nothing swaps on an EVM chain.

```json
{ "possible": true,
  "from": { "chain": "xpr", "symbol": "XPR", "contract": "eosio.token", "amount": "1233", "raw": "12330000", "precision": 4 },
  "to": { "chain": "vaulta", "symbol": "A", "contract": "core.vaulta", "recipient": "bob",
          "expected": "26.6841", "least": "26.5506", "raw": "266841", "precision": 4 },
  "carried": { "symbol": "USDC", "amount": "2.766575" },
  "swaps": [
    { "chain": "xpr", "by": "sender", "input": "1233.0000 XPR", "expected": "2.780409 USDC",
      "least": "2.766575 USDC", "priceImpact": "0.34", "pools": [15, 11708, 11710] },
    { "chain": "vaulta", "by": "route.alcor", "input": "2.766575 USDC", "expected": "26.6841 A",
      "least": "26.5506 A", "priceImpact": "0.46", "pools": [728] } ],
  "priceImpact": "0.80",
  "slippageBps": 50,
  "leftover": { "chain": "xpr", "asset": "0.013834 USDC", "contract": "wrap.alcor" },
  "deadline": 1760301800,
  "memo": "bob|26.5506 A@core.vaulta|1760301800",
  "back": "bob",
  "sign": { "kind": "actions", "chain": "xpr", "actions": [
    { "account": "eosio.token", "name": "transfer", "data": { "from": "erin", "to": "swap.alcor",
      "quantity": "826.1100 XPR", "memo": "swapexactin#15,11708#erin#1.853606 USDC@wrap.alcor#0" } },
    { "account": "eosio.token", "name": "transfer", "data": { "from": "erin", "to": "swap.alcor",
      "quantity": "406.8900 XPR", "memo": "swapexactin#11710#erin#0.912969 USDC@wrap.alcor#0" } },
    { "account": "wrap.alcor", "name": "transfer", "data": { "from": "erin", "to": "bridge.alcor",
      "quantity": "2.766575 USDC",
      "memo": "hop.alcor:12439917377594391589:route.alcor|4057084141687023600:erin|bob|26.5506 A@core.vaulta|1760301800" } } ] },
  "release": "relayer",
  "eta": { "seconds": 195, "parts": [ … ] },
  "follow": "the hop on /v1/hops/<deposit key>: its swap, then delivered" }
```

- `sign` is the one thing the user signs. On an Antelope chain (Telos
  included) `kind: "actions"`: the actions of one transaction, in order, ready
  to sign as they are, each `{ account, name, data }` under the sender's
  active permission — the swap's transfers, then the transfer to the bridge
  (the vault, or on Telos the ledger). A swap into book.alcor on Telos starts
  with `open` (`wrap.alcor`, the token it buys, the sender paying): the book
  pays only an account with that balance row, and `open` does nothing when
  there is one. Sign every action, not only the transfers. From an EVM chain,
  Sui, NEAR or TON `kind: "deposit"`: `chain`, `vault`, what to deposit —
  `token` (an ERC-20, null for the native coin; on TON the jetton master, 64
  zeros for GRAM), `coinType` on Sui, `nearToken` on NEAR — and `telosTo`
  (`route.alcor`, `hop.alcor`), `refundTo` and `memo`, as that chain's deposit
  takes them (see its section above). The amount in the token's own decimals is
  the front end's, as for any deposit.
- `swaps` lists every swap in order; `by: "sender"` is in the user's own
  transaction, `by: "route.alcor"` is the bridge's. `priceImpact` is theirs
  together. `carried` is the bridge's token that crosses.
- `memo` and `back` are those of the bridge's swap: what it must buy, and where
  what arrived goes if it never swaps (on Telos the source chain's sender; at
  the destination the recipient there, as the token that arrived). Both null
  when only the user swaps.
- `to.least` is what the recipient gets at the least; with no swap by the
  bridge it is exact.
- `release`: `courier` with a `courierFee` (EVM, TON, NEAR, Sui: released for
  the fee), `user` on one of those without (released from their wallet),
  `relayer` on an Antelope one, null on Telos. `courierFee` in the answer is that
  fee in whole tokens out (a decimal, `"0.05"`; the parameter is canonical
  units), already taken out of `to.expected` and `to.least`; null for none. `follow` says where to watch it:
  the deposit on `/v1/transfers`, a hop on `/v1/hops/<deposit key>`, or a
  withdrawal from Telos on `/v1/transfers`.

Not possible now is still 200: `{ "possible": false, "reason": "…" }` — no pool
path, under a minimum, over what a crossing takes now, a route closed, the same
token on both ends (see `/v1/routes`), a `recipient` that cannot take the
delivery: an account that does not exist on Telos, the Antelope destination or NEAR
(`… does not exist on WAX: create the account first`), or the bridge's own
account there (its vault, `route.alcor`, `wrap.alcor`), or a swap paying more
than 5% under the exchanges' price (`the swap on Vaulta pays 76.9% under the
exchanges' price: …`; with no exchange price now, `no exchange price now to
check …`). That check covers every swap between two of the bridge's own tokens
the exchanges list (ETH, BNB, POL, WAX, SUI, NEAR, A, XPR, GRAM, the dollars),
priced at the median of six exchanges' book mids; a swap with any other token
goes unchecked. The journey as a whole is checked the same way, whatever
token it passes through: all of the input for what the recipient gets, the
courier's fee aside (`1000.000000 USDC for 13.600000 USDT pays 86.4% under the
exchanges' price`). An amount too large for the pools at that price is
answered with the most that goes now, in the token sent: `at most 545 USDC
goes now: <why the amount asked does not>` — offer it, and plan it again; it
is found within about 3% and kept for a minute per pair.
When no way works, the reason is the one that says most: a way
with a pool path that failed on an amount, a price or a limit; else Alcor's
router failing on a way, 502; only else `no pool path …`. A malformed request is
400; Alcor's router failing on every way is 502 (failing on some, the others are
still answered). The quote
is live: plan again right before signing, and do not reuse a memo past its
deadline.

### `GET /v1/swap/quote`

```
?chain=mainnet &tokenIn=0x… &tokenOut=0x… &amountIn=<raw units> [&slippageBps=50]
```

The swap half of a call to `AlcorRouter`, quoted by KyberSwap for the router as
its caller and recipient. `tokenIn` and `tokenOut` are addresses, the zero
address for the native coin; `tokenOut` must be a token the chain's vault takes
(a route's `token` in `/v1/chains`). 400 for a request that cannot be quoted
(an unknown chain, the router not deployed there, a `tokenOut` the vault does
not take), 502 when the aggregator fails.

```json
{ "chain": "mainnet", "provider": "kyberswap",
  "router": "0x…", "call": "swapAndDeposit", "value": "0",
  "swap": { "tokenIn": "0x6982…", "amountIn": "100000000000000000000000000",
            "swapper": "0x6131B5fae19EA4f9D964eAc0408E4408b66337b5", "data": "0xe21f…",
            "tokenOut": "0xa0b8…", "minOut": "405400000" },
  "expectedOut": "407437802",
  "permit2": { "address": "0x000000000022D473030F116dDEE9F6B43aC78BA3",
               "token": "0x6982…", "amount": "100000000000000000000000000", "spender": "0x…" } }
```

Send `call` on `router` with `swap`, the deposit's `Delivery` and — for
`swapAndDeposit` — a Permit2 `PermitTransferFrom` for `permit2.token` and
`amount`, `spender` the router, signed by the sender (who must have approved
Permit2 for the token once). `swapNativeAndDeposit` takes `value` and no permit.
`minOut` is `expectedOut` less the slippage; below it the transaction reverts,
and nothing moves. The quote is for the head: send it within a block or two.

### `GET /v1/accounts/<name>` and `…/transfers`

```json
{ "account": "alcor",
  "counts": { "provable": 1, "credited": 3, "released": 2 },
  "open": 1, "needsAttention": 0,
  "claimable": [ { "symbol": "ETH", "amount": "1000000", "precision": 8 } ],
  "claims":    [ { "trx_id": "…", "symbol": "ETH", "block": 489…, "at": 1789… } ],
  "transfers": [ … ] }
```

`needsAttention` counts rows with any flag — the badge.

`claimable` is what the bridge is holding for this account right now, read from
the chain. A deposit to a plain account (no code, no memo) is paid to its balance
in the credit itself, and so is a refund, so for a person this is normally empty.
It is not empty for a contract's refund, a solver's balance, or a deposit
credited before 2026-10-14, when deposits were still collected by hand: those
wait here until the owner sends `bridge.alcor::claim`. `claims` is what they
have already picked up.

### `GET /v1/volume`

How much crossed and how many people crossed it, per asset and direction:
for a stats page, and for the operator choosing limits. `?days=` (1–366,
default 30) sets how many days `daily` covers.

```json
{
  "asOf": 1790856000,
  "windows": {
    "24h": {
      "since": 1790769600,
      "days": 1,
      "people": {
        "deposit":    { "accounts": 1, "addresses": 1 },
        "withdrawal": { "accounts": 1, "addresses": 1 },
        "all":        { "accounts": 1, "addresses": 1 }
      },
      "assets": [
        {
          "direction": "withdrawal", "chain": "wax", "symbol": "WAX", "token": "…",
          "count": 2, "amount": "1500000000", "amountHuman": "15 WAX",
          "accounts": 1, "addresses": 1,
          "perDay": "1500000000", "perDayHuman": "15 WAX",
          "peakDay": { "day": "2026-09-30", "amount": "1500000000", "amountHuman": "15 WAX" }
        }
      ]
    },
    "7d": { "…": "…" }, "30d": { "…": "…" }, "all": { "…": "…" }
  },
  "daily": [
    { "day": "2026-09-30", "direction": "deposit", "chain": "mainnet", "symbol": "USDC",
      "count": 2, "amount": "105000000", "amountHuman": "105 USDC", "accounts": 1, "addresses": 1 }
  ]
}
```

- A deposit counts once it is booked on Telos, a withdrawal once it is burned,
  except one that was rolled back (`expired`, `refunded`): that never left.
  Both are dated by when they started (`src_time`), days in UTC.
- `accounts` are distinct Telos accounts; `addresses` distinct far-side ones —
  an Ethereum address, a WAX account. `people.all` counts each once across
  every asset and both directions, so it is not the sum of the rows.
- `amount` is canonical units, like a transfer's; amounts are never added
  across tokens.
- `perDay` is the window's amount over its days; for `all`, the days since the
  first crossing. `peakDay` is the busiest UTC day inside the window.
- `daily` has a row per day, direction and asset that saw a crossing, oldest
  first. A quiet day has no rows.

`/v1/volume` counts rows, so a hop counts twice: once arriving on Telos and
once leaving it. For a public page, use `/v1/activity`.

### `GET /v1/activity`

```
?limit= &cursor= &chain= &asset= &state= &party= &role=
```

Every transfer, newest first, as the person who sent it sees it: **one item
per transfer**. A hop (Ethereum → Telos → WAX) is one item keyed by its
deposit, the same key `/v1/hops/<key>` takes; a direct crossing is one item
keyed by its row, as in `/v1/transfers/<key>`. A hop's legs and the withdrawal
that sends a refused deposit back are never items of their own.

- `limit` 1–100, default 25. `cursor` is the previous page's, opaque; `null`
  when there is no more.
- `chain` matches either end (`wax`, `telos`, `mainnet`, `bsc`, `polygon`).
  Telos in the middle of a hop is not an end.
- `asset` a symbol, `USDC`. `state` one of the four below.
- `party` the start of an EVM address or an Antelope account, as the sender
  or the recipient; case does not matter. `4uba` finds `4ubaw.wam`, `0xd2da`
  finds every address beginning so; a whole name is its own prefix. A whole
  TON address in any of its forms (`UQ…`, `EQ…`, `0:…`) is found as the bridge
  spells it, `0x` and 64 hex digits.
- `role` where `party` is: `recipient` only what was delivered to it, `sender`
  only what it sent; unset, either.

`amount` is what crossed; `sent` what the sender sent, the number to show
them. They differ only through a courier deposit address: it forwards less its
fee for the gas (and on TON the address pays its storage and its own gas out of
its TON, and keeps 0.01 TON for rent), so 6 USDC sent is `"sent": "6"`, `"amount": "5.99412"`. A transfer that pays
for a swap carries `swap`: the token it buys from the start, what it bought
once it swapped, where the order is and how it ended —
`"swap": { "symbol": "GRAM", "contract": "wrap.alcor", "amount": "133.955", "chain": "telos", "outcome": "swapped" }`
(`amount` null while open and when it gave the token back; `outcome` null while
open, else the order's status, as `/v1/transfers/<key>` `swap.status` spells it).

```json
{ "items": [
  { "key": "d:1181148696416462999:28", "kind": "hop",
    "from": { "chain": "wax", "address": "zr1ko.c.wam" },
    "to":   { "chain": "mainnet", "recipient": "0xee06…20d2" },
    "asset": { "symbol": "ETH", "precision": 8 }, "amount": "0.00206223",
    "state": "action_needed", "waitingOn": "user",
    "stage": "Ready to claim on Ethereum",
    "percent": 50, "exact": true, "etaAt": null,
    "startedAt": 1791210219, "finishedAt": null,
    "srcTx": "a8ae…b191", "dstTx": null } ],
  "cursor": "MTc5MTIxMDIxOXxk…" }
```

| `state` | meaning |
|---|---|
| `delivered` | at the recipient: `credited`, `forwarded`, `released`; a hop `delivered` |
| `action_needed` | the next step is the user's (`waitingOn: "user"`): a withdrawal with no delivery fee to release on an EVM chain, TON, NEAR or Sui |
| `returned` | not delivered, sent back: `bounced`, `expired`, `refunded`; a hop `bounced` or `returned` |
| `in_progress` | everything else, the bridge's move — a hop `returning` included |

`stuck: true` marks an `in_progress` item that has stopped until someone acts:
held for review, over a route's cap, withdrawals paused, the courier out of
gas, a way back that failed too — or a deposit kept at its deposit address ten
minutes or more by anything but being under the route's minimum. Absent while
it moves. `?attention=1` lists only what waits on someone: `action_needed` or
`stuck`; a stuck deposit at a deposit address is in the feed without `party`.

- `stage` says what is happening now, a sentence to show ("7 of 12
  confirmations on Ethereum"); `percent` is 0–100 for a bar; `exact` is true
  when counted from the chain (confirmations) and false when estimated from
  measured timings (finality, producers confirming) — an estimate moves in
  steps of five. `etaAt` is the unix second the bridge's own part should be
  done: count down to it; in the past means running late, "any moment"; null
  when finished or waiting on the user.
- `amount` is a decimal string in `asset.precision`, never a float. `asset`
  and `amount` are `null` for a token this build has no listing for.
- `from.address` is who sent it: an EVM address or an account. For a
  withdrawal from Telos it is the Telos account.
- `finishedAt`/`dstTx`: when and in which transaction it was paid out where it
  ended. For a `returned` one, the transaction that gave it back where known:
  a refunded withdrawal has `dstTx` (the refund) and no `finishedAt`, which is
  not recorded.
- `rev` says which telling of the transfer this is: the id of the last event
  about it (`/v1/stream`), 0 when none is kept; an event's own `transfer.rev`
  is its `id`. A feed page is up to 15 s old, an event is now: of two copies
  of one transfer, keep the one with the higher `rev`.
- `to` of a hop the bridge refused before it opened can be `null` both ways,
  when its memo did not name a destination.
- A transfer paid to Alcor's account factory on its last chain (`ac` on Telos,
  `al` on WAX, `ac.alcor` on XPR) carries `"signup": { "account", "factory" }`,
  and `to.recipient` is the account the factory's request names — text or
  digits-only memo. `/v1/transfers/<key>` and `/v1/hops/<key>` carry the same
  `signup` (null on any other transfer). `account` is null where the request was not seen (a
  withdrawal from Telos: its memo is not kept); `to.recipient` is then the
  factory. A deposit `forwarded` to any other contract (the exchange `alcor`)
  is `delivered`, with that contract as `to.recipient`.
- A transfer paid out to bridgeroute on its last chain (a swap at the far end,
  `<domain>:route.alcor` in a hop memo) has as `to.recipient` the account the
  order delivers to — before the order opens, the one the far memo names — and
  `swap` with that chain: the order is over there, not on Telos. `party` finds
  it by that account.
- A swap on the way — a deposit to bridgeroute (`route.alcor`), from a deposit
  address or a planned swap — is one transfer from the chain it was sent on to
  where the token bought goes, `in_progress` through every step: it is not
  `delivered` on reaching Telos, where it only waits for its swap. It carries
  `steps`, in order, each `{ step, state, chain, tx, at, stage, etaAt, exact }`:

  | `step` | | also |
  |---|---|---|
  | `in` | into Telos; `tx` the deposit, `at` when it was credited | |
  | `swap` | the order on Telos; `tx` and `at` its ending | `input`, `least`, `paid` (`[{ to, asset }]`) |
  | `out` | on to the last chain; `tx` and `at` the payout | `amount` (what reaches the recipient, the courier's fee out), `fee` |
  | `back` | instead of `out`, when the order gave the token back unswapped | the same |

  `state` is `done`, `now`, `next` or `failed`; `stage`, `etaAt` and `exact`
  are the step under way's, null on the others. A step moving is an event on
  `/v1/stream` like any other (its ETA alone is not).

Shared for 15 seconds (`cache-control: public, max-age=15`).

### `GET /v1/activity/<key>`

One transfer, as `/v1/activity` lists it, by **any** of its keys: a direct
crossing's key, a hop's deposit key or any of its legs' (`w:<id>`), the
withdrawal that sent a refused deposit back, a rollback's `v:<id>`. The item is
keyed by the transfer whichever key was asked — `/v1/activity/w:118` answers
`"key": "d:1:42"` for the hop that leg belongs to. Read now, not from the shared
feed. `404` with `NOT_FOUND` for a key the indexer has not seen (yet).

Or by **any** of its transactions, on any chain it touched — what a person has
from their wallet or an explorer. Anything that is not a key (`d:`, `w:`, `v:`,
`a:`) is taken for one:

- the transaction that sent it, that paid it out, or that reissued a rolled-back
  withdrawal — of the transfer or of any of its legs, so a hop's leg on WAX
  answers the whole journey, keyed by its deposit;
- on TON, the sender's wallet's transaction as well as the vault's;
- the hop contract's on Telos that opened a leg, and the one that ended a swap
  order, for the transfer the order was paid out of.

A hash is matched the way each chain writes it. Hex in any case, with or
without `0x` — EVM, Antelope, and TON as explorers show it. TON's base64 as
toncenter writes it, URL-safe or unpadded too. Base58 (Sui, NEAR, Solana) is
matched exactly as written: case is part of it.

One transaction can touch several transfers: one on Telos can open several
withdrawals. Those that fold into one transfer answer it. Otherwise the answer
is the transfer the transaction started — sent it, or opened one of its legs —
before one it only paid out or refunded; then the one sent first; then by key.
The same transaction always answers the same transfer.

`?with=transfer` adds what the item is made of, for a page that draws a
transfer whole from a link: `transfer`, its row as `/v1/transfers/<key>` gives
it, and `journey`, as `/v1/hops/<key>` gives it for one that goes through the
hop contract (otherwise `null`). One question instead of three asked one after
the other. A deposit still at a courier deposit address (`a:…`) is no transfer
yet: both `null`.

### `GET /v1/stream`

```
?key=<key> [&key=<key>…]     some transfers, by any of their keys or transactions (up to 50)
?party=<address or account>  every transfer with any of them at either end, exactly, any case
                             (a TON address in any form); repeat for a person's wallets on
                             several chains (up to 10); &role=sender|recipient for one end only
(none)                       every transfer: the public feed
```

The transfers asked for, then each change to them as the bridge sees it, over
[server-sent events](https://developer.mozilla.org/docs/Web/API/Server-sent_events).
A page needs two handlers and keeps no bookkeeping of its own:

```js
const url = 'https://telos.alcor.exchange/api/bridge/v1/stream?party=' + encodeURIComponent(account);
const stream = new EventSource(url);

// The list as it stands. On opening, and whenever a replay would not be whole.
stream.addEventListener('snapshot', (e) => {
  const { transfers } = JSON.parse(e.data);
  setList(transfers);                       // replace
});

// One change. Put it in the list by its key; tell the user when it matters.
stream.addEventListener('transfer', (e) => {
  const { change, transfer, previous } = JSON.parse(e.data);
  upsert(transfer);                         // by transfer.key
  if (change !== 'progress') notify(change, transfer);
});
```

`transfer` is a transfer exactly as `/v1/activity/<key>` shows it. `change`
says what happened, in one word:

| `change` | |
|---|---|
| `new` | the bridge has just seen it — a deposit's log, a burn on Telos |
| `action_needed` | the next step became the user's: a release to sign on an EVM chain, TON, NEAR or Sui |
| `delivered` | at the recipient |
| `returned` | given back, or on its way back |
| `progress` | anything else: a confirmation, a stage, a transaction, back in the bridge's hands |

`previous` is `{ state, stage }` as it was, null for `new`. A write that changes
nothing a person sees — the indexer reading a chain again — sends nothing.

**Drops are the server's problem.** Every message has an `id`. `EventSource`
reconnects by itself and sends the last one it had (`Last-Event-ID`); the events
since are sent again, in order, and the page never notices. Away longer than
events are kept (30 days) or for more than 500 of them, a fresh `snapshot`
comes instead — the same handler. A client reconnecting by hand passes
`?after=<id>`.

- A `key` not seen yet (a deposit just sent) is told as `new` when it is. Any
  key of a transfer works: a hop's leg, the `v:` of a rollback.
- A `key` can be a transaction, as `/v1/activity/<key>` takes it. One the
  indexer knows opens on its transfer, then follows it by the transfer's key.
  One not seen yet — a deposit just sent — is told as soon as a transfer shows
  it as its `srcTx` or `dstTx`; any other transaction of it, once the stream is
  opened again.
- A snapshot of parties or of everything holds the newest 50.
- A comment line (`: ping`) every 20 seconds keeps proxies from closing it.
- Nothing here is faster than the indexer: a deposit appears when its chain is
  scanned, as on a poll. What goes away is the poll's own delay.
- Up to 200 streams from one address; more is `429` with `RATE_LIMITED`.
- Progress that moves with the clock is sent too: each confirmation ("7 of
  12" → "8 of 12"), each five-percent step of an estimate, a hold lifting —
  as `progress`, at most one every few seconds per transfer. A later `etaAt`
  alone is not a change. The bar and the countdown need nothing else.

### `GET /v1/events`

```
?key= &party= &change= &after= &limit=     (limit 1–100, default 10)
```

The same events, listed, oldest first: without `after` the newest `limit` (a
notification panel), with it the ones after (polling instead of streaming —
pass back `last` each time). `change` is repeatable: only those — a bell asks
for `new`, `action_needed`, `delivered`, `returned` and leaves out the
`progress` ticks. Kept 30 days.

```json
{ "events": [
  { "id": 4182, "at": 1791210300, "change": "delivered",
    "transfer": { "key": "d:1:42", "kind": "hop", "state": "delivered", "stage": "Arrived on WAX", … },
    "previous": { "state": "in_progress", "stage": "on its way to WAX" } } ],
  "last": 4182 }
```

### `GET /v1/activity/summary`

```
?period=24h|7d|30d|all     (default all)
```

The same transfers as `/v1/activity`, counted and summed. A hop counts once.

```json
{ "period": "all", "since": null,
  "transfers": 103, "wallets": 18,
  "byState": { "in_progress": 0, "action_needed": 1, "delivered": 102, "returned": 0 },
  "duration": { "median": 120, "p90": 279 },
  "assets": [ { "symbol": "USDT", "precision": 6, "transfers": 15,
                "toAntelope": "53425.906", "fromAntelope": "791.502943", "net": "52634.403057" } ],
  "routes": [ { "from": "mainnet", "to": "wax", "transfers": 32,
                "duration": { "median": 259, "p90": 279 },
                "amounts": [ { "symbol": "USDT", "amount": "53425.906" } ] } ],
  "daily": [ { "day": "2026-10-07", "transfers": 17,
               "amounts": [ { "symbol": "BNB", "amount": "0.71305868" } ] } ] }
```

- `since` is the window's start, `null` for `all`. A transfer belongs to the
  window it started in.
- `wallets` distinct senders (`from.address`).
- `duration` seconds from start to payout, `delivered` only, nearest-rank
  median and 90th percentile; `null` when nothing was delivered in the window.
- Sums are per symbol, decimal strings, never added across symbols. No USD:
  price them yourself. A `returned` transfer counts in `transfers` and adds
  nothing to any sum — the money went back.
- `toAntelope` came from an outside chain (EVM, Sui, NEAR, TON) into an Antelope
  one (Telos, WAX, XPR, Vaulta); `fromAntelope` went the other way; `net` is
  the difference, and matches `/v1/reserves` while nothing is in flight. A
  transfer between two Antelope chains (Telos → WAX) or two outside ones moves
  neither, and counts only in `transfers`.
- `routes` by the two ends, Telos in the middle of a hop left out, busiest
  first. `daily` has every UTC day of the window, empty ones included, oldest
  first; for `all`, from the first transfer.

Shared for 30 seconds.

### `GET /v1/reserves`

What is bridged now, read from the chains: the wrapped supply on Telos beside
what backs it on each chain. Unlike `net`, which adds up flows, these are
balances.

```json
{ "asOf": 1791413000,
  "assets": [
    { "symbol": "ETH", "precision": 8,
      "issued": "0.39656382",
      "locked": [ { "chain": "mainnet", "amount": "0.39862605", "read": "vault" } ],
      "lockedTotal": "0.39862605",
      "mirrored": [ { "chain": "wax", "amount": "0.39636382" } ] } ] }
```

- `issued` the `wrap.alcor` supply on Telos; `null` if it could not be read.
- `locked` lists every chain with a backing route for the asset, read or not:
  - `read: "vault"` — the vault's own balance, read on its chain;
  - `read: "ledger"` — Telos's record of it: every Antelope backing route (WAX,
    XPR, Vaulta), whose vault is not read here;
  - `read: "failed"` — the vault did not answer: `amount` is `null` and `error`
    says why. Unknown, not zero.
- `lockedTotal` is the sum of `locked`, and `null` while any entry is
  `failed`, so a partial sum is never taken for the whole. When present it is
  above `issued` by what is in flight: a withdrawal burned on Telos and not yet
  released still sits in its vault.
- `mirrored` is the part of `issued` out on WAX, XPR or Vaulta as a mirror
  token — inside `issued`, not on top of it.

```json
{ "symbol": "USDC", "precision": 6, "issued": "6065.930894",
  "locked": [ { "chain": "mainnet", "amount": null, "read": "failed", "error": "fetch failed" },
              { "chain": "bsc", "amount": "119.5", "read": "vault" },
              { "chain": "polygon", "amount": "351.089", "read": "vault" } ],
  "lockedTotal": null, "mirrored": [ … ] }
```

Shared for a minute when everything was read; a few seconds, and not
cacheable over HTTP, when something was not.

### `GET /v1/liquidity`

Where liquidity is missing. The bridge brings tokens to every chain Alcor
trades on — Telos, WAX, XPR Network, Vaulta — and they are swapped there, on
Alcor's pools and order book. Volume starts with liquidity: this is where
adding a pool position or quoting the order book meets flow that is already
there. For liquidity providers, market makers and their agents.

For every bridged token on each of those chains, against `USDC@wrap.alcor`:

- **`sell` / `buy`** — what swapping $100, $1,000 and $10,000 costs now, in
  basis points against the exchanges' price. Quoted by the same router
  route.alcor executes, so it is what a swap would really get. The pools and
  order-book markets the route went through are listed: that is where depth
  is, or is missing.
- **`flow`** — what the bridge carried of that token to (`inUsd`) and from
  (`outUsd`) the chain in the last 30 days. On Telos only what started or
  ended there: every crossing passes Telos, and a deposit a hop carries on to
  another chain swaps nothing on the way. What route.alcor bought on Telos
  and sent on does count.
- **`waited`** — swap orders on the chain that gave up: no route paid their
  least before the deadline. Demand that was there and was not met.

```json
{ "asOf": 1797012000,
  "quote": { "contract": "wrap.alcor", "symbol": "USDC", "precision": 6 },
  "sizesUsd": [100, 1000, 10000],
  "gapRule": { "sizeUsd": 1000, "costBps": 100 },
  "how": { "pool": "https://docs.alcor.exchange/alcor-swap/providing-liquidity", "…": "…" },
  "unread": 0,
  "gaps": [
    { "chain": "xpr", "token": { "contract": "wrap.alcor", "symbol": "SOL", "precision": 8 },
      "priceUsd": 56.7,
      "sell": [ { "usd": 100, "costBps": 257, "pools": [12039], "markets": [6] },
                { "usd": 1000, "costBps": null, "pools": [], "markets": [] }, … ],
      "buy": [ … ],
      "flow": { "days": 30, "inUsd": 4200, "outUsd": 900, "crossings": 31 },
      "waited": { "days": 30, "orders": 2 },
      "gap": true, "lostUsd": 4245 } ],
  "markets": [ … ] }
```

- `gap` — flow or a waited order was seen, and a $1,000 swap either way costs
  over 1% or has no route. `gaps` lists them, the largest `lostUsd` first.
- `lostUsd` — an estimate to rank by: what came in at the cost of selling
  $1,000, plus what went out at the cost of buying $1,000. No route counts as
  all of it.
- `costBps: null` — no route at that size. With `unread: true` beside it, the
  router did not answer this time: not measured, and never a gap.
- A token the exchanges do not price (`priceUsd: null`) is listed with a
  `note` and nothing measured: there is no price to measure a swap against.

How to add liquidity: a position in a `swap.alcor` pool against
`USDC@wrap.alcor` (`how.pool`, `how.poolContract`), or orders in the
`book.alcor` market of the pair (`how.orderBook`; no market yet —
`how.openMarket`). Tokens reach any of these chains over the bridge.

Remade every ten minutes; while the next one is made, the last is answered.

### `GET /v1/proofs/<key>`

Arguments ready to send. `404` while nothing is stored yet, with the transfer's
status in the body so you can say *why*.

#### Release on WAX, XPR and Vaulta

Our relayers release these within a minute or two, and nothing is stored for
them: the indexer builds the same transaction on request, so anyone can push
it without the relayer — the recipient, or anyone paying for them.
`?payer=<account>` names who signs and pays (`prove`, `submitroot`, `release`
and `expire` all take the payer as an argument); the recipient by default.

```json
{
  "key": "w:4428", "direction": "withdrawal", "chain": "wax", "burnBlock": 504830863,
  "status": "provable", "deadline": 1798049116, "rootBlock": 504830864, "settled": false,
  "vault": "bridge.alcor", "lightClient": "tls.lc.alcor", "payer": "nullified.gm", "action": "release",
  "ready": true,
  "note": "proves Telos block 504830864, whose root holds the burn, then releases against it — one transaction",
  "actions": [
    { "account": "tls.lc.alcor", "name": "prove", "authorization": [{ "actor": "nullified.gm", "permission": "active" }],
      "data": { "payer": "nullified.gm", "headers": ["…"], "sigs": [{ "index": 140, "sig": "SIG_K1_…" }] } },
    { "account": "bridge.alcor", "name": "release", "authorization": [{ "actor": "nullified.gm", "permission": "active" }],
      "data": { "payer": "nullified.gm", "root_block": 504830864, "leaf": { … }, "tree_branch": […], "data": "…",
                "recv_sequence": "…", "witness": "…", "action_branch": […] } }
  ]
}
```

Push `actions` as they stand, in one transaction. On Vaulta the first action
is `submitroot` (a root certified by Telos's finalizers) instead of `prove`
(a header chain signed by its producers). A light client that already holds
the root gets the release alone. Past `deadline` (by the far chain's clock)
`action` is `expire`: the vault retires it unpaid and Telos refunds the burn.

`ready: false`: the light client is behind Telos — on WAX and XPR a change of
producers it never proved (they rotate about twice a day), on Vaulta a
finalizer handover — and `actions` is the step that moves it on. Push it, then
ask again; each answer is the next step, then the release. `settled: true`:
paid or expired already, nothing to push. `404 PROOF_NOT_READY`: the burn is
not final on Telos yet, or this indexer's finality tree has not reached it
(seconds). The answer is the same for fifteen seconds; at most three are built
at once (`429 RATE_LIMITED` past that). The burn must be within Telos
state-history (30 days on our node).

For a withdrawal to Sui the body has a `sui` object instead of `hard`/`light`:

```json
{
  "chain": "sui",
  "sui": {
    "package": "0x…", "telosClient": "0x…", "vault": "0x…", "coinType": "0x…::sui::SUI",
    "signingGeneration": 197, "seatedGeneration": 190, "catchUp": null, "unavailable": null,
    "calls": {
      "submitRoot": { "target": "0x…::telos_client::submit_claimed_root_entry", "typeArguments": [], "arguments": [{ "object": "0x…" }, { "type": "u32", "value": 1 }, …] },
      "release":    { "target": "0x…::vault::release_entry", "typeArguments": ["0x…::sui::SUI"], "arguments": [{ "object": "0x…" }, …, { "object": "0x6" }] },
      "expire":     { "target": "0x…::vault::expire_entry", "typeArguments": [], "arguments": […] }
    }
  }
}
```

Each argument is `{ "object": id }` (pass it as an object) or
`{ "type": "u32" | "u64" | "vector<u8>" | "vector<bool>" | "vector<vector<u8>>", "value": … }`
(a pure value of that Move type; byte vectors are `0x` hex). Put `submitRoot`
and `release` (or `expire` past `deadline`) in one programmable transaction.

The Sui client may lag Telos (`seatedGeneration` below `signingGeneration`)
and still take the certificate: it counts the signers' seats of the generation
it holds and needs only to know every signer key. Then `catchUp` is `null` and
nothing is walked — a lag alone is never a reason to. `catchUp` is set only
when the certificate would be refused as the client stands: it is the URL of
exactly the handovers to walk first, the fewest (`/v1/handovers?generations=…`,
each `suiCalls`), usually one. Walk them, then ask again. `unavailable` set: no
walk makes the certificate verify (the owner's policy repair is needed, or the
indexer could not tell); send nothing.

For a withdrawal to NEAR the body has a `near` object: the function calls the
wallet sends to the vault, in order.

```json
{
  "chain": "near",
  "near": {
    "network": "mainnet",
    "vault": "alcor-bridge.near",
    "token": "NEAR",
    "recipient": "alice.near",
    "recipientAddress": "<sha256 of the recipient's account id, hex>",
    "signingGeneration": 231, "seatedGeneration": 201, "walk": [],
    "unknownSigners": [],
    "rootTrusted": false,
    "root": { "mroot": "0x…", "asOf": 512345678, "moved": false, "source": "frozen" },
    "action": "release",
    "calls": [
      { "contract": "alcor-bridge.near", "method": "register_key", "args": { "key": "<base64>", "pop": "<base64>" },
        "deposit": "10000000000000000000000", "gas": "100000000000000" },
      { "contract": "alcor-bridge.near", "method": "submit_root", "args": { "finality": { … }, "claimed": { … }, "bits": "…", "signature": "…", "policy_keys": […],
        "pending_policy": null, "pending_bits": null, "pending_signature": null }, "deposit": "…", "gas": "…" },
      { "contract": "alcor-bridge.near", "method": "release", "args": { "proof": { … }, "token": "NEAR", "recipient": "alice.near" },
        "deposit": "…", "gas": "…" }
    ]
  }
}
```

- Each call is a `FunctionCall` as near-api-js and the wallet selector take it:
  `args` JSON (byte strings base64), `deposit` in yoctoNEAR (0.01 NEAR, 0.05
  for `install_policy`: the storage the call adds, the rest refunded), `gas`
  in gas units (100 Tgas, the unused part refunded; the sender must hold it at
  the top gas price first, ~0.1 NEAR). Send them in this order, as separate
  transactions. Nothing else is ever in the list: a sender may refuse any
  other method (the courier does).
- The vault's client may lag Telos (`seatedGeneration` below
  `signingGeneration`) and still take the certificate while the signers' seats
  of the generation it holds reach its threshold; then nothing is walked. When
  they do not, `calls` start with the walk (`walk`: the generations installed,
  oldest first): `submit_root` and `install_policy` of the newest stored
  handover the held seats still carry, as often as it takes — usually once,
  whatever the lag.
- `register_key` comes once per signer key the vault's client does not know
  yet, with its proof of possession from Telos's `regfinkey` history (read only
  then); anyone may send it. `submit_root` is left out when the root is already
  trusted, and then so is everything before `release`.
- `root` is the root the calls settle against: the frozen one, or a newer one
  the proof was moved onto (`moved`, `source` `handover` or `withdrawal`) when
  the vault no longer takes the frozen certificate (`indexer/src/savanna/root.ts`).
- When no sequence the vault would take can be built, `unavailable` says why
  and `calls` is empty: a newer root must be submitted first, or the owner's
  `set_policy` repairs the client. `unknownSigners` then lists signer key ids
  no policy and no history holds.
- The last call is `release` before `deadline`, `expire` after it (`action`).
- `recipient` is filled when the burn's memo names the account (a
  withdrawal's `…:0:<account id>`, a hop's `…|<way back>|<account id>`, as
  `/v1/swap/plan` and `/v1/routes` write them) or the vault's own logs named it
  (it deposited, it was a refund address, it was paid before) or an earlier
  withdrawal's memo did — so a hop's leg sent again by `recover`, which carries
  no memo, still names it; then anyone may release it for the owner. Otherwise it is `null`: the wallet puts in its own
  account id, whose sha256 must equal `recipientAddress` — the vault checks.
For a withdrawal to TON the body has a `ton` object: the messages a wallet
sends, as TON Connect takes them.

```json
{
  "chain": "ton",
  "ton": {
    "network": "mainnet", "vault": "0:…", "token": "0x<64 hex>", "jettonWallet": "0:…",
    "recipient": "0:<64 hex>",
    "signingGeneration": 231, "seatedGeneration": 231, "catchUp": null,
    "unknownSigners": [], "rootTrusted": false,
    "root": { "mroot": "0x…", "asOf": 512345678, "moved": false, "source": "frozen" },
    "action": "release",
    "messages": [ { "address": "0:…", "amount": "50000000", "payload": "<base64 BoC>" }, … ]
  }
}
```

- `messages`: `SubmitRoot` unless the root is trusted, then `Release` (or
  `Expire` past `deadline`, `action`) — at most two, sent in one TON Connect
  request as they are. Ask for them right before sending: the root they settle
  against may change (`root`, as for NEAR).
- The vault's client may lag Telos (`seatedGeneration` below
  `signingGeneration`) and still take the certificate while the signers' seats
  of the generation it holds reach its threshold — usually for weeks, as
  finalizers rotate a few at a time. Then `catchUp` is `null`, `messages` are
  all there is to send, and nothing is walked: a lag alone is never a reason
  to.
- `catchUp` set — only when the vault would refuse the certificate as it
  stands: no `messages`, `unavailable` says so, and `catchUp` is the URL of
  exactly the handovers to walk first, the fewest (`/v1/handovers?generations=…`
  → `tonMessages`, usually one step). Send those, then ask again.
- `unavailable` set without `catchUp`: nothing to send now ("waiting for a
  newer Telos certificate"); ask again later.
- `token` is the jetton master (64 zeros for GRAM), `jettonWallet` the vault's
  wallet of it.

### `GET /v1/handovers?after=<generation>[&limit=50]` · `GET /v1/handovers?generations=<g>,<g>…`

Telos's finalizer-policy handovers, oldest first, as the indexer stored them
when they happened: `{ generation, block, carrierBlock, previousGeneration,
submitRoot }`. Installing one moves a light client straight to its generation:
the root (`submitRoot`), then its policy (`submitRoot.pending.policy`). A
client is walked only when a certificate it needs no longer verifies on it,
and then over the fewest: a proof's `catchUp` is this endpoint with
`generations=` (up to 20) naming exactly those. `after=` lists every stored
one; a generation whose handover could not be built is missing.

On an instance with Sui each also has `suiCalls`: the two Move calls
(`submit_claimed_root_entry`, `install_policy`) in the same shape as above. Anyone may
send them; the first withdrawal after a quiet spell usually does.

On an instance with NEAR each also has `nearCalls`: `submit_root` and
`install_policy` (`{"packed": "<base64 policy>"}`) on the vault, in the call
shape of `/v1/proofs` above. With TON, `tonMessages`: the vault's messages for
that step, as TON Connect takes them. `limit` is at most 100.

---

### Deposit addresses and fees: the courier

Served by the courier, beside the indexer under the same base URL (and at
`/api/courier/…`). Same error shape; the courier adds `RATE_LIMITED`. How to use
them: [Deposit addresses](#deposit-addresses-deposits-from-other-chains-no-wallet).

| | |
|---|---|
| `POST /v1/deposit-addresses` | `{ "chain", "to"[, "memo"] }` or `{ "chain", "to", "token"[, "refund"[, "from"]] }` → the deposit address for that destination, registered for watching; the same request always answers the same |
| `POST /v1/deposit-addresses/forward` | `{ "address", "on"[, the destination as above] }` → money is at the address: read now, and forwarded at once when it is enough (`accepted`). For an address you computed and watch yourself, send its destination; to Solana and Tron, ask for the address first. Call within 6 hours of the deposit |
| `GET /v1/deposit-addresses/<address>` | its destination, `pending`, `held` and its last `forwards`; by any of its addresses |
| `GET /v1/deposit-addresses/<address>/estimate?chain=&token=&amount=` | an address that swaps: what one deposit should come to now — `receive.expected`, `receive.least`, `fees`; `possible` false with `reason` where it would wait ([The rate](#the-rate)) |
| `GET /v1/swap-estimate?chain=&token=&amount=&to=&buys=` | the same estimate before any address is registered: a swap into `buys` for chain `to`, without `address` and `receive.to` ([The rate](#the-rate)) |
| `GET /v1/fees` | per network and token: `deposit` (a forward's gas, raw units, before the 1% cap), `forwardsFrom`, and `withdrawal` (the fee for a delivered withdrawal, canonical units: the `<fee>` in `<chainId>:<address>:<fee>`); `ton`, `near`, `sui` the same for their chains |

## Sending the transaction

### A withdrawal, on Ethereum

```json
{
  "key": "w:1", "track": "hard", "burnBlock": 488926666,
  "vault": "0x…",
  "hard": {
    "gas": "~1.05M",
    "submitRootTo": "0x…",
    "releaseTo":    "0x…",
    "submitRoot": { "finality": { … }, "claimed": { … }, "bits": "0x…", "signature": "0x…",
                    "policyKeys": ["0x…"],
                    "pending": { "policy": "0x", "bits": "0x", "signature": "0x" } },
    "release": { "id": "1", "domain": "1", "token": "0x…", … }
  },
  "lightUnavailable": "leaves for block 488926666 are outside the retained window"
}
```

When `track` is `light` there is a `light` object instead, holding `releaseTo`
and a `release` — its root is already trusted, so there is nothing to submit
first.

Both contract addresses travel with the proof. Do not hardcode them: they have
been redeployed more than once, and the indexer reads which pair is live from
the vault itself.

`vault` is the vault the withdrawal was burned for. It is signed into `wdlog`,
and `AlcorWithdrawals` rebuilds the digest with its own vault, so only that
vault's releaser accepts the proof. It is not a field of `release`. When it is
not the chain's current vault, the response carries a `warning` saying so; when
the withdrawal names a chain this build does not know at all, `chain` is null
and the `warning` says that instead.

The field order of these objects is the Solidity struct order, so they can be
passed straight through:

```ts
// track === 'light'  →  one transaction
await writeContract({ address: p.light.releaseTo, abi: withdrawalsAbi,
                      functionName: 'release', args: [p.light.release] })

// track === 'hard'   →  also one: the root is submitted inside it, if needed
const s = p.hard.submitRoot
await writeContract({ address: p.hard.releaseTo, abi: withdrawalsAbi,
                      functionName: 'submitAndRelease',
                      args: [s.finality, s.claimed, s.bits, s.signature, s.policyKeys, s.pending, p.hard.release] })
```

`finality` is the block the certificate signs and `claimed` the block it claims,
both in the same shape; the root that becomes trusted is `claimed.finalityMroot`,
the one `release` folds to.

`pending` is the second half of the certificate when the root comes from a
finalizer-policy transition block, and three empty `0x` values otherwise. Pass it
through either way: the contract refuses a transition root without it, and any
other root with it.

One transaction on both tracks. Sending `submitRoot` and `release` separately
still works, but the second one then races the node: a load-balanced RPC can
answer the `release` simulation from a node that has not seen the root yet, and
it reverts with `UntrustedRoot`.

Past the deadline the call is `expire` instead of `release` — same argument, same
struct. `/v1/pending` says which in `action`; the proof body is identical.

### Starting a withdrawal, on Telos

Two ways in, one withdrawal out of both:

```
wrap.alcor::transfer    from, "bridge.alcor", "1.000000 USDT",
                        "<chainId>:<address>[:<fee>[:<memo>]]"

wrap.alcor::withdraw    owner, "1.000000 USDT", <chainId>, "<address hex>",
                        "0.010000 USDT", "<memo hex>"
```

The transfer is what any wallet or exchange can send; its fee is a number of
canonical units in text, and everything after a third colon is the memo for the
far side — within the 256 bytes a transfer memo has. It is the only way a
withdrawal to a spoke (a mirror on WAX) carries one. `withdraw` burns the
owner's tokens and hands the bridge the same fields plus a **memo of up to 1024
bytes**, arbitrary data for whoever receives on the far side; a spoke refuses it.

**`fee`** is part of the amount and paid to whoever sends `release`; the
recipient gets `amount − fee`. Zero, the default, means the recipient delivers
it themselves.

The amount may not exceed the route's `max_withdrawal` (the `routes` table): the
vault lets only so much out per day, and a larger withdrawal could never be
paid. The zero address is refused as a recipient.

**`memo`** is signed into `wdlog` with the amount and the recipient, so it is
proved on the far side like they are: `release` takes it in the proof and
`AlcorWithdrawals` emits it in `Released(id, token, to, amount, memo)`. Empty
for a transfer.

A withdrawal whose owner is the bridge itself is a deposit sent back
(`bounce`). It has no fee, and its memo is `refund:<chainId>:<nonce>`, naming
the deposit — so a contract that deposited on someone's behalf can tell whose
tokens came back.

### A deposit or a refund, on Telos

Two proofs exist for a deposit and the response carries whichever apply. They
claim different things: the fast one says the committee saw the block and `K`
blocks were built on top — checked on chain, not asserted — while the finalized
one says the chain can no longer abandon it.

```json
{
  "key": "d:1:6", "kind": "deposit", "pushOn": "telos",
  "track": "fast",
  "fast": {
    "note": "40 confirmations proved, 12 required — credited now instead of waiting for finality",
    "confirmations": 40, "required": 12, "signedBy": "476/512",
    "actions": [
      { "account": "eth.lc.alcor", "name": "proveroot", "data": [ … ] },
      { "account": "eth.g.alcor",  "name": "credit",    "data": [ … ] }
    ]
  },
  "finalized": {
    "note": "the chain can no longer abandon this block; never goes stale",
    "signedBy": "479/512", "ancestryHeaders": 68,
    "actions": [ … same two, same shape … ]
  }
}
```

Take `fast` when it is there — it is the same two actions, ten minutes earlier.
`finalized` is the one the indexer stores; `fast` is built at the moment you ask,
because an optimistic proof bakes in its depth and a stored one would be
worthless the moment a route raises `min_confirmations`.

Before anything is frozen the response has `fast` and a `finalizedPending`
string instead of `finalized`. That window is the whole point of the fast path,
so it answers `200` there rather than `404`.

When the fast path is not on offer, `fastUnavailable` says why in a sentence
worth showing: `"8 of 12 confirmations; about 48 s more"`, or
`"this route accepts finalized proofs only"`.

`data` is a positional array in the action's own argument order — hand it to
wharfkit as-is. Send both actions in **one** transaction: state applies in order
inside a transaction, so the expensive half is still paid once per block and the
user clicks once.

For a rollback (`v:<id>`) the second action is `voided` instead of `credit`, and
it triggers the refund inline. That one is finalized-only: a refund reverses a
burn, and an unfinalized proof of a rollback is not worth the class of bug it
invites.

The first action is large — around 50 KB, most of it the 512 committee keys.
That is expected and fits Telos's 600 KB transaction limit with room to spare.

---

## New tokens

Nothing is compiled in. The indexer reads the routes and assets the bridge
contract lists, holds them for a minute, and matches deposits against them by
`(domain, token address)` — native ETH included, where the address is twenty
zero bytes. A listing added while it runs shows up within that minute: no
restart, no redeploy, no configuration.

What a new asset needs is on chain and not here: `setAsset` on the vault,
`addasset` and `addroute` on the settlement chain. Once those land, deposits of
it appear in `/v1/transfers` and become creditable on the same paths as any
other.

Two things about a listing cannot be undone afterwards, so they are decided
before the first one rather than discovered at the second:

**Precision binds every chain that will ever back the asset.** One symbol can
have a route per source chain — USDC from Ethereum, Polygon and BSC is one
fungible USDC here — but `scale` is raw units per canonical unit and a positive
integer, so precision must be at most the decimals everywhere. USDC is 6, 6 and
18 on those three, which makes 6 the only workable precision.

**One route per asset per chain**, enforced in `addroute`. A withdrawal memo is
`<domain>:0x<address>` and names no token, so two routes for one asset on one
chain would make "USDC on Polygon" mean whichever was registered first. USDC
and USDC.e that must both exist are two assets.

## Polling

A page following its own transfers is better off on `/v1/stream`: one request,
told each change, caught up after a drop. Otherwise `/v1/pending` and `/v1/transfers` every 10–15 seconds is plenty: Telos blocks
are half a second but a crossing changes state on the order of minutes. Nothing
there is cached, so a tighter loop only costs you requests. The public
aggregates are: `/v1/activity` for 15 seconds, its summary for 30,
`/v1/reserves` for 60 (a few seconds when a vault was not read).

After sending a transaction, the state does not change instantly — the indexer
sees it when the block carrying it is scanned. Show the transaction hash you
already have and let the next poll move the row.

## Errors

| | |
|---|---|
| `400` | a parameter out of range: `limit`, `state`, `period`, a `cursor` this API did not hand out |
| `404` | unknown route, unknown transfer, or no proof available yet — for a deposit that means the fast path is not on offer *and* nothing is frozen, and `fastUnavailable` says why |
| `405` | anything but `GET`, `HEAD` and `OPTIONS` (a browser's preflight) on the indexer's paths |
| `429` | too many streams from one address, or on the whole instance |
| `500` | something the indexer could not do; `error` says what |
| `502` | a chain or service the answer needed did not answer (a plan, a quote) |

All carry `{"error": "…", "code": "…"}`: `error` written to be shown to a
person, which may change, and `code` for a program to branch on, which only
gains values:

| `code` | |
|---|---|
| `INVALID_REQUEST` | a parameter out of range or malformed; a plan or quote refused as asked |
| `NOT_FOUND` | no such route, transfer, deposit or block |
| `PROOF_NOT_READY` | the transfer exists, its proof does not yet — usually "not yet", with its `status` |
| `METHOD_NOT_ALLOWED` | not `GET` |
| `RATE_LIMITED` | too many at once from one address |
| `UPSTREAM_ERROR` | a chain or service did not answer; worth retrying |
| `INTERNAL_ERROR` | something this instance could not do |

A `404` on a proof is not a failure state — it is usually "not yet". Use the
transfer's `status` and `flags` to say which.
