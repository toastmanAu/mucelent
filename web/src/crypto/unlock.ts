// In-browser unlock of a paid song. Byte-compatible with provider/mucelent_provider/crypto.py:
// blob = "MUC1" || nonce(12) || AES-256-GCM ciphertext || tag(16),
// key = HKDF-SHA256(ikm=K, salt="", info="mucelent/song/v1", 32 bytes).
import { bytesToHex, hash32, sha256 } from "../fiber/ListenerNode";

const MAGIC = [0x4d, 0x55, 0x43, 0x31]; // "MUC1"
const NONCE_LEN = 12;
const TAG_LEN = 16;
const HKDF_INFO = new TextEncoder().encode("mucelent/song/v1");

export class PreimageMismatch extends Error {
  constructor(message = "preimage does not match the payment hash") {
    super(message);
    this.name = "PreimageMismatch";
  }
}
export class BadBlob extends Error {
  constructor(message = "blob is not a valid Mucelent song") {
    super(message);
    this.name = "BadBlob";
  }
}

/** Decrypts `blob` once K is proven to hash to `paymentHash` (lowercase, 0x optional). */
export async function unlock(preimage: Uint8Array, paymentHash: string, blob: Uint8Array): Promise<Uint8Array> {
  if (preimage.length !== 32) throw new PreimageMismatch("preimage must be exactly 32 bytes");
  const raw = typeof paymentHash === "string" ? paymentHash.trim() : "";
  const want = hash32(raw.startsWith("0x") || raw.startsWith("0X") ? raw : "0x" + raw);
  if (!want) throw new PreimageMismatch("payment hash must be 32 bytes of hex");
  if (bytesToHex(await sha256(preimage)) !== want) throw new PreimageMismatch();

  if (blob.length < MAGIC.length + NONCE_LEN + TAG_LEN) throw new BadBlob("blob too short");
  if (!MAGIC.every((b, i) => blob[i] === b)) throw new BadBlob("missing MUC1 magic");

  const nonce = blob.slice(MAGIC.length, MAGIC.length + NONCE_LEN);
  const ciphertext = blob.subarray(MAGIC.length + NONCE_LEN);
  try {
    const base = await crypto.subtle.importKey("raw", preimage as BufferSource, "HKDF", false, ["deriveKey"]);
    const key = await crypto.subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: HKDF_INFO },
      base,
      { name: "AES-GCM", length: 256 },
      false,
      ["decrypt"],
    );
    return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce }, key, ciphertext as BufferSource));
  } catch (e) {
    if (e instanceof DOMException || (e instanceof Error && e.name === "OperationError")) {
      throw new BadBlob("wrong key or tampered blob");
    }
    throw e;
  }
}
