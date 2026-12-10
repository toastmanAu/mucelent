import hashlib
import json
from pathlib import Path

import pytest

from mucelent_provider.crypto import (
    BadBlob,
    decrypt_song,
    encrypt_song,
    new_key,
    payment_hash,
)

FIXTURES = Path(__file__).parent / "fixtures"


def test_payment_hash_is_sha256_of_key():
    k = bytes(range(32))
    assert payment_hash(k) == "0x" + hashlib.sha256(k).hexdigest()


def test_round_trip():
    k = new_key()
    assert len(k) == 32
    assert decrypt_song(k, encrypt_song(k, b"song")) == b"song"


def test_blob_format():
    blob = encrypt_song(new_key(), b"x")
    assert blob[:4] == b"MUC1" and len(blob) == 4 + 12 + 1 + 16


def test_wrong_key_or_tamper_raises():
    k = new_key()
    blob = bytearray(encrypt_song(k, b"song"))
    with pytest.raises(BadBlob):
        decrypt_song(new_key(), bytes(blob))
    blob[-1] ^= 1
    with pytest.raises(BadBlob):
        decrypt_song(k, bytes(blob))


def test_bad_magic_and_short_blob_raise():
    k = new_key()
    blob = encrypt_song(k, b"song")
    with pytest.raises(BadBlob):
        decrypt_song(k, b"XXXX" + blob[4:])
    with pytest.raises(BadBlob):
        decrypt_song(k, blob[:20])


def test_golden_vector_matches_fixture():
    g = json.loads((FIXTURES / "golden_unlock.json").read_text())
    k = bytes.fromhex(g["k_hex"])
    assert decrypt_song(k, bytes.fromhex(g["blob_hex"])).hex() == g["plaintext_hex"]
    assert payment_hash(k) == g["payment_hash"]
