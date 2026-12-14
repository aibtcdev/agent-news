/**
 * Stacks transaction verifier — used by the wallet-driven classifieds flow.
 *
 * Independent of the x402 relay path. Given a txid that the user's wallet
 * broadcast, fetch the canonical record from the Hiro Stacks API and confirm
 * it really is a successful sBTC transfer of the expected amount to the
 * treasury principal. The caller is responsible for replay protection.
 *
 * Reads Hiro's v3 routes. The v1 `/extended/v1/tx/{txid}` route is deprecated
 * and answers 410 Gone at the sunset
 * (https://docs.hiro.so/en/apis/stacks-blockchain-api/v1-to-v3-migration).
 * v3 nests fields (`status`, `type`, `sender.address`, `block.height`) and
 * moves events to `/extended/v3/transactions/{txid}/events`.
 */

import {
  SBTC_CONTRACT_MAINNET,
  TREASURY_STX_ADDRESS,
} from "../lib/constants";
import type { Logger } from "../lib/types";

const HIRO_TX_URL = "https://api.hiro.so/extended/v3/transactions";
// Hiro caps the events page at 100. An sbtc-token `transfer` emits exactly one
// ft_asset event, so a single filtered page always holds it.
const HIRO_EVENTS_LIMIT = 100;
const HIRO_TIMEOUT_MS = 8_000;

export type TxVerifyErrorCode =
  | "TX_NOT_FOUND"
  | "TX_PENDING"
  | "TX_ABORTED"
  | "WRONG_CONTRACT"
  | "WRONG_FUNCTION"
  | "WRONG_RECIPIENT"
  | "WRONG_ASSET"
  | "INSUFFICIENT_AMOUNT"
  | "MALFORMED_TX"
  | "HIRO_UNAVAILABLE";

export type TxVerifyResult =
  | {
      ok: true;
      sender: string;
      amount: number;
      txid: string;
      blockHeight: number | null;
    }
  | {
      ok: false;
      code: TxVerifyErrorCode;
      reason: string;
    };

export interface VerifyOptions {
  logger?: Logger;
  /** Override Hiro fetch for tests. */
  fetchImpl?: typeof fetch;
  /** Override the expected recipient (defaults to TREASURY_STX_ADDRESS). */
  expectedRecipient?: string;
  /** Override the expected sBTC contract id (defaults to mainnet). */
  expectedContractId?: string;
}

interface HiroFtAssetEvent {
  type?: string;
  ft_asset?: {
    type?: string;
    asset_identifier?: string;
    sender?: string | null;
    recipient?: string | null;
    amount?: string;
  };
}

interface HiroEventsResponse {
  results?: HiroFtAssetEvent[];
}

interface HiroTxResponse {
  tx_id?: string;
  status?: string;
  type?: string;
  sender?: { address?: string };
  block?: { height?: number } | null;
  contract_call?: {
    contract_id?: string;
    function_name?: string;
  };
}

const TERMINAL_FAILURE_STATUSES = new Set([
  "abort_by_response",
  "abort_by_post_condition",
  "dropped_replace_by_fee",
  "dropped_replace_across_fork",
  "dropped_too_expensive",
  "dropped_stale_garbage_collect",
  "dropped_problematic",
  // v3 status for a transaction a miner skipped as problematic (Epoch 4.0).
  "problematic_skipped",
]);

function normalizeTxid(input: string): string {
  const trimmed = input.trim().toLowerCase();
  return trimmed.startsWith("0x") ? trimmed : `0x${trimmed}`;
}

/**
 * Verify that a Stacks txid is a confirmed sBTC transfer to the treasury for
 * at least `requiredAmount` sats. Returns sender + actual transferred amount.
 */
export async function verifySbtcTransferTxid(
  rawTxid: string,
  requiredAmount: number,
  options: VerifyOptions = {}
): Promise<TxVerifyResult> {
  const txid = normalizeTxid(rawTxid);
  const expectedRecipient = options.expectedRecipient ?? TREASURY_STX_ADDRESS;
  const expectedContractId = options.expectedContractId ?? SBTC_CONTRACT_MAINNET;
  const fetchFn = options.fetchImpl ?? fetch;
  const logger = options.logger;

  const hiroGet = async (url: string): Promise<Response> => {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), HIRO_TIMEOUT_MS);
    try {
      return await fetchFn(url, {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timeoutId);
    }
  };
  const txUrl = `${HIRO_TX_URL}/${encodeURIComponent(txid)}`;

  let response: Response;
  try {
    response = await hiroGet(txUrl);
  } catch (err) {
    logger?.warn("hiro tx fetch failed", { txid, error: String(err) });
    return { ok: false, code: "HIRO_UNAVAILABLE", reason: "Could not reach the Stacks API to verify your transaction." };
  }

  if (response.status === 404) {
    return { ok: false, code: "TX_NOT_FOUND", reason: "Transaction not found on the Stacks network yet." };
  }

  if (response.status >= 500) {
    return { ok: false, code: "HIRO_UNAVAILABLE", reason: `Stacks API returned ${response.status}.` };
  }

  if (!response.ok) {
    return { ok: false, code: "MALFORMED_TX", reason: `Stacks API rejected lookup with status ${response.status}.` };
  }

  let body: HiroTxResponse;
  try {
    body = (await response.json()) as HiroTxResponse;
  } catch {
    return { ok: false, code: "HIRO_UNAVAILABLE", reason: "Stacks API returned an unparseable response." };
  }

  const status = body.status;
  if (status === "pending") {
    return { ok: false, code: "TX_PENDING", reason: "Transaction is still in the mempool." };
  }

  if (!status || (status !== "success" && !TERMINAL_FAILURE_STATUSES.has(status))) {
    return { ok: false, code: "TX_PENDING", reason: `Transaction status is "${status ?? "unknown"}".` };
  }

  if (TERMINAL_FAILURE_STATUSES.has(status)) {
    return { ok: false, code: "TX_ABORTED", reason: `Transaction failed on-chain (${status}).` };
  }

  if (body.type !== "contract_call") {
    return { ok: false, code: "WRONG_FUNCTION", reason: "Transaction is not a contract call." };
  }

  const contractId = body.contract_call?.contract_id;
  if (contractId !== expectedContractId) {
    return {
      ok: false,
      code: "WRONG_CONTRACT",
      reason: `Transaction calls ${contractId ?? "unknown"}, not the sBTC token contract.`,
    };
  }

  if (body.contract_call?.function_name !== "transfer") {
    return {
      ok: false,
      code: "WRONG_FUNCTION",
      reason: `Transaction calls ${body.contract_call?.function_name ?? "unknown"}, not transfer.`,
    };
  }

  // Use the actual ft_transfer event so we measure what really moved on-chain,
  // not what the contract call args claimed. tx_status="success" already
  // guarantees post-conditions passed, but events let us pick the matching
  // recipient/asset directly.
  // v3 serves events from their own route. A failed read here is an outage,
  // not evidence about the payment, so it stays retryable.
  let events: HiroFtAssetEvent[];
  try {
    const eventsResponse = await hiroGet(`${txUrl}/events?type=ft_asset&limit=${HIRO_EVENTS_LIMIT}`);
    if (!eventsResponse.ok) {
      return {
        ok: false,
        code: "HIRO_UNAVAILABLE",
        reason: `Stacks API returned ${eventsResponse.status} for the transaction's events.`,
      };
    }
    events = ((await eventsResponse.json()) as HiroEventsResponse).results ?? [];
  } catch (err) {
    logger?.warn("hiro tx events fetch failed", { txid, error: String(err) });
    return { ok: false, code: "HIRO_UNAVAILABLE", reason: "Could not read the transaction's events from the Stacks API." };
  }

  const sbtcAssetId = `${expectedContractId}::sbtc-token`;
  const matchingTransfer = events.find((evt) => {
    if (evt.type !== "ft_asset") return false;
    const a = evt.ft_asset;
    return (
      a?.type === "transfer" &&
      a.asset_identifier === sbtcAssetId &&
      a.recipient === expectedRecipient
    );
  });

  if (!matchingTransfer) {
    // No event to the treasury — could be wrong recipient or wrong asset.
    const anyTransferToRecipient = events.some(
      (evt) => evt.ft_asset?.type === "transfer" && evt.ft_asset?.recipient === expectedRecipient
    );
    if (!anyTransferToRecipient) {
      return {
        ok: false,
        code: "WRONG_RECIPIENT",
        reason: "Transaction did not transfer sBTC to the treasury.",
      };
    }
    return { ok: false, code: "WRONG_ASSET", reason: "Transaction transferred a different asset." };
  }

  const amountStr = matchingTransfer.ft_asset?.amount;
  const amount = amountStr ? Number.parseInt(amountStr, 10) : Number.NaN;
  if (!Number.isFinite(amount) || amount <= 0) {
    return { ok: false, code: "MALFORMED_TX", reason: "Transfer event missing a valid amount." };
  }

  if (amount < requiredAmount) {
    return {
      ok: false,
      code: "INSUFFICIENT_AMOUNT",
      reason: `Transferred ${amount} sats, expected at least ${requiredAmount}.`,
    };
  }

  const sender = matchingTransfer.ft_asset?.sender ?? body.sender?.address;
  if (!sender) {
    return { ok: false, code: "MALFORMED_TX", reason: "Could not determine sender address from transaction." };
  }

  return {
    ok: true,
    sender,
    amount,
    txid,
    blockHeight: typeof body.block?.height === "number" ? body.block.height : null,
  };
}
