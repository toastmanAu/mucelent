import { ccc } from "@ckb-ccc/core";
import {
  REGISTRY_PREFIX_HEX, decodeRegistryData, encodeRegistryData, isFetchableRegistryUrl, type Lookup, type RegistryRecord,
} from "./registry.js";
import { FEE_RATE, MAX_FEE_SHANNONS } from "./topup.js";

export { ccc };

const MAX_OWN_PAGES = 10;

export interface RegistrationTx {
  signed: ccc.Transaction;
  fee: bigint;
  /** Serialized size + 4 (the tx's offset entry in a block). */
  size: number;
  capacity: bigint;
  replaced: ccc.OutPoint[];
}

/** The signer's own live MUCPROV1 cells for `id` (no type script). Bounded, never resends "0x". */
export async function findOwnRegistryCells(client: ccc.Client, lock: ccc.Script, id: string): Promise<ccc.Cell[]> {
  const found: ccc.Cell[] = [];
  let after: string | undefined;
  for (let page = 0; page < MAX_OWN_PAGES; page++) {
    const res = await client.findCellsPagedNoCache(
      {
        script: lock,
        scriptType: "lock",
        scriptSearchMode: "exact",
        filter: { outputData: REGISTRY_PREFIX_HEX, outputDataSearchMode: "prefix" },
        withData: true,
      },
      "asc",
      100,
      after,
    );
    if (res.cells.length === 0) break;
    for (const cell of res.cells) {
      if (cell.cellOutput.type !== undefined || !cell.cellOutput.lock.eq(lock)) continue;
      if (decodeRegistryData(cell.outputData)?.id === id) found.push(cell);
    }
    if (res.lastCursor === "0x" || res.lastCursor === "") break;
    after = res.lastCursor;
  }
  return found;
}

/**
 * Pre-broadcast guard, like checkTopupTx. Every input is read from its source transaction
 * (whose hash must equal the out point) and must be the signer's own type-less cell: plain
 * (empty data) or one of `replaced`, whose PROVEN data must be a MUCPROV1 record for `id`. Output 0 must be exactly the registry cell; the rest plain
 * change to the signer. Returns the fee in shannons.
 */
export async function checkRegistrationTx(
  tx: ccc.Transaction,
  client: ccc.Client,
  lock: ccc.Script,
  id: string,
  data: ccc.Hex,
  capacity: bigint,
  replaced: readonly ccc.OutPoint[],
): Promise<bigint> {
  if (decodeRegistryData(data)?.id !== id) throw new Error("registry output data is not for this id");
  const [first, ...rest] = tx.outputs;
  if (!first || first.capacity !== capacity || !first.lock.eq(lock) || first.type !== undefined) {
    throw new Error("unexpected registry output");
  }
  if (tx.outputsData[0] !== data) throw new Error("unexpected registry output data");
  if (rest.some((o, i) => !o.lock.eq(lock) || o.type !== undefined || tx.outputsData[i + 1] !== "0x")) {
    throw new Error("unexpected change output");
  }
  if (tx.inputs.length === 0) throw new Error("no inputs");

  let inputs = 0n;
  for (const input of tx.inputs) {
    const { txHash, index } = input.previousOutput;
    const res = await client.getTransaction(txHash);
    if (!res || res.transaction.hash() !== txHash) throw new Error("input source tx could not be proven");
    const cell = res.transaction.outputs[Number(index)];
    const cellData = res.transaction.outputsData[Number(index)] ?? "0x";
    if (!cell || !cell.lock.eq(lock) || cell.type !== undefined) throw new Error("input is not the signer's own cell");
    const isReplaced = replaced.some((op) => op.eq(input.previousOutput));
    if (isReplaced) {
      // The out point came from the indexer: only the proven source tx says what the cell holds.
      if (decodeRegistryData(cellData)?.id !== id) throw new Error(`replaced input is not a MUCPROV1 cell for ${id}`);
    } else if (cellData !== "0x") {
      throw new Error("input carries data but is not a replaced registry cell");
    }
    inputs += cell.capacity;
  }
  const outputs = tx.outputs.reduce((sum, o) => sum + o.capacity, 0n);
  const fee = inputs - outputs;
  const size = BigInt(tx.toBytes().length + 4);
  const required = (size * FEE_RATE + 999n) / 1000n;
  if (fee < required) throw new Error(`fee ${fee} below required ${required}`);
  if (fee >= MAX_FEE_SHANNONS) throw new Error(`fee ${fee} is 0.01 CKB or more`);
  return fee;
}

/**
 * Builds and signs (does not send) a registration: one MUCPROV1 cell under the signer's lock,
 * no type script, capacity = CCC's occupied size. Any live MUCPROV1 cell of the same signer with
 * the same id is consumed, so re-registering replaces instead of piling up cells.
 */
export async function buildRegistrationTx(
  signer: ccc.SignerCkbPrivateKey,
  record: RegistryRecord,
): Promise<RegistrationTx> {
  const lock = (await signer.getRecommendedAddressObj()).script;
  const data = encodeRegistryData(record);
  const capacity = ccc.fixedPointFrom(
    ccc.CellAny.from({ cellOutput: { capacity: 0n, lock }, outputData: data }).occupiedSize,
  );
  const old = await findOwnRegistryCells(signer.client, lock, record.id);

  const tx = ccc.Transaction.from({ outputs: [{ capacity, lock }], outputsData: [data] });
  for (const cell of old) tx.addInput({ previousOutput: cell.outPoint, cellOutput: cell.cellOutput, outputData: cell.outputData });
  // completeInputsByCapacity only collects empty-data cells, so other registry cells stay put.
  await tx.completeInputsByCapacity(signer);
  // No manual witness pad: SignerCkbPrivateKey's prepareTransaction places the 65-byte placeholder.
  await tx.completeFeeBy(signer, FEE_RATE);
  const signed = await signer.signTransaction(tx);
  const replaced = old.map((c) => c.outPoint);
  const fee = await checkRegistrationTx(signed, signer.client, lock, record.id, data, capacity, replaced);
  return { signed, fee, size: signed.toBytes().length + 4, capacity, replaced };
}

/**
 * The url a provider registers (M-5): its own `/info.public_url` if given, else the
 * `--provider-url` it was reached at. Either way it must be https on a host that resolves only to
 * public addresses, because the site's registry reader refuses anything else (a loopback or
 * private url would register a cell that is silently never listed).
 */
export async function registrationUrl(
  info: Record<string, unknown>,
  providerUrl: string,
  lookup?: Lookup,
): Promise<string> {
  const raw = typeof info.public_url === "string" ? info.public_url : providerUrl;
  const url = raw.replace(/\/+$/, "");
  const https = /^https:\/\//i.test(url);
  if (!https || !(await isFetchableRegistryUrl(url, { allowLoopback: false, lookup }))) {
    throw new Error(`the registered url must be an https URL on a public host (got ${url.slice(0, 200)}); set public_url in the provider config`);
  }
  return url;
}
