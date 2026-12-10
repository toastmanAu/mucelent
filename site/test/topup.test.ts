import { ccc } from "@ckb-ccc/core";
import { beforeEach, describe, expect, it } from "vitest";
import {
  FEE_RATE,
  MAX_FEE_SHANNONS,
  Mutex,
  PreBroadcastError,
  TOPUP_SHANNONS,
  UncertainBroadcastError,
  checkTopupTx,
  createFaucet,
  normalizeNodePubkey,
  parseTestnetAddress,
} from "../src/topup.js";
import { DUMMY_KEY, FakeChainClient } from "./fake-chain.js";

const CKB = 100_000_000n;
const OTHER_KEY = "0x" + "33".repeat(32);

async function setup() {
  const client = new FakeChainClient();
  const signer = new ccc.SignerCkbPrivateKey(client, DUMMY_KEY);
  const faucetLock = (await signer.getRecommendedAddressObj()).script;
  const recipient = (await new ccc.SignerCkbPrivateKey(client, OTHER_KEY).getRecommendedAddressObj()).script;
  return { client, signer, faucetLock, recipient };
}

describe("test isolation", () => {
  it("a stock CCC client cannot reach the network from tests", async () => {
    const err = await new ccc.ClientPublicTestnet().getTip().then(
      () => undefined,
      (e: unknown) => e as Error & { cause?: unknown },
    );
    expect(`${String(err)} ${String(err?.cause)}`).toMatch(/network disabled in tests/);
  });
});

describe("normalizeNodePubkey", () => {
  const hex = "ab".repeat(32);
  it("accepts 02/03 compressed keys with or without 0x and lowercases them", () => {
    expect(normalizeNodePubkey("02" + hex)).toBe("02" + hex);
    expect(normalizeNodePubkey("0x03" + hex.toUpperCase())).toBe("03" + hex);
    expect(normalizeNodePubkey("0X02" + hex)).toBe("02" + hex);
  });
  it("rejects anything else", () => {
    for (const bad of ["04" + hex, "02" + hex.slice(2), "02" + hex + "00", "02" + "zz".repeat(32), "", 7, null, undefined]) {
      expect(normalizeNodePubkey(bad)).toBeNull();
    }
  });
});

describe("parseTestnetAddress", () => {
  let client: FakeChainClient;
  let recipient: ccc.Script;
  beforeEach(async () => ({ client, recipient } = await setup()));

  it("accepts a ckt1 address and returns its lock", async () => {
    const addr = ccc.Address.fromScript(recipient, client).toString();
    expect((await parseTestnetAddress(addr, client))?.eq(recipient)).toBe(true);
  });
  it("rejects a mainnet ckb1 address", async () => {
    const main = ccc.Address.fromScript(recipient, new ccc.ClientPublicMainnet()).toString();
    expect(main.startsWith("ckb1")).toBe(true);
    expect(await parseTestnetAddress(main, client)).toBeNull();
  });
  it("rejects garbage, non-strings and oversized input", async () => {
    for (const bad of ["ckt1qq", "hello", "", 42, null, "ckt1" + "q".repeat(2000)]) {
      expect(await parseTestnetAddress(bad, client)).toBeNull();
    }
  });
});

describe("createFaucet (CCC build against an in-memory chain)", () => {
  it("sends exactly 1,000 CKB to the recipient, change to the faucet, fee in bounds", async () => {
    const { client, signer, faucetLock, recipient } = await setup();
    client.fund(faucetLock, [5000n * CKB]);
    const hash = await createFaucet(signer).send(recipient);

    expect(client.sent).toHaveLength(1);
    const tx = client.sent[0]!;
    expect(hash).toBe(tx.hash());
    expect(tx.outputs[0]!.capacity).toBe(TOPUP_SHANNONS);
    expect(tx.outputs[0]!.lock.eq(recipient)).toBe(true);
    for (const o of tx.outputs.slice(1)) expect(o.lock.eq(faucetLock)).toBe(true);
    const fee = 5000n * CKB - tx.outputs.reduce((a, o) => a + o.capacity, 0n);
    const size = BigInt(tx.toBytes().length + 4);
    expect(fee).toBeGreaterThanOrEqual((size * FEE_RATE + 999n) / 1000n);
    expect(fee).toBeLessThan(MAX_FEE_SHANNONS);
    // No manual pad: the signed lock witness is the signer's own 65-byte signature.
    expect(ccc.WitnessArgs.fromBytes(tx.witnesses[0]!).lock?.length).toBe(2 + 65 * 2);
  });

  it("insufficient funds is a pre-broadcast failure and nothing is sent", async () => {
    const { client, signer, faucetLock, recipient } = await setup();
    client.fund(faucetLock, [500n * CKB]);
    await expect(createFaucet(signer).send(recipient)).rejects.toBeInstanceOf(PreBroadcastError);
    expect(client.sent).toHaveLength(0);
  });

  it("a node lying about an input's source tx is refused before broadcast", async () => {
    const { client, signer, faucetLock, recipient } = await setup();
    client.fund(faucetLock, [5000n * CKB]);
    // A consistent lie: the indexer AND get_transaction both present the 5,000 CKB cell as
    // 1,500 CKB, so CCC sizes change for 1,500 and ~3,500 CKB would silently become fee.
    // Only the source-tx hash check can see it.
    for (const cell of client.live) cell.cellOutput.capacity = 1500n * CKB;
    client.lie = (tx) =>
      ccc.Transaction.from({ ...tx, outputs: tx.outputs.map((o) => ({ ...o, capacity: 1500n * CKB })) });
    await expect(createFaucet(signer).send(recipient)).rejects.toBeInstanceOf(PreBroadcastError);
    expect(client.sent).toHaveLength(0);
  });

  it("a sendTransaction failure is NOT pre-broadcast: uncertain, carrying the signed hash", async () => {
    const { client, signer, faucetLock, recipient } = await setup();
    client.fund(faucetLock, [5000n * CKB]);
    let signedHash: ccc.Hex | undefined;
    const realSend = client.sendTransactionNoCache;
    client.sendTransactionNoCache = async (tx) => {
      signedHash = ccc.Transaction.from(tx).hash();
      throw new Error("socket hang up");
    };
    const err = await createFaucet(signer).send(recipient).catch((e: unknown) => e);
    client.sendTransactionNoCache = realSend;
    expect(err).not.toBeInstanceOf(PreBroadcastError);
    expect(err).toBeInstanceOf(UncertainBroadcastError);
    expect((err as UncertainBroadcastError).signedHash).toBe(signedHash);
    expect((err as UncertainBroadcastError).message).toContain("socket hang up");
  });
});

describe("createFaucet: the node's answer is checked against the signed tx", () => {
  it("a sendTransaction answer that differs from the signed hash is uncertain, carrying the signed hash", async () => {
    const { client, signer, faucetLock, recipient } = await setup();
    client.fund(faucetLock, [5000n * CKB]);
    client.answerHash = `0x${"ee".repeat(32)}`;
    const err = await createFaucet(signer).send(recipient).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UncertainBroadcastError);
    expect(err).not.toBeInstanceOf(PreBroadcastError);
    expect(client.sent).toHaveLength(1);
    expect((err as UncertainBroadcastError).signedHash).toBe(client.sent[0]!.hash());
  });
});

describe("checkTopupTx (fee guard)", () => {
  async function built() {
    const { client, signer, faucetLock, recipient } = await setup();
    client.fund(faucetLock, [5000n * CKB]);
    const tx = ccc.Transaction.from({ outputs: [{ capacity: TOPUP_SHANNONS, lock: recipient }], outputsData: ["0x"] });
    await tx.completeInputsByCapacity(signer);
    await tx.completeFeeBy(signer, FEE_RATE);
    const signed = await signer.signTransaction(tx);
    return { client, faucetLock, recipient, signed };
  }

  it("accepts the CCC-built tx", async () => {
    const { client, faucetLock, recipient, signed } = await built();
    await expect(checkTopupTx(signed, client, faucetLock, recipient)).resolves.toBeGreaterThan(0n);
  });

  it("refuses a fee below the required rate", async () => {
    const { client, faucetLock, recipient, signed } = await built();
    const fee = await checkTopupTx(signed, client, faucetLock, recipient);
    const under = signed.clone();
    under.outputs[1]!.capacity += fee; // fee now zero
    await expect(checkTopupTx(under, client, faucetLock, recipient)).rejects.toThrow(/fee/);
  });

  it("refuses a fee one shannon below the required rate, accepts exactly the required fee", async () => {
    const { client, faucetLock, recipient, signed } = await built();
    const fee = await checkTopupTx(signed, client, faucetLock, recipient);
    const required = (BigInt(signed.toBytes().length + 4) * FEE_RATE + 999n) / 1000n;
    const short = signed.clone();
    short.outputs[1]!.capacity += fee - (required - 1n); // fee = required - 1
    await expect(checkTopupTx(short, client, faucetLock, recipient)).rejects.toThrow(/fee/);
    const exact = signed.clone();
    exact.outputs[1]!.capacity += fee - required; // fee = required
    await expect(checkTopupTx(exact, client, faucetLock, recipient)).resolves.toBe(required);
  });

  it("refuses a fee of 0.01 CKB or more", async () => {
    const { client, faucetLock, recipient, signed } = await built();
    const fee = await checkTopupTx(signed, client, faucetLock, recipient);
    const over = signed.clone();
    over.outputs[1]!.capacity -= MAX_FEE_SHANNONS - fee; // fee exactly 0.01 CKB
    await expect(checkTopupTx(over, client, faucetLock, recipient)).rejects.toThrow(/fee/);
  });

  it("refuses an unexpected recipient output or a foreign change output", async () => {
    const { client, faucetLock, recipient, signed } = await built();
    const wrongAmount = signed.clone();
    wrongAmount.outputs[0]!.capacity -= CKB;
    wrongAmount.outputs[1]!.capacity += CKB;
    await expect(checkTopupTx(wrongAmount, client, faucetLock, recipient)).rejects.toThrow(/output/);
    const foreign = signed.clone();
    foreign.outputs[1]!.lock = recipient;
    await expect(checkTopupTx(foreign, client, faucetLock, recipient)).rejects.toThrow(/output/);
  });
});

describe("Mutex", () => {
  it("never runs two critical sections at once", async () => {
    const m = new Mutex();
    let inFlight = 0;
    let peak = 0;
    const task = () =>
      m.run(async () => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight--;
      });
    await Promise.all([task(), task(), task()]);
    expect(peak).toBe(1);
  });
  it("keeps going after a rejected section", async () => {
    const m = new Mutex();
    await expect(m.run(async () => { throw new Error("x"); })).rejects.toThrow("x");
    await expect(m.run(async () => 7)).resolves.toBe(7);
  });
});
