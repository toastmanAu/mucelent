import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import golden from "../../../provider/tests/fixtures/golden_unlock.json";
import { BadBlob, PreimageMismatch, unlock } from "./unlock";

// Real WebCrypto (Node's, exposed by jsdom's environment); fail loudly rather than mock.
beforeAll(() => {
  if (!globalThis.crypto?.subtle) throw new Error("crypto.subtle unavailable in the test environment");
});
afterEach(() => vi.restoreAllMocks());

const hex = (h: string) => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));
const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const flip = (b: Uint8Array, i: number) => { const c = b.slice(); c[i] = (c[i] ?? 0) ^ 1; return c; };
const K = hex(golden.k_hex);
const BLOB = hex(golden.blob_hex);
const sha = async (b: Uint8Array) => "0x" + toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", b as BufferSource)));

// Test-only encrypt mirroring provider/crypto.py.
async function encrypt(k: Uint8Array, plaintext: Uint8Array): Promise<Uint8Array> {
  const base = await crypto.subtle.importKey("raw", k as BufferSource, "HKDF", false, ["deriveKey"]);
  const key = await crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: new TextEncoder().encode("mucelent/song/v1") },
    base, { name: "AES-GCM", length: 256 }, false, ["encrypt"]);
  const nonce = new Uint8Array(12);
  for (let i = 0; i < 12; i += 8) crypto.getRandomValues(nonce.subarray(i, Math.min(i + 8, 12)));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, plaintext as BufferSource));
  return Uint8Array.from([...new TextEncoder().encode("MUC1"), ...nonce, ...ct]);
}

describe("unlock", () => {
  it("decrypts the python golden vector", async () => {
    const out = await unlock(K, golden.payment_hash, BLOB);
    expect(toHex(out)).toBe(golden.plaintext_hex);
  });

  it("accepts an unprefixed, upper-case payment hash", async () => {
    const out = await unlock(K, golden.payment_hash.slice(2).toUpperCase(), BLOB);
    expect(toHex(out)).toBe(golden.plaintext_hex);
  });

  it("rejects preimage not matching hash, without attempting decryption", async () => {
    const spy = vi.spyOn(crypto.subtle, "decrypt");
    const wrong = flip(K, 0);
    await expect(unlock(wrong, golden.payment_hash, BLOB)).rejects.toBeInstanceOf(PreimageMismatch);
    await expect(unlock(K, "0x" + "00".repeat(32), BLOB)).rejects.toBeInstanceOf(PreimageMismatch);
    expect(spy).not.toHaveBeenCalled();
  });

  it("rejects a preimage that is not 32 bytes", async () => {
    const spy = vi.spyOn(crypto.subtle, "decrypt");
    const short = K.slice(0, 31);
    await expect(unlock(short, await sha(short), BLOB)).rejects.toBeInstanceOf(PreimageMismatch);
    expect(spy).not.toHaveBeenCalled();
  });

  it("rejects a malformed payment hash as a mismatch", async () => {
    await expect(unlock(K, "nothex", BLOB)).rejects.toBeInstanceOf(PreimageMismatch);
  });

  it("rejects tampered blob", async () => {
    const bad = flip(BLOB, BLOB.length - 1);
    await expect(unlock(K, golden.payment_hash, bad)).rejects.toBeInstanceOf(BadBlob);
    const bad2 = flip(BLOB, 20);
    await expect(unlock(K, golden.payment_hash, bad2)).rejects.toBeInstanceOf(BadBlob);
  });

  it("rejects missing MUC1 magic", async () => {
    const bad = BLOB.slice(); bad[0] = 0x58;
    await expect(unlock(K, golden.payment_hash, bad)).rejects.toBeInstanceOf(BadBlob);
  });

  it("rejects a blob shorter than magic+nonce+tag", async () => {
    await expect(unlock(K, golden.payment_hash, BLOB.slice(0, 31))).rejects.toBeInstanceOf(BadBlob);
    await expect(unlock(K, golden.payment_hash, new Uint8Array(0))).rejects.toBeInstanceOf(BadBlob);
  });

  it("round-trips a 3 MB plaintext", async () => {
    const plain = new Uint8Array(3 * 1024 * 1024);
    for (let o = 0; o < plain.length; o += 65536) crypto.getRandomValues(plain.subarray(o, o + 65536));
    const k = new Uint8Array(32); crypto.getRandomValues(k);
    const out = await unlock(k, await sha(k), await encrypt(k, plain));
    expect(out.length).toBe(plain.length);
    expect(out.every((b, i) => b === plain[i])).toBe(true);
  });
});
