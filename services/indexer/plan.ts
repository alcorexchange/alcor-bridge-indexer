/**
 * `/v1/swap/plan`: one token on one chain to another token on another chain —
 * everything the front end needs to show it and to sign it, or why it cannot be
 * done now.
 *
 * A journey swaps in up to two places, out of three:
 *
 * - **at the source**, on an Antelope chain (Telos included): the user's own
 *   transaction swaps on Alcor there before its transfer to the bridge, so the
 *   token that crosses is one the bridge carries. An Antelope transaction holds
 *   any number of actions, so it is still one signature. The transfer to the
 *   bridge sends the swap's least; what the swap gives above it stays with the
 *   sender (`leftover`).
 * - **on Telos**, by `route.alcor`: the crossing pays out to it, it swaps and
 *   sends what it bought on to the destination (bridgehop carries it).
 * - **at the destination**, on an Antelope chain, by `route.alcor` there: the
 *   crossing — a hop through Telos, or a withdrawal from it — pays out to it
 *   with the swap memo, and it delivers to the recipient.
 *
 * Never on Telos and at the destination both: Telos' `route.alcor` delivers to
 * another chain with no memo, so it cannot order a second swap there. Nothing
 * swaps on an EVM chain (AlcorRouter is not deployed).
 *
 * Every way that fits the two ends is planned, and the one that delivers the
 * most is the answer. Everything that decides whether a way works lives here:
 * routes open and within their bounds, a pool path, the least out above a
 * crossing's floor, the way back reachable, memos inside 256 bytes, and every
 * swap between tokens the exchanges price paying within PRICE_TOLERANCE of
 * their price: never further under it, nor, for route.alcor's swap after the
 * crossing, further over it — and the journey as a whole never further under
 * it either. An amount too large for the pools at that price is answered with
 * the most that goes.
 */

import { tronHex } from '../../src/chains/tron.ts';
import { NEAR_ACCOUNT } from '../../src/chains/near.ts';
import { ANTELOPE_SWAPS, ROUTE_MEMO, type SwapToken } from '../../src/chains/swaps.ts';
import { fromBase58 } from '../../src/near/lightclient.ts';
import { nearAddress } from '../../src/near/logs.ts';
import { vaultAddress } from '../../src/solana/program.ts';
import { tonAccount, TonAddressError } from '../../src/ton/address.ts';
import type { RpcEndpoints } from '../../src/net/antelope.ts';
import { fetchJson, HttpError } from '../../src/net/fetchJson.ts';
import { chainBook, type BookReader } from '../../src/swap/book.ts';
import { NoPrice } from '../../src/swap/prices.ts';
import { routeSwap } from '../../src/swap/route.ts';
import { SETTLEMENT_CHAIN } from './config.ts';
import { decimalAmount, decimalUnits, parseAsset } from '../../src/units.ts';

/** A request the front end got wrong, as opposed to a journey that is not possible now: answered 400. */
export class PlanRefused extends Error {}

export type PlanRequest = {
  /** `<chain>:<SYMBOL>`, chain as `/v1/chains` names it: `polygon:POL`; on an Antelope chain any token, `xpr:LOAN@loan.token`. */
  from: string;
  /** `<chain>:<SYMBOL>`; on an Antelope chain any token, `vaulta:DOGE@dogecoinxxxx`. */
  to: string;
  /** In whole tokens, a decimal: `1233`, `0.5`. */
  amount: string;
  /** Who receives on the destination chain: a 0x address, an account, or a NEAR account id. */
  recipient: string;
  /** Who sends on the source chain: where the token goes back to if it is never swapped. */
  sender: string;
  /** In basis points: 50 is half a percent. Every swap on the way takes it. */
  slippageBps: number;
  /** How long a swap may wait for its price, from now. */
  deadlineSeconds: number;
  /**
   * What the last leg pays the courier to deliver it, when it ends on an EVM
   * chain, TON, NEAR or Sui: canonical units of the token delivered there, the
   * `withdrawal` of the courier's `/v1/fees`. Out of what the recipient gets.
   * Left out or 0, the recipient releases it themselves.
   */
  courierFee?: string;
};

/** A row of `/v1/routes`, the fields read here. */
export type PlanRoute = {
  symbol: string;
  precision: number;
  from: string;
  to: string;
  via: string | null;
  open: boolean;
  reason?: string;
  min: string;
  max: string | null;
  how: {
    deposit?: { token?: string | null; coinType?: string | null; nearToken?: string | null };
    transfer?: { contract?: string | null };
  };
};

/** A chain of `/v1/chains`' `sources`, the fields read here. */
export type PlanChain = {
  id: string;
  name: string;
  kind?: string;
  chainId?: number | string;
  domain?: string;
  contracts?: { vault: string | null };
  timing?: { deposit?: { seconds: number }; withdrawal?: { seconds: number } | null };
};

/** One transfer of Alcor's `getRoute` answer. `<account>` in the memo stands for the receiver. */
export type RouteTransfer = { tokenContract: string; to: string; quantity: string; memo: string };

/** Alcor's answer for a swap, as read here. */
export type Quote = {
  /** What the swap gives now, a decimal in the token out. */
  output: string;
  decimals: number;
  /** In percent, as Alcor writes it. */
  priceImpact: string;
  pools: number[];
  /** What to send to swap it, the receiver still `<account>`. */
  transfers: RouteTransfer[];
};

/**
 * Alcor's best exactIn route on `chain` for `receiver`, or null when it has none;
 * each leg of `transfers` asks for its share of the output less `slippageBps`.
 * `books` false: pools alone, no order book on the way.
 */
export type Quoter = (
  chain: string, input: string, output: string, amount: string, receiver: string, slippageBps: number, books?: boolean,
) => Promise<Quote | null>;

/** What the plan reads from Telos and the Antelope chains; null when it cannot be read now. */
export type ChainReader = {
  /** Whether account `name` exists on `chain` (an id of `/v1/chains`, or Telos; on NEAR an account id). */
  account(chain: string, name: string): Promise<boolean | null>;
  /** The precision of token `symbol` of `contract` on `chain`; false when there is no such token. */
  precision(chain: string, contract: string, symbol: string): Promise<number | false | null>;
  /**
   * What the relayer on Solana chain `chain` takes to release `symbol`, canonical
   * units: the courier's `/v1/fees` → `solana.tokens[].withdrawal`, its fee to an
   * address with no token account yet, which every leg there pays — an account
   * there may be closed before the release. Null when
   * it cannot be read now.
   */
  releaseFee(chain: string, symbol: string): Promise<bigint | null>;
};

/**
 * What route.alcor's swap on `chain` gives — on Telos, or at the destination:
 * the best swap it can make through the venues it lists there, in one step or
 * two (src/swap/quote.ts), as the executor will make it. Null when there is none.
 */
export type RouteQuoter = (chain: string, input: SwapToken, output: SwapToken, amount: bigint, slippageBps: number) => Promise<Quote | null>;

export type PlanContext = {
  routes: PlanRoute[];
  chains: PlanChain[];
  /** The bridge's accounts on Telos: the ledger, and bridgehop (null until it is deployed). */
  settlement: { bridge: string; hop: string | null };
  /** The user's own swap at the source. */
  quote: Quoter;
  /** route.alcor's swap on Telos and at the destination. */
  routeQuote: RouteQuoter;
  /**
   * book.alcor on each Antelope chain that has one, by chain id: what a user's
   * own `swap#` leg at the source buys. A chain with none, and such a leg there
   * is refused. Alcor's router sends WAX into USDT on WAX through the book.
   */
  books?: Partial<Record<string, BookReader>>;
  read: ChainReader;
  /**
   * Dollars per token from the exchanges (src/swap/prices.ts): null for a
   * symbol they do not list; throws `NoPrice` when they make no price now.
   */
  usd: (symbol: string) => Promise<number | null>;
  now: number;
  /**
   * The most that goes, as `mostThatGoes` found it, by `from|to|slippageBps|courierFee`,
   * kept MOST_KEPT_S: it takes some twenty plans to find, and a front end asks
   * again as the user types. Left out, it is found on every refusal.
   */
  most?: Map<string, { units: bigint; until: number }>;
};

/**
 * How far from the exchanges' price a swap on the way may pay — under it, pool
 * fees and price impact together; over it, a pool off the market. Further, and
 * the way is refused (`offMarket`).
 */
const PRICE_TOLERANCE = 0.05;
/** About how long the executor takes to swap an order once it lands, in seconds. */
const SWAP_SECONDS = 5;
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const SUI_ADDRESS = /^0x[0-9a-fA-F]{64}$/;
const SOLANA_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const NEAR_ID = new RegExp(NEAR_ACCOUNT);
const ACCOUNT = /^[a-z1-5.]{1,12}$/;
const MIRROR = 'wrap.alcor';
const TELOS: PlanChain = { id: SETTLEMENT_CHAIN, name: 'Telos', kind: 'antelope' };

const isAntelope = (c: PlanChain): boolean => c.kind === 'antelope';
const isSui = (c: PlanChain): boolean => c.kind === 'sui';
const isNear = (c: PlanChain): boolean => c.kind === 'near';
const isTon = (c: PlanChain): boolean => c.kind === 'ton';
const isSolana = (c: PlanChain): boolean => c.kind === 'solana';
const isTron = (c: PlanChain): boolean => c.kind === 'tron';
/** Paid out by a relayer that takes its fee from the last leg: Solana's, Tron's. */
const relayerPaid = (c: PlanChain): boolean => isSolana(c) || isTron(c);
const domainOf = (c: PlanChain): string => String(c.domain ?? c.chainId);
const routeOf = (chain: string): string | null => ANTELOPE_SWAPS[chain]?.route ?? null;

/** A token on a chain; `contract` null on an EVM chain, where only the bridge's tokens are named, by symbol. */
type Token = { chain: string; symbol: string; contract: string | null };
const sameToken = (a: Token, b: Token): boolean => a.chain === b.chain && a.symbol === b.symbol && a.contract === b.contract;
/** How Alcor's API names a token: `bnb-wrap.alcor`. */
const tokenId = (t: Token): string => `${t.symbol.toLowerCase()}-${t.contract}`;

function side(text: string, what: string): { chain: string; symbol: string; contract: string | null } {
  const m = /^([a-z0-9-]+):([A-Z]{1,7})(?:@([a-z1-5.]{1,12}))?$/.exec(text);
  if (!m) throw new PlanRefused(`${what} is <chain>:<SYMBOL>, like polygon:POL`);
  return { chain: m[1], symbol: m[2], contract: m[3] ?? null };
}

/**
 * A recipient or sender on `c`, as that chain spells it: the account, the
 * account id, base58 on Solana (as written: its case is part of it), or
 * lowercase hex — on TON from any of its forms, `UQ…` too.
 */
function party(c: PlanChain, text: string, what: string): string {
  if (isTron(c)) {
    let hex: string;
    try {
      hex = text.startsWith('T') ? tronHex(text) : text;
    } catch (err) {
      throw new PlanRefused(`${what} on ${c.name}: ${(err as Error).message}`);
    }
    if (!EVM_ADDRESS.test(hex) || /^0x0{40}$/.test(hex)) throw new PlanRefused(`${what} on ${c.name} is a Tron address (T…, or its 20 bytes as 0x hex)`);
    return hex.toLowerCase();
  }
  if (isSolana(c)) {
    if (!SOLANA_ADDRESS.test(text) || fromBase58(text).length !== 32 || /^1+$/.test(text)) {
      throw new PlanRefused(`${what} on ${c.name} is a Solana address (base58, 32 bytes)`);
    }
    return text;
  }
  if (isAntelope(c)) {
    if (!ACCOUNT.test(text)) throw new PlanRefused(`${what} on ${c.name} is an account name`);
    return text;
  }
  if (isNear(c)) {
    if (!NEAR_ID.test(text)) throw new PlanRefused(`${what} on ${c.name} is a NEAR account id`);
    return text;
  }
  if (isTon(c)) {
    let account: string;
    try {
      account = tonAccount(text);
    } catch (err) {
      if (err instanceof TonAddressError) throw new PlanRefused(`${what} on ${c.name}: ${err.message}`);
      throw err;
    }
    if (/^0x0{64}$/.test(account)) throw new PlanRefused(`${what} on ${c.name} is a non-zero address`);
    return account;
  }
  const [format, zero] = isSui(c) ? [SUI_ADDRESS, /^0x0{64}$/] : [EVM_ADDRESS, /^0x0{40}$/];
  if (!format.test(text) || zero.test(text)) throw new PlanRefused(`${what} on ${c.name} is a non-zero 0x address`);
  return text.toLowerCase();
}

/** `party` on `c` as the ledger stores it: a NEAR account is `0x` and the sha256 of its id, a Solana address its 32 bytes in hex. */
const onLedger = (c: PlanChain, party: string): string =>
  isNear(c) ? `0x${nearAddress(party)}` : isSolana(c) ? `0x${fromBase58(party).toString('hex')}` : party;

/** A leg, `<domain>:<recipient>[:<fee>]`: the fee field only when there is one, as bridgehop writes it. */
const legText = (c: PlanChain, recipient: string, fee: bigint): string =>
  `${domainOf(c)}:${recipient}${fee > 0n ? `:${fee}` : ''}`;

/**
 * The request's courier fee: none, or canonical units on a last leg the
 * courier delivers — to an EVM chain, TON, NEAR or Sui — and to Solana, where
 * its relayer delivers only for it. To an Antelope chain the bridge's relayer
 * delivers, and on Telos there is no last leg.
 */
function courierFeeOf(text: string | undefined, target: PlanChain): bigint {
  const given = text !== undefined && text !== '';
  if (given && !/^\d{1,19}$/.test(text)) throw new PlanRefused('courierFee is a whole number of canonical units, as /v1/fees gives it');
  const fee = given ? BigInt(text) : 0n;
  if (fee > 0n && target.id === SETTLEMENT_CHAIN) throw new PlanRefused('courierFee is for a last leg to another chain; on Telos there is none');
  if (fee > 0n && isAntelope(target)) throw new PlanRefused(`courierFee is for a last leg the courier delivers; to ${target.name} the bridge's relayer delivers it`);
  // Solana's relayer releases nothing under its own fee, and nobody else can: a last leg without it would wait out its deadline.
  if (fee === 0n && isSolana(target)) throw new PlanRefused(`to ${target.name} the last leg pays the relayer: courierFee from /v1/fees → solana.tokens[].withdrawal`);
  if (fee === 0n && isTron(target)) throw new PlanRefused(`to ${target.name} the last leg pays the relayer: courierFee from /v1/fees → tron.tokens[].withdrawal`);
  return fee;
}

/** `units` at `precision` decimals with every decimal written, as an Antelope asset is: `0.15418631`. */
function decimalFixed(units: bigint, precision: number): string {
  if (precision === 0) return units.toString();
  const text = units.toString().padStart(precision + 1, '0');
  return `${text.slice(0, -precision)}.${text.slice(-precision)}`;
}

/** An Antelope asset: `2.766601 USDC`. */
const assetText = (units: bigint, precision: number, symbol: string): string => `${decimalFixed(units, precision)} ${symbol}`;

/** What the quote gives, in units of the token out; any digits past its precision dropped. */
function quotedUnits(q: Quote): bigint {
  const [whole, fraction = ''] = q.output.split('.');
  return decimalUnits(fraction ? `${whole}.${fraction.slice(0, q.decimals)}` : whole, q.decimals);
}

/** `expected` less the slippage, rounded down. */
const lessSlippage = (expected: bigint, slippageBps: number): bigint => (expected * BigInt(10_000 - slippageBps)) / 10_000n;

/** The price impact of swaps one after another, in percent: each takes its share of what the one before left. */
function combinedImpact(swaps: SwapStep[]): string {
  const kept = swaps.reduce((k, s) => k * (1 - (Number(s.priceImpact) || 0) / 100), 1);
  return ((1 - kept) * 100).toFixed(2);
}

type Unavailable = { possible: false; reason: string };
const no = (reason: string): Unavailable => ({ possible: false, reason });

/** The refusals of a way with no pool path at all: the reason said last, when no way works (`swapPlan`). */
const NO_PATH = new WeakSet<Unavailable>();
const noPath = (reason: string): Unavailable => {
  const refusal = no(reason);
  NO_PATH.add(refusal);
  return refusal;
};

/** The refusals of a way that pays too far under the exchanges' price at this amount: a smaller one may go (`mostThatGoes`). */
const UNDER_MARKET = new WeakSet<Unavailable>();
const underMarket = (reason: string): Unavailable => {
  const refusal = no(reason);
  UNDER_MARKET.add(refusal);
  return refusal;
};

/**
 * The bridge's own addresses on `target`, spelled as `party` spells a
 * recipient there. On Solana the program and the vault it holds coins in (a
 * program address the program never pays out to), base58 as written — its
 * case is part of it; elsewhere lowercase.
 */
function ownAddresses(target: PlanChain): string[] {
  const vault = target.contracts?.vault;
  if (isSolana(target)) return vault ? [vault, vaultAddress(vault)] : [];
  if (isTron(target)) return [target.contracts?.vault, (target.contracts as { releaser?: string } | undefined)?.releaser].filter(Boolean).map((a) => (a!.startsWith('T') ? tronHex(a!) : a!.toLowerCase()));
  return [vault, routeOf(target.id), MIRROR].filter(Boolean).map((a) => a!.toLowerCase());
}

/**
 * Why `recipient` could not take a delivery on `target`, or null.
 *
 * A delivery to another chain is a withdrawal, and one that is never taken
 * comes back to the hop and goes out to the same place again, a withdrawal TTL
 * per try — it never returns home. So the place must take it: on an Antelope
 * chain an account that exists, and not one of the bridge's own (the vault, the
 * route, the token); on NEAR an account that exists too; on an EVM chain, Sui
 * or Solana not the vault itself. An account that does not exist yet would also be a
 * prize for whoever registers the name first.
 */
async function undeliverable(target: PlanChain, recipient: string, read: ChainReader): Promise<string | null> {
  if (ownAddresses(target).includes(recipient)) return `${recipient} is the bridge's own account on ${target.name}, not a recipient`;
  if (!isAntelope(target) && !isNear(target)) return null;
  const exists = await read.account(target.id, recipient);
  if (exists === null) return `cannot check now that ${recipient} exists on ${target.name}`;
  return exists ? null : `${recipient} does not exist on ${target.name}: create the account first`;
}

/** One swap of a journey, as the answer shows it. */
type SwapStep = {
  chain: string;
  /** `sender`: in the user's own transaction; `route.alcor`: by the bridge's swap contract there. */
  by: 'sender' | 'route.alcor';
  input: string;
  expected: string;
  least: string;
  priceImpact: string;
  pools: number[];
};

type Transfer = { account: string; name: 'transfer'; data: { from: string; to: string; quantity: string; memo: string } };
/** A balance row opened before a swap into book.alcor, which pays only an account holding one. */
type Open = { account: string; name: 'open'; data: { owner: string; symbol: string; ram_payer: string } };

/** What the user signs on the source chain: the whole journey starts there. */
type Sign =
  | { kind: 'actions'; chain: string; actions: (Transfer | Open)[] }
  | {
    kind: 'deposit'; chain: string; vault: string | null;
    /** What to deposit: an ERC-20 (null for the native coin), a Sui coin type, or a NEAR token (`NEAR` for the native one). */
    token: string | null; coinType?: string | null; nearToken?: string | null;
    telosTo: string; refundTo: string; memo: string;
  };

/** The bridge's routes and chains, as the plan asks about them. */
class Network {
  private readonly ctx: PlanContext;

  constructor(ctx: PlanContext) {
    this.ctx = ctx;
  }

  chain(id: string): PlanChain | undefined {
    return id === SETTLEMENT_CHAIN ? TELOS : this.ctx.chains.find((c) => c.id === id);
  }

  /** The route between Telos and a chain, or between two chains through Telos (a hop's row). */
  route(symbol: string, from: string, to: string): PlanRoute | undefined {
    const via = from !== SETTLEMENT_CHAIN && to !== SETTLEMENT_CHAIN ? SETTLEMENT_CHAIN : null;
    return this.ctx.routes.find((x) => x.symbol === symbol && x.from === from && x.to === to && (x.via ?? null) === via);
  }

  /** The canonical precision of the bridge's token `symbol`, the same on every route. */
  precision(symbol: string): number {
    return this.ctx.routes.find((x) => x.symbol === symbol)!.precision;
  }

  /** The contract of the bridge's token `symbol` on an Antelope chain; null when the bridge carries none there. */
  contractOf(chain: string, symbol: string): string | null {
    if (chain === SETTLEMENT_CHAIN) return this.ctx.routes.some((x) => x.symbol === symbol) ? MIRROR : null;
    return this.route(symbol, chain, SETTLEMENT_CHAIN)?.how.transfer?.contract ?? null;
  }

  /** The bridge's token `symbol` as it is on `chain`. */
  token(chain: string, symbol: string): Token {
    return { chain, symbol, contract: this.contractOf(chain, symbol) };
  }

  /** The bridge's tokens that cross from `chain` to Telos; on Telos, every one. */
  carriedFrom(chain: string): string[] {
    const from = this.ctx.routes.filter((x) => (chain === SETTLEMENT_CHAIN || (x.from === chain && x.to === SETTLEMENT_CHAIN)) && !x.via);
    return [...new Set(from.map((x) => x.symbol))];
  }
}

/** Why `amount` of `symbol` cannot cross from `from` to `to` now (to or from Telos, or a hop through it), or null. */
function crossingRefusal(net: Network, symbol: string, from: string, to: string, amount: bigint): string | null {
  const r = net.route(symbol, from, to);
  const fmt = (u: bigint | string) => `${decimalAmount(u, net.precision(symbol))} ${symbol}`;
  const src = net.chain(from)!.name;
  const dst = net.chain(to)!.name;
  if (!r) return `${symbol} does not cross from ${src} to ${dst}`;
  if (!r.open) return r.reason ?? `${symbol} from ${src} to ${dst} is closed`;
  if (amount < BigInt(r.min)) return `at least ${fmt(r.min)} crosses from ${src} to ${dst}`;
  if (r.max !== null && amount > BigInt(r.max)) return `at most ${fmt(r.max)} crosses from ${src} to ${dst} now`;
  return null;
}

/** Why a crossing from `source` could not come back there if it is never delivered, or null. */
function wayBackRefusal(net: Network, symbol: string, source: PlanChain, amount: bigint): string | null {
  const home = net.route(symbol, SETTLEMENT_CHAIN, source.id);
  const fmt = (u: bigint | string) => `${decimalAmount(u, net.precision(symbol))} ${symbol}`;
  if (!home) return `${symbol} has no way back to ${source.name}`;
  if (amount < BigInt(home.min)) return `at least ${fmt(home.min)}: the way back to ${source.name} takes no less`;
  return null;
}

/**
 * One way through: the bridge's token that crosses, and where the bridge swaps
 * it — on Telos, at the destination, or nowhere (then the swap at the source
 * already bought the token out).
 */
type Way = { carrier: string; order: 'telos' | 'destination' | null };

/** Every way that fits the two ends, in the order a refusal is reported when none works. */
function waysFor(net: Network, source: PlanChain, target: PlanChain, input: Token, output: Token): Way[] {
  const swapsAtSource = isAntelope(source) && ANTELOPE_SWAPS[source.id] !== undefined;
  const swapsOnTelos = source.id !== SETTLEMENT_CHAIN && routeOf(SETTLEMENT_CHAIN) !== null;
  const swapsAtDestination = isAntelope(target) && target.id !== SETTLEMENT_CHAIN && routeOf(target.id) !== null;
  // What a swap on Telos buys: the token out itself on Telos, or the bridge's token that crosses on as it.
  const outputOnTelos = target.id === SETTLEMENT_CHAIN || (
    sameToken(output, net.token(target.id, output.symbol)) && net.route(output.symbol, SETTLEMENT_CHAIN, target.id) !== undefined
  );
  const bought: Token = { chain: SETTLEMENT_CHAIN, symbol: output.symbol, contract: target.id === SETTLEMENT_CHAIN ? output.contract : MIRROR };
  const ways: Way[] = [];
  for (const carrier of net.carriedFrom(source.id)) {
    const swappedAtSource = !sameToken(net.token(source.id, carrier), input);
    if (swappedAtSource && !swapsAtSource) continue;
    if (swapsOnTelos && outputOnTelos && !sameToken(net.token(SETTLEMENT_CHAIN, carrier), bought)) ways.push({ carrier, order: 'telos' });
    if (target.id !== SETTLEMENT_CHAIN && !net.route(carrier, SETTLEMENT_CHAIN, target.id)) continue;
    const arrives = net.token(target.id, carrier);
    if (swapsAtDestination && !sameToken(arrives, output)) ways.push({ carrier, order: 'destination' });
    if (swappedAtSource && sameToken(arrives, output)) ways.push({ carrier, order: null });
  }
  return ways;
}

type Job = {
  ctx: PlanContext;
  net: Network;
  source: PlanChain;
  target: PlanChain;
  input: Token;
  output: Token;
  precision: number;
  amountIn: bigint;
  recipient: string;
  sender: string;
  slippageBps: number;
  deadline: number;
  /** Canonical units of the token out for the courier, out of what the recipient gets; 0 for none. */
  courierFee: bigint;
};

export async function swapPlan(r: PlanRequest, ctx: PlanContext) {
  const net = new Network(ctx);
  const from = side(r.from, 'from');
  const to = side(r.to, 'to');
  if (!Number.isInteger(r.slippageBps) || r.slippageBps < 1 || r.slippageBps > 2000) throw new PlanRefused('slippageBps is 1 to 2000');
  if (!Number.isInteger(r.deadlineSeconds) || r.deadlineSeconds < 60 || r.deadlineSeconds > ROUTE_MEMO.maxWait) {
    throw new PlanRefused(`deadlineSeconds is 60 to ${ROUTE_MEMO.maxWait}`);
  }
  const source = net.chain(from.chain);
  if (!source) throw new PlanRefused(`from: no chain ${from.chain}; chains are ${[SETTLEMENT_CHAIN, ...ctx.chains.map((c) => c.id)].join(', ')}`);
  // What never swaps would go back to Solana with no fee for the relayer, and wait out its deadline there.
  if (isSolana(source) || isTron(source)) throw new PlanRefused(`a swap from ${source.name} is not planned yet: send it to Telos and swap there`);
  const target = net.chain(to.chain);
  if (!target) throw new PlanRefused(`to: no chain ${to.chain}`);
  if (source.id === target.id) return no(`both ends on ${source.name} is a swap on Alcor there; no plan is needed`);

  const input = resolve(net, source, from, 'from');
  const output = resolve(net, target, to, 'to');
  if (input.symbol === output.symbol && sameToken(input, net.token(source.id, input.symbol))
    && sameToken(output, net.token(target.id, output.symbol))) {
    return no('the same token on both ends is a plain crossing or a hop: see /v1/routes');
  }

  const recipient = party(target, r.recipient, 'recipient');
  const sender = party(source, r.sender, 'sender');
  const courierFee = courierFeeOf(r.courierFee, target);
  if (relayerPaid(target)) {
    const least = await ctx.read.releaseFee(target.id, output.symbol);
    if (least === null) return no(`cannot read now what the relayer on ${target.name} takes to release ${output.symbol}`);
    if (courierFee < least) {
      throw new PlanRefused(`to ${target.name} the relayer releases ${output.symbol} for ${least}, not ${courierFee}: courierFee from /v1/fees → ${target.kind}.tokens[].withdrawal`);
    }
  }

  const precision = await precisionOf(net, ctx.read, source, input);
  let amountIn: bigint;
  try {
    amountIn = decimalUnits(r.amount, precision);
  } catch {
    throw new PlanRefused(`amount is a decimal with at most ${precision} places`);
  }
  if (amountIn <= 0n) throw new PlanRefused('amount is positive');

  const ways = waysFor(net, source, target, input, output);
  // Ways through one carrier ask for the same swap at the source: ask Alcor once.
  const asked = new Map<string, Promise<Quote | null>>();
  const quote: Quoter = (...args) => {
    const key = [...args.slice(0, 6), args[6] ?? true].join(' ');
    if (!asked.has(key)) asked.set(key, ctx.quote(...args));
    return asked.get(key)!;
  };
  const job: Job = {
    ctx: { ...ctx, quote }, net, source, target, input, output, precision, amountIn, recipient, sender,
    slippageBps: r.slippageBps, deadline: ctx.now + r.deadlineSeconds, courierFee,
  };
  // The ways are planned while the recipient is checked; trying never rejects, so it may be left behind.
  const delivery = undeliverable(target, recipient, ctx.read);
  const trying = Promise.all(ways.map((way) => planWay(job, way).then(
    (plan) => ({ way, plan, error: null }),
    (error: Error) => ({ way, plan: null, error }),
  )));
  const refusal = await delivery;
  if (refusal) return no(refusal);
  if (!ways.length) return no(`no way from ${input.symbol} on ${source.name} to ${output.symbol} on ${target.name}`);
  const tried = await trying;
  for (const t of tried) if (t.error) console.warn(`plan ${r.from} → ${r.to}: the way through ${t.way.carrier} failed: ${t.error.message}`);
  const done = tried.flatMap((t) => (t.plan?.possible ? [t.plan] : []));
  if (done.length) {
    // The most delivered; between equals, fewer swaps.
    done.sort((a, b) => {
      const more = BigInt(b.to.raw) - BigInt(a.to.raw);
      return more !== 0n ? (more > 0n ? 1 : -1) : a.swaps.length - b.swaps.length;
    });
    return done[0];
  }
  // No way works: the reason that says most. A way with a pool path that failed on something else — an amount, a
  // price, a limit — before Alcor's router failing, and either before a way with no pool path at all: ETH to XPR said
  // "no pool path … on XPR Network", where the Telos pools paid too far under the exchanges for the amount.
  const refusals = tried.flatMap((t) => (t.plan && !t.plan.possible ? [t.plan as Unavailable] : []));
  const telling = refusals.find((r) => !NO_PATH.has(r));
  if (telling) {
    // Too much for the pools at the price, on some way: the most that goes is what to offer instead.
    const cheap = tried.filter((t) => t.plan && UNDER_MARKET.has(t.plan as Unavailable));
    if (!cheap.length) return telling;
    const why = UNDER_MARKET.has(telling) ? telling.reason : (cheap[0].plan as Unavailable).reason;
    const key = [r.from, r.to, r.slippageBps, courierFee].join('|');
    const kept = ctx.most?.get(key);
    const most = kept && kept.until > ctx.now && kept.units < amountIn ? kept.units : await mostThatGoes(job, cheap.map((t) => t.way));
    if (most === null) return telling;
    if (ctx.most) {
      for (const [k, v] of ctx.most) if (v.until <= ctx.now) ctx.most.delete(k);
      ctx.most.set(key, { units: most, until: ctx.now + MOST_KEPT_S });
    }
    return no(`at most ${decimalAmount(most, precision)} ${input.symbol} goes now: ${why}`);
  }
  const failed = tried.find((t) => t.error);
  if (failed) throw failed.error;
  return refusals[0];
}

/** How long the most that goes is kept for a pair (`PlanContext.most`), in seconds. */
const MOST_KEPT_S = 60;
/** `mostThatGoes`: the halvings its first round tries, the rounds after it, and the parts each splits its range in. */
const MOST_HALVINGS = 4;
const MOST_ROUNDS = 2;
const MOST_STEPS = 6;

/**
 * The most of the input under `job.amountIn` that one of `ways` takes within
 * the tolerance, rounded down to three significant digits; null when not even
 * a 16th of it goes — then the pair does not go now, and that is the answer. On 2026-12-19 1000 USDC on XPR for USDT on BSC was too
 * much for the USDT in the Telos pool, and the answer offered nothing: 545 went.
 *
 * What a pool pays falls as the amount grows, so the search narrows a range:
 * a half, a quarter, an eighth and a 16th at once, then twice five amounts
 * between the largest that went and the next that did not — fourteen plans,
 * three rounds of them, within about 3%. A way that fails, Alcor down, does
 * not go.
 */
async function mostThatGoes(job: Job, ways: Way[]): Promise<bigint | null> {
  const goes = async (amountIn: bigint): Promise<boolean> => {
    if (amountIn <= 0n) return false;
    const plans = await Promise.all(ways.map((way) => planWay({ ...job, amountIn }, way).catch(() => null)));
    return plans.some((p) => p?.possible === true);
  };
  /** The largest of `tried` (ascending) that goes, and the next above it, or `hi`. */
  const narrow = async (tried: bigint[], hi: bigint): Promise<{ lo: bigint; hi: bigint } | null> => {
    const went = await Promise.all(tried.map(goes));
    const i = went.lastIndexOf(true);
    return i < 0 ? null : { lo: tried[i], hi: tried[i + 1] ?? hi };
  };
  const halves = Array.from({ length: MOST_HALVINGS }, (_, k) => job.amountIn >> BigInt(MOST_HALVINGS - k));
  const first = await narrow(halves, job.amountIn);
  if (!first) return null;
  let { lo, hi } = first;
  for (let round = 0; round < MOST_ROUNDS; round++) {
    const between = Array.from({ length: MOST_STEPS - 1 }, (_, k): bigint => lo + ((hi - lo) * BigInt(k + 1)) / BigInt(MOST_STEPS));
    ({ lo, hi } = (await narrow(between, hi)) ?? { lo, hi: between[0] });
  }
  return significant(lo, 3);
}

/** `units` rounded down to `digits` significant digits: 545123456 to 545000000. */
function significant(units: bigint, digits: number): bigint {
  const extra = units.toString().length - digits;
  if (extra <= 0) return units;
  const step = 10n ** BigInt(extra);
  return (units / step) * step;
}

/** A side of the request as a token on its chain, the contract filled in for the bridge's own. */
function resolve(net: Network, chain: PlanChain, s: ReturnType<typeof side>, what: string): Token {
  if (!isAntelope(chain)) {
    if (s.contract) throw new PlanRefused(`${what} names a token on ${chain.name} by its symbol alone`);
    return { chain: chain.id, symbol: s.symbol, contract: null };
  }
  const contract = s.contract ?? net.contractOf(chain.id, s.symbol);
  if (!contract) throw new PlanRefused(`${what}: ${s.symbol} is not a bridge token on ${chain.name}; name its contract: ${chain.id}:${s.symbol}@<contract>`);
  return { chain: chain.id, symbol: s.symbol, contract };
}

/** The input token's precision: its route's on an EVM chain, the token's own on an Antelope one. */
async function precisionOf(net: Network, read: ChainReader, chain: PlanChain, t: Token): Promise<number> {
  if (!isAntelope(chain)) {
    const r = net.route(t.symbol, chain.id, SETTLEMENT_CHAIN);
    if (!r) throw new PlanRefused(`from: ${t.symbol} does not cross from ${chain.name}`);
    return r.precision;
  }
  const p = await read.precision(chain.id, t.contract!, t.symbol);
  if (p === false) throw new PlanRefused(`from: no token ${t.symbol} of ${t.contract} on ${chain.name}`);
  if (p === null) throw new Error(`cannot read ${t.symbol}@${t.contract} on ${chain.name} now`);
  return p;
}

/**
 * The swap at the source as the user's transfers, checked: all of the input, to
 * venues Alcor lists on that chain, each with a least that is the carrier — and
 * the least they give together, which is what crosses.
 */
async function sourceLegs(
  job: Job, q: Quote, carrier: Token,
): Promise<{ transfers: RouteTransfer[]; least: bigint; intoBook: boolean } | string> {
  const venues = new Set(ANTELOPE_SWAPS[job.source.id].venues.map((v) => v.account));
  const carrierPrecision = job.net.precision(carrier.symbol);
  if (q.decimals !== carrierPrecision) return `${carrier.symbol} on ${job.source.name} is not at the bridge's precision`;
  if (!q.transfers.length) return `no pool path from ${job.input.symbol} to ${carrier.symbol} on ${job.source.name}`;
  let spent = 0n;
  let least = 0n;
  let intoBook = false;
  for (const t of q.transfers) {
    if (t.tokenContract !== job.input.contract || !venues.has(t.to)) return `Alcor on ${job.source.name} routes through ${t.to}, not a venue the plan knows`;
    const leg = parseAsset(t.quantity);
    if (leg.symbol !== job.input.symbol || leg.precision !== job.precision) return `Alcor on ${job.source.name} spends ${t.quantity}, not the input`;
    const book = /^swap#(\d+)#(\d+)$/.exec(t.memo);
    if (book) {
      // book.alcor's `swap#<market>#<min out>` names no token: the market says what it buys.
      const buys = await bookBuys(job, t.to, Number(book[1]));
      if (buys !== `${carrier.symbol}@${carrier.contract}`) return `Alcor on ${job.source.name} sends a book leg that does not buy ${carrier.symbol}`;
      spent += leg.units;
      least += BigInt(book[2]);
      intoBook = true;
      continue;
    }
    const asked = legLeast(t.memo);
    if (!asked) return `Alcor on ${job.source.name} sends a leg whose least cannot be read: ${t.memo}`;
    const [quantity, contract] = asked.split('@');
    const out = parseAsset(quantity);
    if (contract !== carrier.contract || out.symbol !== carrier.symbol || out.precision !== carrierPrecision) {
      return `Alcor on ${job.source.name} sends a leg that does not buy ${carrier.symbol}`;
    }
    spent += leg.units;
    least += out.units;
  }
  if (spent !== job.amountIn) return `Alcor on ${job.source.name} spends ${spent} units, not the ${job.amountIn} asked`;
  return { transfers: q.transfers, least, intoBook };
}

/** What swapping the input into market `id` of the book at `account` buys, `<symbol>@<contract>`; null if it is not that book's or does not trade the input. */
async function bookBuys(job: Job, account: string, id: number): Promise<string | null> {
  const book = job.ctx.books?.[job.source.id];
  if (!book || book.account !== account) return null;
  const m = (await book.markets()).find((x) => x.id === id);
  if (!m) return null;
  const is = (t: { symbol: string; contract: string }) => t.symbol === job.input.symbol && t.contract === job.input.contract;
  const other = is(m.base) ? m.quote : is(m.quote) ? m.base : null;
  return other ? `${other.symbol}@${other.contract}` : null;
}

/** The least a swap leg's memo asks for: `swapexactin#…#<account>#<least>#…` on an AMM, `<least>|min` on a book. */
function legLeast(memo: string): string | null {
  const amm = /^swapexactin#[^#]*#<account>#([^#]+@[a-z1-5.]{1,12})#\d+$/.exec(memo);
  if (amm) return amm[1];
  const book = /^([^|#]+@[a-z1-5.]{1,12})\|min$/.exec(memo);
  return book ? book[1] : null;
}

/** An amount of a token, in its units. */
type Amount = { token: Token; units: bigint; precision: number };

/**
 * Tokens the exchanges price that are not the bridge's: a chain's own coin,
 * known by its contract. TLOS is no bridge token, and a plan into TLOS on
 * Telos went unchecked: on 2026-12-16 it promised 212 TLOS for 10 A, through
 * an A/USDC pool pushed to 4× the market, where 68 was there to be had.
 */
const PRICED_COINS: Token[] = [{ chain: SETTLEMENT_CHAIN, symbol: 'TLOS', contract: 'eosio.token' }];

/**
 * Why a swap on `chain` of `sold` for `bought` pays further than
 * PRICE_TOLERANCE from the exchanges' price, or null. Under it, always: a thin
 * or stale pool takes the difference from the user. Over it, for a swap made
 * `later`, by route.alcor once the crossing lands: a pool that far off the
 * market is the arbitrageurs' before the order gets there, and an order whose
 * least counts on it waits out its deadline and goes back. The user's own
 * swap at the source is atomic: whatever it gets over the price is theirs.
 *
 * Only the bridge's own tokens and PRICED_COINS are checked, and of them
 * those the exchanges list: a symbol alone is no proof of the asset (USDT@tethertether on
 * Vaulta trades nowhere near a dollar in Alcor's pools). A swap with any
 * other token on a side goes unchecked.
 */
async function offMarket(job: Job, chain: string, sold: Amount, bought: Amount, later: boolean): Promise<Unavailable | null> {
  const what = `the swap on ${job.net.chain(chain)!.name}`;
  const paid = await paidShare(job, what, sold, bought);
  if (paid === null || typeof paid !== 'number') return paid;
  const text = (a: Amount) => assetText(a.units, a.precision, a.token.symbol);
  if (paid < 1 - PRICE_TOLERANCE) {
    return underMarket(`${what} pays ${((1 - paid) * 100).toFixed(1)}% under the exchanges' price: ${text(sold)} for ${text(bought)}`);
  }
  if (later && paid > 1 + PRICE_TOLERANCE) {
    return no(`${what} pays ${((paid - 1) * 100).toFixed(1)}% over the exchanges' price, ${text(sold)} for ${text(bought)}: `
      + 'a pool on the way is off the market, and arbitrage closes it before the order lands; try again shortly');
  }
  return null;
}

/**
 * Why the journey as a whole — all of the input, for what the recipient is
 * to get before the courier's fee — pays further than PRICE_TOLERANCE under
 * the exchanges' price, or null.
 *
 * Each swap is checked on its own too, but a swap with a token the exchanges
 * do not price goes unchecked, and a way through one came back possible: on
 * 2026-12-19, 1000 USDC on XPR for 13.57 USDT on BSC, through EASY, the way
 * through USDC itself refused for paying 40% under. What the user gives and
 * what they get settle it, whatever the way between. Ends the exchanges do not
 * price leave it to the swaps' own checks. The courier's fee is a price for
 * the delivery, quoted apart, not a loss to the market.
 */
async function journeyOffMarket(job: Job, expected: bigint, decimals: number): Promise<Unavailable | null> {
  const sold: Amount = { token: job.input, units: job.amountIn, precision: job.precision };
  const bought: Amount = { token: job.output, units: expected, precision: decimals };
  const paid = await paidShare(job, 'the journey', sold, bought);
  if (paid === null || typeof paid !== 'number') return paid;
  if (paid >= 1 - PRICE_TOLERANCE) return null;
  const text = (a: Amount) => assetText(a.units, a.precision, a.token.symbol);
  return underMarket(`${text(sold)} for ${text(bought)} pays ${((1 - paid) * 100).toFixed(1)}% under the exchanges' price`);
}

/**
 * What `bought` is worth at the exchanges' prices as a share of what `sold`
 * is: 1 is their price exactly. Null when a side is not checked — not the
 * bridge's own token nor one of PRICED_COINS, or one the exchanges do not
 * list, whatever the other's price does now. The
 * refusal of `what` when they make no price now.
 */
async function paidShare(job: Job, what: string, sold: Amount, bought: Amount): Promise<number | Unavailable | null> {
  const known = (t: Token) => sameToken(t, job.net.token(t.chain, t.symbol)) || PRICED_COINS.some((c) => sameToken(t, c));
  if (!known(sold.token) || !known(bought.token)) return null;
  const asked = await Promise.allSettled([job.ctx.usd(sold.token.symbol), job.ctx.usd(bought.token.symbol)]);
  if (asked.some((a) => a.status === 'fulfilled' && a.value === null)) return null;
  for (const a of asked) {
    if (a.status === 'rejected' && a.reason instanceof NoPrice) return no(`no exchange price now to check ${what} against: ${a.reason.message}`);
    if (a.status === 'rejected') throw a.reason;
  }
  const [usdSold, usdBought] = asked.map((a) => (a as PromiseFulfilledResult<number>).value);
  const worth = (a: Amount, price: number) => (Number(a.units) / 10 ** a.precision) * price;
  return worth(bought, usdBought) / worth(sold, usdSold);
}

/** One way planned through, or why it does not go now. */
async function planWay(job: Job, way: Way) {
  const { ctx, net, source, target, input, output, recipient, sender, deadline, slippageBps, courierFee } = job;
  const swaps: SwapStep[] = [];
  const parts: { what: string; seconds: number }[] = [];
  const carrierPrecision = net.precision(way.carrier);
  const fmtCarrier = (u: bigint) => assetText(u, carrierPrecision, way.carrier);
  const outFmt = (u: bigint | string, decimals: number) => `${decimalAmount(u, decimals)} ${output.symbol}`;

  // --- at the source: the user's own swap into the carrier -------------------------------
  const carrier = net.token(source.id, way.carrier);
  let crossing = job.amountIn;
  let swapTransfers: RouteTransfer[] = [];
  let intoBook = false;
  let leftover: { chain: string; asset: string; contract: string } | null = null;
  if (!sameToken(carrier, input)) {
    const ask = (books: boolean) =>
      ctx.quote(source.id, tokenId(input), tokenId(carrier), decimalAmount(job.amountIn, job.precision), sender, slippageBps, books);
    let q = await ask(true);
    if (!q) return noPath(`no pool path from ${input.symbol} to ${way.carrier} on ${source.name}`);
    let legs = await sourceLegs(job, q, carrier);
    if (typeof legs === 'string') {
      // Alcor may split a big swap so that a pool leg buys a token an order book then sells
      // from the receiver (`swapexactout`, then `swap#`), or route through an old book: legs
      // the user's own transfers cannot be checked by. Pools alone pay about the same.
      const pools = await ask(false);
      const again = pools && await sourceLegs(job, pools, carrier);
      if (!pools || !again || typeof again === 'string') return no(legs);
      q = pools;
      legs = again;
    }
    const expected = quotedUnits(q);
    const off = await offMarket(job, source.id,
      { token: input, units: job.amountIn, precision: job.precision },
      { token: carrier, units: expected, precision: carrierPrecision }, false);
    if (off) return off;
    crossing = legs.least;
    swapTransfers = legs.transfers.map((t) => ({ ...t, memo: t.memo.split('<account>').join(sender) }));
    intoBook = legs.intoBook;
    swaps.push({
      chain: source.id, by: 'sender', input: assetText(job.amountIn, job.precision, input.symbol),
      expected: fmtCarrier(expected), least: fmtCarrier(crossing), priceImpact: q.priceImpact, pools: q.pools,
    });
    leftover = { chain: source.id, asset: fmtCarrier(expected - crossing), contract: carrier.contract! };
    parts.push({ what: `the swap on ${source.name}`, seconds: 0 });
  }
  if (crossing <= 0n) return no('the swap gives nothing at this amount');

  // --- the crossing and the bridge's swap -------------------------------------------------
  const homeLeg = `${domainOf(source)}:${onLedger(source, sender)}`;
  let expected: bigint;
  let least: bigint;
  let decimals: number;
  /** The memo of the bridge's swap, and where what arrived goes if it never swaps. */
  let memo: string | null = null;
  let back: string | null = null;
  /** Who the crossing is paid to on Telos (a deposit's beneficiary), and the memo it carries. */
  let telosTo: string;
  let telosMemo: string;
  let follow: string;

  if (way.order === 'telos') {
    const refusal = crossingRefusal(net, way.carrier, source.id, SETTLEMENT_CHAIN, crossing)
      ?? wayBackRefusal(net, way.carrier, source, crossing);
    if (refusal) return no(refusal);
    const route = routeOf(SETTLEMENT_CHAIN)!;
    const bought: Token = { chain: SETTLEMENT_CHAIN, symbol: output.symbol, contract: target.id === SETTLEMENT_CHAIN ? output.contract : MIRROR };
    const boughtPrecision = await precisionOf(net, ctx.read, TELOS, bought);
    const q = await ctx.routeQuote(
      SETTLEMENT_CHAIN, { contract: MIRROR, symbol: way.carrier, precision: carrierPrecision },
      { contract: bought.contract!, symbol: bought.symbol, precision: boughtPrecision },
      crossing, slippageBps,
    );
    if (!q) return noPath(`no pool path from ${way.carrier} to ${output.symbol} on Telos`);
    expected = quotedUnits(q);
    decimals = q.decimals;
    least = lessSlippage(expected, slippageBps);
    if (least <= 0n) return no('the swap gives nothing at this amount');
    const off = await offMarket(job, SETTLEMENT_CHAIN,
      { token: net.token(SETTLEMENT_CHAIN, way.carrier), units: crossing, precision: carrierPrecision },
      { token: bought, units: expected, precision: decimals }, true);
    if (off) return off;
    if (target.id !== SETTLEMENT_CHAIN) {
      const outbound = net.route(output.symbol, SETTLEMENT_CHAIN, target.id)!;
      if (!outbound.open) return no(outbound.reason ?? `${output.symbol} to ${target.name} is closed`);
      if (outbound.precision !== decimals) return no(`${output.symbol} on Telos and on ${target.name} differ in precision`);
      if (least < BigInt(outbound.min)) return no(`the least out ${outFmt(least, decimals)} is under ${target.name}'s minimum, ${outFmt(outbound.min, decimals)}`);
      if (least - courierFee < BigInt(outbound.min)) {
        return no(`the least out less the courier's fee, ${outFmt(least - courierFee, decimals)}, is under ${target.name}'s minimum, ${outFmt(outbound.min, decimals)}`);
      }
      if (outbound.max !== null && expected > BigInt(outbound.max)) return no(`at most ${outFmt(outbound.max, decimals)} goes to ${target.name} now`);
    }
    swaps.push({
      chain: SETTLEMENT_CHAIN, by: 'route.alcor', input: fmtCarrier(crossing),
      expected: assetText(expected, decimals, output.symbol), least: assetText(least, decimals, output.symbol),
      priceImpact: q.priceImpact, pools: q.pools,
    });
    const leg = target.id === SETTLEMENT_CHAIN ? recipient : legText(target, onLedger(target, recipient), courierFee);
    back = homeLeg;
    const order = (to: string) => `${to}|${assetText(least, decimals, output.symbol)}@${bought.contract}|${deadline}|${back}`;
    // To NEAR the account id rides after the leg's fee, as the withdrawal's memo
    // (`<domain>:0x<sha256>:<fee>:<account id>`): with it anyone may release
    // it for the owner. Left out when the order would not fit a transfer; then
    // the owner's wallet releases it.
    const named = isNear(target) ? order(`${domainOf(target)}:${onLedger(target, recipient)}:${courierFee}:${recipient}`) : null;
    // From an Antelope chain the vault's memo is `<telos account>:<memo>`, and the whole of it has to fit.
    const room = ROUTE_MEMO.maxBytes - (isAntelope(source) ? route.length + 1 : 0);
    const fits = named !== null && Buffer.byteLength(named) <= room;
    // The courier releases on NEAR only with the account's name: without it, a fee would pay for nothing.
    if (named && !fits && courierFee > 0n) return no(`the order naming the NEAR account would pass ${ROUTE_MEMO.maxBytes} bytes, and the courier releases only with the name: leave out courierFee and release it from the wallet`);
    memo = fits ? named! : order(leg);
    telosTo = route;
    telosMemo = memo;
    follow = 'the deposit on /v1/transfers: swap.status, then swap.onward[0] for the last leg';
    parts.push({ what: `${source.name} to Telos`, seconds: source.timing?.deposit?.seconds ?? 0 });
    parts.push({ what: 'the swap on Telos', seconds: SWAP_SECONDS });
    if (target.id !== SETTLEMENT_CHAIN) parts.push({ what: `Telos to ${target.name}`, seconds: target.timing?.withdrawal?.seconds ?? 0 });
  } else {
    // The carrier crosses as it is: a deposit to Telos, a withdrawal from it, or a hop through it.
    const hop = source.id !== SETTLEMENT_CHAIN && target.id !== SETTLEMENT_CHAIN;
    const refusal = crossingRefusal(net, way.carrier, source.id, target.id, crossing)
      ?? (hop ? wayBackRefusal(net, way.carrier, source, crossing) : null);
    if (refusal) return no(refusal);
    if (source.id !== SETTLEMENT_CHAIN) parts.push({ what: `${source.name} to Telos`, seconds: source.timing?.deposit?.seconds ?? 0 });
    if (target.id !== SETTLEMENT_CHAIN) parts.push({ what: `Telos to ${target.name}`, seconds: target.timing?.withdrawal?.seconds ?? 0 });

    let payee = onLedger(target, recipient);
    if (way.order === 'destination') {
      const route = routeOf(target.id)!;
      // As route.alcor there swaps: through the venues it lists, not every one Alcor's router knows (an old book on XPR).
      const q = await ctx.routeQuote(
        target.id, { contract: net.token(target.id, way.carrier).contract!, symbol: way.carrier, precision: carrierPrecision },
        { contract: output.contract!, symbol: output.symbol, precision: await precisionOf(net, ctx.read, target, output) },
        crossing, slippageBps,
      );
      if (!q) return noPath(`no pool path from ${way.carrier} to ${output.symbol} on ${target.name}`);
      expected = quotedUnits(q);
      decimals = q.decimals;
      least = lessSlippage(expected, slippageBps);
      if (least <= 0n) return no('the swap gives nothing at this amount');
      const off = await offMarket(job, target.id,
        { token: net.token(target.id, way.carrier), units: crossing, precision: carrierPrecision },
        { token: output, units: expected, precision: decimals }, true);
      if (off) return off;
      swaps.push({
        chain: target.id, by: 'route.alcor', input: fmtCarrier(crossing),
        expected: assetText(expected, decimals, output.symbol), least: assetText(least, decimals, output.symbol),
        priceImpact: q.priceImpact, pools: q.pools,
      });
      // Never swapped, what arrived goes to the recipient as it is: `back` left out is `to`.
      back = recipient;
      memo = `${recipient}|${assetText(least, decimals, output.symbol)}@${output.contract}|${deadline}`;
      payee = route;
      parts.push({ what: `the swap on ${target.name}`, seconds: SWAP_SECONDS });
    } else {
      expected = crossing;
      least = crossing;
      decimals = carrierPrecision;
      const onward = net.route(way.carrier, SETTLEMENT_CHAIN, target.id);
      if (courierFee > 0n && onward && crossing - courierFee < BigInt(onward.min)) {
        return no(`${fmtCarrier(crossing)} less the courier's fee is under ${target.name}'s minimum, ${fmtCarrier(BigInt(onward.min))}`);
      }
    }

    // What the far side pays out with: the swap order there, or on NEAR the account's name. The withdrawal
    // carries only its sha256 and the vault's `release` takes the name, so with it anyone can release it
    // for the owner.
    const farMemo = memo ?? (isNear(target) ? recipient : null);
    if (source.id === SETTLEMENT_CHAIN) {
      // A withdrawal, `<domain>:<recipient>[:<fee>[:<memo>]]`.
      telosTo = ctx.settlement.bridge;
      telosMemo = farMemo ? `${domainOf(target)}:${payee}:${courierFee}:${farMemo}` : legText(target, payee, courierFee);
      follow = memo ? 'the withdrawal on /v1/transfers: its swap, once paid out to route.alcor' : 'the withdrawal on /v1/transfers';
    } else if (!hop) {
      telosTo = recipient;
      telosMemo = '';
      follow = 'the deposit on /v1/transfers';
    } else {
      // A hop: where it goes, with the courier's fee, where it goes back to, and the memo the far side pays out with.
      if (!ctx.settlement.hop) return no('bridgehop is not deployed on Telos');
      telosTo = ctx.settlement.hop;
      telosMemo = `${legText(target, payee, courierFee)}|${homeLeg}${farMemo ? `|${farMemo}` : ''}`;
      follow = memo ? 'the hop on /v1/hops/<deposit key>: its swap, then delivered' : 'the hop on /v1/hops/<deposit key>';
    }
  }

  const lost = await journeyOffMarket(job, expected, decimals);
  if (lost) return lost;

  // --- what the user signs ------------------------------------------------------------------
  let sign: Sign;
  if (isAntelope(source)) {
    const vault = source.id === SETTLEMENT_CHAIN ? ctx.settlement.bridge : source.contracts?.vault ?? null;
    if (!vault) return no(`no vault on ${source.name}`);
    // To Telos the vault's memo is `<telos account>[:<memo>]`; on Telos itself it is the withdrawal's own.
    const toBridge = source.id === SETTLEMENT_CHAIN ? telosMemo : telosMemo ? `${telosTo}:${telosMemo}` : telosTo;
    sign = {
      kind: 'actions',
      chain: source.id,
      actions: [
        // book.alcor pays only an account with a balance row of what it buys; `open` is nothing when there is one.
        ...(intoBook ? [{
          account: carrier.contract!, name: 'open' as const,
          data: { owner: sender, symbol: `${carrierPrecision},${carrier.symbol}`, ram_payer: sender },
        }] : []),
        ...swapTransfers.map((t): Transfer => ({
          account: t.tokenContract, name: 'transfer', data: { from: sender, to: t.to, quantity: t.quantity, memo: t.memo },
        })),
        { account: carrier.contract!, name: 'transfer', data: { from: sender, to: vault, quantity: fmtCarrier(crossing), memo: toBridge } },
      ],
    };
  } else {
    const deposit = net.route(way.carrier, source.id, SETTLEMENT_CHAIN)?.how.deposit;
    sign = {
      kind: 'deposit', chain: source.id, vault: source.contracts?.vault ?? null,
      token: deposit?.token ?? null,
      ...(isSui(source) ? { coinType: deposit?.coinType ?? null } : {}),
      ...(isNear(source) ? { nearToken: deposit?.nearToken ?? null } : {}),
      telosTo, refundTo: sender, memo: telosMemo,
    };
  }
  for (const m of sign.kind === 'actions' ? sign.actions.flatMap((a) => (a.name === 'transfer' ? [a.data.memo] : [])) : [sign.memo]) {
    const bytes = Buffer.byteLength(m);
    if (bytes > ROUTE_MEMO.maxBytes) return no(`a memo is ${bytes} bytes, over ${ROUTE_MEMO.maxBytes}`);
  }

  // What the recipient gets: the courier's fee comes out of the last leg.
  expected -= courierFee;
  least -= courierFee;

  return {
    possible: true as const,
    from: {
      chain: source.id, symbol: input.symbol, contract: input.contract,
      amount: decimalAmount(job.amountIn, job.precision), raw: job.amountIn.toString(), precision: job.precision,
    },
    to: {
      chain: target.id, symbol: output.symbol, contract: output.contract, recipient,
      expected: decimalAmount(expected, decimals), least: decimalAmount(least, decimals), raw: expected.toString(), precision: decimals,
    },
    /** The bridge's token that crosses, and how much of it. */
    carried: { symbol: way.carrier, amount: decimalAmount(crossing, carrierPrecision) },
    /** Every swap on the way, in order. */
    swaps,
    priceImpact: combinedImpact(swaps),
    slippageBps,
    /** What the swap at the source gives above its least: it stays with the sender there. */
    leftover,
    deadline,
    memo,
    back,
    sign,
    /** What the last leg pays the courier, in the token out, already out of `to`; null when it pays none. */
    courierFee: courierFee > 0n ? decimalAmount(courierFee, decimals) : null,
    /**
     * Who finishes the last leg: on an Antelope chain the relayer; on an EVM
     * chain the courier when the leg pays it, else the user from their own
     * wallet.
     */
    release: target.id === SETTLEMENT_CHAIN ? null : isAntelope(target) || relayerPaid(target) ? 'relayer' : courierFee > 0n ? 'courier' : 'user',
    eta: { seconds: parts.reduce((a, p) => a + p.seconds, 0), parts },
    follow,
  };
}

/** book.alcor's markets on every Antelope chain that lists one and that `rpcOf` reaches, by chain id. */
export function antelopeBooks(rpcOf: (chain: string) => RpcEndpoints | null): Partial<Record<string, BookReader>> {
  const books: Partial<Record<string, BookReader>> = {};
  for (const [chain, swaps] of Object.entries(ANTELOPE_SWAPS)) {
    const rpc = rpcOf(chain);
    if (swaps.book && rpc) books[chain] = chainBook(rpc, swaps.book);
  }
  return books;
}

/**
 * route.alcor's swap on a chain as the executor there makes it
 * (src/swap/route.ts): Alcor's router asked for the shape bridgeroute sends,
 * through its venues, in one step or two.
 */
export function routeQuoter(): RouteQuoter {
  const swaps = new Map<string, ReturnType<typeof routeSwap>>();
  return async (chain, input, output, amount, slippageBps) => {
    if (!swaps.has(chain)) swaps.set(chain, routeSwap(chain));
    const q = await swaps.get(chain)!(input, output, amount, BigInt(slippageBps));
    if (!q) return null;
    return {
      output: decimalAmount(q.out, output.precision),
      decimals: output.precision,
      priceImpact: q.priceImpact.toFixed(2),
      pools: q.steps.flatMap((s) => s.pools),
      transfers: [],
    };
  };
}

/**
 * Alcor's router on `chain`, exactIn, for `receiver` — as the user's own swap
 * at the source is built, and route.alcor's on chains with no book. Null
 * when it has no path: no route in its answer, a 400 (`Unknown token` for a
 * token no pool holds) or a 404 (`No route`). A 5xx or a network failure is
 * thrown — that is Alcor failing, not an answer.
 */
export const alcorQuote: Quoter = async (chain, input, output, amount, receiver, slippageBps, books = true) => {
  const swaps = ANTELOPE_SWAPS[chain];
  if (!swaps) return null;
  const q = new URLSearchParams({
    tradeType: 'exactIn', input, output, amount, slippage: String(slippageBps / 100), receiver, maxHops: '3',
  });
  if (!books) q.set('orderbook', 'false');
  let answer;
  try {
    answer = await fetchJson(`${swaps.alcorApi}/api/v3/swapRouter/getRoute?${q}`);
  } catch (err) {
    if (err instanceof HttpError && (err.status === 400 || err.status === 404)) return null;
    throw err;
  }
  if (answer.error || !answer.routes?.length || !answer.output?.amount) return null;
  return {
    output: String(answer.output.amount),
    decimals: Number(answer.output.decimals),
    priceImpact: String(answer.priceImpact ?? ''),
    pools: (answer.routes as { hops?: { pool: number }[] }[]).flatMap((x) => (x.hops ?? []).map((h) => Number(h.pool))),
    transfers: (answer.transfers ?? []) as RouteTransfer[],
  };
};
