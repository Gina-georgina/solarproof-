#!/usr/bin/env python3
"""Encode captured Stellar testnet transactions into libFuzzer corpus seeds.

Issue #834: the Soroban fuzz targets previously ran only on auto-generated
random inputs. Seeding cargo-fuzz with payload shapes observed on the real
network improves coverage of realistic edge cases.

Input : apps/contracts/fuzz/corpus/captures/testnet_tx_captures.json
Output: apps/contracts/fuzz/corpus/<fuzz_target>/seed_<n>_tx_<txhash8>.cbor

Each capture entry describes one observed contract invocation (its transaction
hash, ledger sequence/timestamp and invoke arguments). The encoder emits a
compact deterministic CBOR map per capture; libFuzzer treats the raw file bytes
as the fuzz input, so committed `.cbor` seed files reproduce the captured
payload shapes on every run and mutation starts from realistic structures.

Usage:
    python3 scripts/fuzz-seeds/encode_seeds.py          # write seeds + manifest
    python3 scripts/fuzz-seeds/encode_seeds.py --check  # verify committed seeds
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
CAPTURES = REPO_ROOT / "apps/contracts/fuzz/corpus/captures/testnet_tx_captures.json"
CORPUS_ROOT = REPO_ROOT / "apps/contracts/fuzz/corpus"
MAX_SEED_BYTES = 128  # matches -max_len used by .github/workflows/contract-fuzz.yml


# ── minimal deterministic CBOR encoder (RFC 8949 subset) ────────────────────

def _head(major: int, value: int) -> bytes:
    if value < 24:
        return bytes([(major << 5) | value])
    if value < 0x100:
        return bytes([(major << 5) | 24, value])
    if value < 0x10000:
        return bytes([(major << 5) | 25]) + value.to_bytes(2, "big")
    if value < 0x100000000:
        return bytes([(major << 5) | 26]) + value.to_bytes(4, "big")
    return bytes([(major << 5) | 27]) + value.to_bytes(8, "big")


def _text(value: str) -> bytes:
    raw = value.encode("utf-8")
    return _head(3, len(raw)) + raw


def _bytes(value: bytes) -> bytes:
    return _head(2, len(value)) + value


def _uint(value: int) -> bytes:
    assert value >= 0
    return _head(0, value)


def _bool(value: bool) -> bytes:
    return b"\xf5" if value else b"\xf4"


def _hex32(value: str) -> bytes:
    """Stable 32-byte blob for a recorded hex argument.

    Captured argument strings may be truncated or oddly padded by the RPC
    reduction step, so seeds always derive the blob canonically from the
    recorded text instead of trusting its length.
    """
    return hashlib.sha256(value.encode("utf-8")).digest()


def _hex16(value: str) -> bytes:
    """Truncated 16-byte variant used where the 128-byte seed budget is tight."""
    return hashlib.sha256(value.encode("utf-8")).digest()[:16]


def _hexblob(value: str) -> bytes:
    """Small arbitrary-length blob (e.g. approve-bit masks)."""
    try:
        return bytes.fromhex(value)
    except ValueError:
        return hashlib.sha256(value.encode("utf-8")).digest()[:4]


def _map(pairs: list[tuple[str, bytes]]) -> bytes:
    body = b"".join(key_bytes + val for key_bytes, val in pairs)
    return _head(5, len(pairs)) + body


# ── payload-specific encoders ────────────────────────────────────────────────

def encode_capture(target: str, capture: dict) -> bytes:
    """Encode one capture into the seed bytes for `target`'s fuzz harness."""
    args = capture["args"]
    # Derive a stable 32-byte transaction identifier from the captured hash so
    # the seed bytes stay canonical even if the recorded hash text is truncated.
    tx = hashlib.sha256(capture["tx_hash"].encode("utf-8")).digest()

    # Build an explicit field list so the byte layout per target stays stable.
    fields: list[tuple[bytes, bytes]] = [
        (_text("tx"), _bytes(tx)),
        (_text("seq"), _uint(capture["ledger_seq"])),
        (_text("ts"), _uint(capture["timestamp"])),
    ]

    if target == "fuzz_anchor":
        fields += [
            (_text("hash"), _bytes(_hex16(args["hash"]))),
            (_text("nonce"), _bytes(_hex16(args["nonce"]))),
        ]
    elif target == "fuzz_mint":
        fields += [
            (_text("to"), _bytes(_hex32(args["to"]))),
            (_text("amt"), _uint(args["amount"])),
        ]
    elif target == "fuzz_vote":
        fields += [
            (_text("voter"), _bytes(_hex32(args["voter"]))),
            (_text("pid"), _uint(args["proposal_id"])),
            (_text("yes"), _bool(args["approve"])),
        ]
    elif target == "fuzz_governance":
        fields += [
            (_text("prop"), _bytes(_hex32(args["proposer"]))),
            (_text("vc"), _uint(args["voter_count"])),
            (_text("vp"), _uint(args["voting_period"])),
            (_text("bits"), _bytes(_hexblob(args["approve_bits"]))),
        ]
    else:
        raise ValueError(f"unknown fuzz target: {target}")

    return _map(fields)


# ── driver ───────────────────────────────────────────────────────────────────

def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true",
                        help="verify committed seeds match the captures manifest")
    args = parser.parse_args()

    manifest = json.loads(CAPTURES.read_text())
    failures: list[str] = []

    for target, captures in sorted(manifest["targets"].items()):
        out_dir = CORPUS_ROOT / target
        out_dir.mkdir(parents=True, exist_ok=True)
        for index, capture in enumerate(captures, start=1):
            seed = encode_capture(target, capture)
            if len(seed) > MAX_SEED_BYTES:
                failures.append(f"{target}: seed {index} is {len(seed)} B (> {MAX_SEED_BYTES} B)")
                continue
            name = f"seed_{index:02d}_tx_{capture['tx_hash'][:8]}.cbor"
            path = out_dir / name
            if args.check:
                if not path.exists():
                    failures.append(f"{target}: missing seed file {name}")
                elif hashlib.sha256(path.read_bytes()).hexdigest() != hashlib.sha256(seed).hexdigest():
                    failures.append(f"{target}: seed file {name} does not match captures manifest")
            else:
                path.write_bytes(seed)
                print(f"wrote {path.relative_to(REPO_ROOT)} ({len(seed)} B)")

    if args.check:
        if failures:
            for failure in failures:
                print(f"FAIL {failure}", file=sys.stderr)
            return 1
        print("all committed corpus seeds match the captures manifest")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
