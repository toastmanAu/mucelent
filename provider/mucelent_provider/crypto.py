"""Song encryption keyed by the hold-invoice preimage K.

Blob format: b"MUC1" || nonce(12) || AES-256-GCM ciphertext || tag(16).
AES key = HKDF-SHA256(ikm=K, salt=b"", info=b"mucelent/song/v1", length=32).
"""
import hashlib
import json
import os
from pathlib import Path

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

MAGIC = b"MUC1"
NONCE_LEN = 12
TAG_LEN = 16
HKDF_INFO = b"mucelent/song/v1"


class BadBlob(Exception):
    """Wrong key, tampered blob, missing magic, or blob too short."""


def new_key() -> bytes:
    return os.urandom(32)


def payment_hash(k: bytes) -> str:
    return "0x" + hashlib.sha256(k).hexdigest()


def _aes_key(k: bytes) -> bytes:
    return HKDF(
        algorithm=hashes.SHA256(), length=32, salt=b"", info=HKDF_INFO
    ).derive(k)


def _encrypt_with_nonce(k: bytes, plaintext: bytes, nonce: bytes) -> bytes:
    if len(nonce) != NONCE_LEN:
        raise ValueError("nonce must be 12 bytes")
    return MAGIC + nonce + AESGCM(_aes_key(k)).encrypt(nonce, plaintext, None)


def encrypt_song(k: bytes, plaintext: bytes) -> bytes:
    return _encrypt_with_nonce(k, plaintext, os.urandom(NONCE_LEN))


def decrypt_song(k: bytes, blob: bytes) -> bytes:
    if len(blob) < len(MAGIC) + NONCE_LEN + TAG_LEN:
        raise BadBlob("blob too short")
    if blob[:4] != MAGIC:
        raise BadBlob("missing MUC1 magic")
    nonce = blob[4 : 4 + NONCE_LEN]
    try:
        return AESGCM(_aes_key(k)).decrypt(nonce, blob[4 + NONCE_LEN :], None)
    except InvalidTag as e:
        raise BadBlob("wrong key or tampered blob") from e


def _write_golden(path: Path) -> None:
    k = bytes(range(32))
    nonce = bytes(range(12))
    plaintext = b"mucelent golden vector"
    blob = _encrypt_with_nonce(k, plaintext, nonce)
    path.write_text(
        json.dumps(
            {
                "k_hex": k.hex(),
                "payment_hash": payment_hash(k),
                "nonce_hex": nonce.hex(),
                "plaintext_hex": plaintext.hex(),
                "blob_hex": blob.hex(),
            },
            indent=2,
        )
        + "\n"
    )
