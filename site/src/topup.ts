import { ccc } from "@ckb-ccc/core";

export const TOPUP_SHANNONS = 100_000_000_000n; // 1,000 CKB
export const FEE_RATE = 1200n; // shannons per 1,000 bytes
export const MAX_FEE_SHANNONS = 1_000_000n; // 0.01 CKB, exclusive
export const FAUCET_URL = "https://faucet.nervos.org";
const MAX_ADDRESS_LENGTH = 1000;
// bech32 data characters (lowercase only; mixed case is invalid bech32 anyway)
const TESTNET_ADDRESS = /^ckt1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]+$/;

/**
 * The top-up failed before anything could have reached a node: input collection, fee
 * completion, signing or the pre-broadcast guard threw. Only this kind of failure may release
 * a limit reservation.
 */
export class PreBroadcastError extends Error {
  override name = "PreBroadcastError";
}

/**
 * The tx may have reached a node, but the node's answer does not prove it: sendTransaction
 * returned a hash other than the one we signed. The reservation must stay.
 */
export class UncertainBroadcastError extends Error {
  override name = "UncertainBroadcastError";
  constructor(
    message: string,
    readonly signedHash: ccc.Hex,
  ) {
    super(message);
  }
}

export interface Faucet {
  /** Send 1,000 CKB to `lock`. Throws PreBroadcastError when provably nothing was sent. */
  send(lock: ccc.Script): Promise<ccc.Hex>;
}

/** A 33-byte compressed secp256k1 key as lowercase hex without 0x, or null. */
export function normalizeNodePubkey(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const m = /^(?:0[xX])?(0[23][0-9a-fA-F]{64})$/.exec(value);
  return m ? m[1]!.toLowerCase() : null;
}

/** The lock of a testnet (ckt1) address that can hold a 1,000 CKB cell, or null. */
export async function parseTestnetAddress(value: unknown, client: ccc.Client): Promise<ccc.Script | null> {
  if (typeof value !== "string" || value.length > MAX_ADDRESS_LENGTH || !TESTNET_ADDRESS.test(value)) {
    return null;
  }
  try {
    const addr = await ccc.Address.fromString(value, client);
    if (addr.prefix !== "ckt") return null;
    const occupied = BigInt(ccc.CellOutput.from({ capacity: TOPUP_SHANNONS, lock: addr.script }).occupiedSize);
    if (ccc.fixedPointFrom(occupied) > TOPUP_SHANNONS) return null;
    return addr.script;
  } catch {
    return null;
  }
}

function hasNoType(o: ccc.CellOutput): boolean {
  return o.type === undefined;
}

/**
 * Pre-broadcast guard. Recomputes the fee from proven input cells (each read from its source
 * transaction, whose hash must match the out point: SIGHASH_ALL commits only to out points, so
 * a node that understated an input would turn the difference into fee) and the serialized
 * size, and checks the outputs are exactly the top-up plus change back to the faucet.
 * Returns the fee in shannons.
 */
export async function checkTopupTx(
  tx: ccc.Transaction,
  client: ccc.Client,
  faucetLock: ccc.Script,
  recipientLock: ccc.Script,
): Promise<bigint> {
  const [first, ...rest] = tx.outputs;
  if (!first || first.capacity !== TOPUP_SHANNONS || !first.lock.eq(recipientLock) || !hasNoType(first)) {
    throw new Error("unexpected top-up output");
  }
  if (tx.outputsData.some((d) => d !== "0x")) throw new Error("unexpected output data");
  if (rest.some((o) => !o.lock.eq(faucetLock) || !hasNoType(o))) throw new Error("unexpected change output");
  if (tx.inputs.length === 0) throw new Error("no inputs");

  let inputs = 0n;
  for (const input of tx.inputs) {
    const { txHash, index } = input.previousOutput;
    const res = await client.getTransaction(txHash);
    if (!res || res.transaction.hash() !== txHash) throw new Error("input source tx could not be proven");
    const cell = res.transaction.outputs[Number(index)];
    if (!cell || !cell.lock.eq(faucetLock) || !hasNoType(cell)) throw new Error("input is not a plain faucet cell");
    inputs += cell.capacity;
  }
  const outputs = tx.outputs.reduce((sum, o) => sum + o.capacity, 0n);
  const fee = inputs - outputs;
  const size = BigInt(tx.toBytes().length + 4); // +4: the tx's offset entry in a block
  const required = (size * FEE_RATE + 999n) / 1000n;
  if (fee < required) throw new Error(`fee ${fee} below required ${required}`);
  if (fee >= MAX_FEE_SHANNONS) throw new Error(`fee ${fee} is 0.01 CKB or more`);
  return fee;
}

export function createFaucet(signer: ccc.SignerCkbPrivateKey): Faucet {
  return {
    async send(lock) {
      let signed: ccc.Transaction;
      try {
        const faucetLock = (await signer.getRecommendedAddressObj()).script;
        const tx = ccc.Transaction.from({ outputs: [{ capacity: TOPUP_SHANNONS, lock }], outputsData: ["0x"] });
        await tx.completeInputsByCapacity(signer);
        // No manual witness pad: SignerCkbPrivateKey's prepareTransaction (run inside
        // completeFeeBy) places its own 65-byte placeholder, so the size is already exact.
        await tx.completeFeeBy(signer, FEE_RATE);
        signed = await signer.signTransaction(tx);
        await checkTopupTx(signed, signer.client, faucetLock, lock);
      } catch (e) {
        throw new PreBroadcastError(`top-up failed before broadcast: ${e instanceof Error ? e.message : String(e)}`, {
          cause: e,
        });
      }
      // Anything thrown from here on is ambiguous: the node may have accepted the tx.
      const signedHash = signed.hash();
      let answered: ccc.Hex;
      try {
        answered = await signer.client.sendTransaction(signed);
      } catch (e) {
        // Timeout, hang-up, or a rejection we cannot tell apart from one: keep the hash.
        const msg = e instanceof Error ? e.message : String(e);
        throw new UncertainBroadcastError(`send failed after signing: ${msg}`, signedHash);
      }
      if (answered !== signedHash) {
        throw new UncertainBroadcastError(`node answered tx hash ${answered}, signed ${signedHash}`, signedHash);
      }
      return signedHash;
    },
  };
}

/** Runs async sections one at a time, in arrival order. */
export class Mutex {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.tail.then(fn);
    this.tail = result.catch(() => undefined);
    return result;
  }
}
