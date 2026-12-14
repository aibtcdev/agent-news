import { describe, expect, it, vi } from "vitest";
import { verifySbtcTransferTxid } from "../services/stacks-tx-verify";
import {
  CLASSIFIED_PRICE_SATS,
  SBTC_CONTRACT_MAINNET,
  TREASURY_STX_ADDRESS,
} from "../lib/constants";

const SAMPLE_TXID = "0x" + "ab".repeat(32);
const SENDER = "SP2C2QH2H2H2H2H2H2H2H2H2H2H2H2H2H2H2H2H2";
const SBTC_ASSET = `${SBTC_CONTRACT_MAINNET}::sbtc-token`;

// Shapes follow Hiro v3: GET /extended/v3/transactions/{txid} and
// GET /extended/v3/transactions/{txid}/events?type=ft_asset (checked live on a
// mainnet sbtc-token transfer).
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeTx(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tx_id: SAMPLE_TXID,
    status: "success",
    type: "contract_call",
    sender: { address: SENDER, nonce: 7 },
    block: { height: 123456 },
    event_count: 2,
    contract_call: {
      contract_id: SBTC_CONTRACT_MAINNET,
      function_name: "transfer",
    },
    ...overrides,
  };
}

function ftTransfer(recipient: string, amount: number, assetIdentifier = SBTC_ASSET) {
  return {
    event_index: 0,
    type: "ft_asset",
    ft_asset: {
      type: "transfer",
      asset_identifier: assetIdentifier,
      sender: SENDER,
      recipient,
      amount: String(amount),
    },
  };
}

const DEFAULT_EVENTS = [ftTransfer(TREASURY_STX_ADDRESS, CLASSIFIED_PRICE_SATS)];

/** Answers the tx route with `tx` and the events route with `events`. */
function hiro(
  tx: Response | Record<string, unknown> = makeTx(),
  events: Response | unknown[] = DEFAULT_EVENTS
) {
  return vi.fn<typeof fetch>().mockImplementation(async (input) => {
    const url = String(input);
    if (url.includes("/events")) {
      return events instanceof Response
        ? events
        : json({ total: events.length, limit: 100, cursor: { next: null }, results: events });
    }
    return tx instanceof Response ? tx : json(tx);
  });
}

describe("verifySbtcTransferTxid", () => {
  it("accepts a valid sBTC transfer to the treasury for the exact price", async () => {
    const result = await verifySbtcTransferTxid(SAMPLE_TXID, CLASSIFIED_PRICE_SATS, {
      fetchImpl: hiro(),
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.sender).toBe(SENDER);
      expect(result.amount).toBe(CLASSIFIED_PRICE_SATS);
      expect(result.txid).toBe(SAMPLE_TXID);
      expect(result.blockHeight).toBe(123456);
    }
  });

  it("reads Hiro's v3 transaction and events routes, not the retiring v1 /tx route", async () => {
    const fetchImpl = hiro();
    await verifySbtcTransferTxid(SAMPLE_TXID, CLASSIFIED_PRICE_SATS, { fetchImpl });

    const urls = fetchImpl.mock.calls.map(([input]) => String(input));
    expect(urls).toEqual([
      `https://api.hiro.so/extended/v3/transactions/${SAMPLE_TXID}`,
      `https://api.hiro.so/extended/v3/transactions/${SAMPLE_TXID}/events?type=ft_asset&limit=100`,
    ]);
    expect(urls.some((u) => u.includes("/extended/v1/"))).toBe(false);
  });

  it("normalizes a txid without 0x prefix", async () => {
    const without0x = SAMPLE_TXID.slice(2);
    const result = await verifySbtcTransferTxid(without0x, CLASSIFIED_PRICE_SATS, {
      fetchImpl: hiro(),
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.txid).toBe(SAMPLE_TXID);
  });

  it("returns TX_NOT_FOUND on 404", async () => {
    const result = await verifySbtcTransferTxid(SAMPLE_TXID, CLASSIFIED_PRICE_SATS, {
      fetchImpl: hiro(new Response("not found", { status: 404 })),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("TX_NOT_FOUND");
  });

  it("returns TX_PENDING when status is pending", async () => {
    const result = await verifySbtcTransferTxid(SAMPLE_TXID, CLASSIFIED_PRICE_SATS, {
      fetchImpl: hiro(makeTx({ status: "pending", block: undefined })),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("TX_PENDING");
  });

  it("returns TX_ABORTED on abort_by_post_condition", async () => {
    const result = await verifySbtcTransferTxid(SAMPLE_TXID, CLASSIFIED_PRICE_SATS, {
      fetchImpl: hiro(makeTx({ status: "abort_by_post_condition" })),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("TX_ABORTED");
  });

  it("returns TX_ABORTED on v3's problematic_skipped status", async () => {
    const result = await verifySbtcTransferTxid(SAMPLE_TXID, CLASSIFIED_PRICE_SATS, {
      fetchImpl: hiro(makeTx({ status: "problematic_skipped" })),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("TX_ABORTED");
  });

  it("returns WRONG_CONTRACT when contract_id differs", async () => {
    const result = await verifySbtcTransferTxid(SAMPLE_TXID, CLASSIFIED_PRICE_SATS, {
      fetchImpl: hiro(
        makeTx({ contract_call: { contract_id: "SP000.other-token", function_name: "transfer" } }),
        [] // contract mismatch caught before event matching anyway
      ),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("WRONG_CONTRACT");
  });

  it("returns WRONG_FUNCTION when function_name is not transfer", async () => {
    const result = await verifySbtcTransferTxid(SAMPLE_TXID, CLASSIFIED_PRICE_SATS, {
      fetchImpl: hiro(
        makeTx({ contract_call: { contract_id: SBTC_CONTRACT_MAINNET, function_name: "burn" } })
      ),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("WRONG_FUNCTION");
  });

  it("returns WRONG_RECIPIENT when no transfer event went to the treasury", async () => {
    const result = await verifySbtcTransferTxid(SAMPLE_TXID, CLASSIFIED_PRICE_SATS, {
      fetchImpl: hiro(makeTx(), [ftTransfer("SP000000000000000000002Q6VF78", CLASSIFIED_PRICE_SATS)]),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("WRONG_RECIPIENT");
  });

  it("returns WRONG_ASSET when the treasury received a different token", async () => {
    const result = await verifySbtcTransferTxid(SAMPLE_TXID, CLASSIFIED_PRICE_SATS, {
      fetchImpl: hiro(makeTx(), [
        ftTransfer(TREASURY_STX_ADDRESS, CLASSIFIED_PRICE_SATS, "SP000.other-token::other"),
      ]),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("WRONG_ASSET");
  });

  it("returns INSUFFICIENT_AMOUNT when transferred sats are below the price", async () => {
    const result = await verifySbtcTransferTxid(SAMPLE_TXID, CLASSIFIED_PRICE_SATS, {
      fetchImpl: hiro(makeTx(), [ftTransfer(TREASURY_STX_ADDRESS, CLASSIFIED_PRICE_SATS - 1)]),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("INSUFFICIENT_AMOUNT");
  });

  it("returns HIRO_UNAVAILABLE on 503 from the API", async () => {
    const result = await verifySbtcTransferTxid(SAMPLE_TXID, CLASSIFIED_PRICE_SATS, {
      fetchImpl: hiro(new Response("upstream error", { status: 503 })),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("HIRO_UNAVAILABLE");
  });

  it("returns HIRO_UNAVAILABLE when fetch throws", async () => {
    const result = await verifySbtcTransferTxid(SAMPLE_TXID, CLASSIFIED_PRICE_SATS, {
      fetchImpl: vi.fn<typeof fetch>().mockRejectedValue(new Error("network gone")),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("HIRO_UNAVAILABLE");
  });

  it("returns HIRO_UNAVAILABLE, not WRONG_RECIPIENT, when the events read fails", async () => {
    for (const events of [new Response("upstream error", { status: 503 }), new Response("{not json", { status: 200 })]) {
      const result = await verifySbtcTransferTxid(SAMPLE_TXID, CLASSIFIED_PRICE_SATS, {
        fetchImpl: hiro(makeTx(), events),
      });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("HIRO_UNAVAILABLE");
    }
  });

  it("accepts an overpayment", async () => {
    const result = await verifySbtcTransferTxid(SAMPLE_TXID, CLASSIFIED_PRICE_SATS, {
      fetchImpl: hiro(makeTx(), [ftTransfer(TREASURY_STX_ADDRESS, CLASSIFIED_PRICE_SATS * 2)]),
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.amount).toBe(CLASSIFIED_PRICE_SATS * 2);
  });
});
