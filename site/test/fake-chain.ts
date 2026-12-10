import { ccc } from "@ckb-ccc/core";

/**
 * A testnet client whose chain-facing calls are answered from memory, so CCC's real
 * transaction building, fee completion and signing run with no RPC and nothing is broadcast.
 *
 * ClientJsonRpc defines its RPC methods as INSTANCE PROPERTIES (`x = this.buildSender(...)`),
 * so a prototype `override` method is shadowed and the real RPC runs. The answers below are
 * therefore class fields, which are initialised after the base constructor and win.
 * `fallbacks: []` matters too: a `url` alone keeps CCC's public testnet fallbacks.
 * test/setup.ts additionally refuses any non-loopback fetch.
 */
export class FakeChainClient extends ccc.ClientPublicTestnet {
  readonly txs = new Map<string, ccc.Transaction>();
  readonly live: ccc.Cell[] = [];
  readonly sent: ccc.Transaction[] = [];
  sendError: Error | undefined;
  /** Replace a source transaction answer, to simulate a node that lies about input cells. */
  lie: ((tx: ccc.Transaction) => ccc.Transaction) | undefined;

  constructor() {
    super({ url: "http://127.0.0.1:9/never-used", fallbacks: [] });
  }

  /** Create a source tx paying `capacities` to `lock` and register its cells as live. */
  fund(lock: ccc.Script, capacities: bigint[]): void {
    const src = ccc.Transaction.from({
      inputs: [{ previousOutput: { txHash: "0x" + "ab".repeat(32), index: this.txs.size } }],
      outputs: capacities.map((capacity) => ({ capacity, lock })),
      outputsData: capacities.map(() => "0x"),
    });
    const hash = src.hash();
    this.txs.set(hash, src);
    src.outputs.forEach((cellOutput, index) => {
      this.live.push(ccc.Cell.from({ outPoint: { txHash: hash, index }, cellOutput, outputData: "0x" }));
    });
  }

  override findCellsPagedNoCache = async (
    key: ccc.ClientIndexerSearchKeyLike,
    _order?: "asc" | "desc",
    _limit?: ccc.NumLike,
    after?: string,
  ): Promise<ccc.ClientFindCellsResponse> => {
    if (after !== undefined && after !== "" && after !== "0x") return { lastCursor: "0x", cells: [] };
    if (after === "0x") return { lastCursor: "0x", cells: [] };
    const script = ccc.Script.from(key.script);
    const cells = this.live.filter((c) => c.cellOutput.lock.eq(script));
    return { lastCursor: cells.length ? "0x01" : "0x", cells };
  };

  override getTransactionNoCache = async (
    txHash: ccc.HexLike,
  ): Promise<ccc.ClientTransactionResponse | undefined> => {
    const tx = this.txs.get(ccc.hexFrom(txHash));
    if (!tx) return undefined;
    const answer = this.lie ? this.lie(tx) : tx;
    return ccc.ClientTransactionResponse.from({ transaction: answer, status: "committed", blockNumber: 1n });
  };

  override getCellLiveNoCache = async (outPoint: ccc.OutPointLike): Promise<ccc.Cell | undefined> => {
    const op = ccc.OutPoint.from(outPoint);
    return this.live.find((c) => c.outPoint.eq(op));
  };

  override getFeeRateStatistics = async (): Promise<{ mean: ccc.Num; median: ccc.Num }> => ({
    mean: 1000n,
    median: 1000n,
  });

  /** When set, sendTransaction answers this hash instead of the tx's own (a misbehaving node). */
  answerHash: ccc.Hex | undefined;

  override sendTransactionNoCache = async (tx: ccc.TransactionLike): Promise<ccc.Hex> => {
    if (this.sendError) throw this.sendError;
    const t = ccc.Transaction.from(tx);
    this.sent.push(t);
    return this.answerHash ?? t.hash();
  };
}

/** A well-known throwaway key. Tests never reach a chain with it (see setup.ts). */
export const DUMMY_KEY = "0x" + "11".repeat(32);
