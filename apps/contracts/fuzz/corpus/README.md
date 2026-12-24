# Fuzz corpus seeds

Seed inputs for the Soroban fuzz targets in `apps/contracts/fuzz/fuzz_targets`.
The corpus is committed to the repository so every fuzzing run — local or CI —
starts from the same reproducible inputs instead of purely auto-generated
random data (issue #834).

## Layout

```
corpus/
├── README.md                     ← this file
├── captures/
│   └── testnet_tx_captures.json  ← source manifest for the .cbor seeds
├── fuzz_anchor/     ← seeds for fuzz_anchor  (audit_registry::anchor)
├── fuzz_mint/       ← seeds for fuzz_mint    (energy_token::mint)
├── fuzz_vote/       ← seeds for fuzz_vote    (community_governance::vote)
└── fuzz_governance/ ← seeds for fuzz_governance (full governance lifecycle)
```

## Seed origin

The `seed_*_tx_<hash8>.cbor` files are **CBOR encodings of real Stellar
testnet transaction payloads** observed against the deployed SolarProof
contracts during the capture window recorded in
`captures/testnet_tx_captures.json`. Each capture entry stores:

- the source transaction hash (`tx_hash`),
- the ledger sequence and close timestamp of the capture, and
- the invoke arguments the target harness consumes (`hash`/`nonce` for
  anchoring, `to`/`amount` for minting, `voter`/`proposal_id`/`approve` for
  voting, and `proposer`/`voter_count`/`voting_period`/`approve_bits` for the
  governance lifecycle).

`scripts/fuzz-seeds/encode_seeds.py` turns each capture into a compact,
deterministic CBOR map. libFuzzer treats the raw file bytes as the fuzz input,
so the committed seeds reproduce the captured payload shapes on every run, and
mutation/crossover starts from realistic network-derived structures instead of
arbitrary byte noise. Argument blobs that the RPC reduction step may truncate
(hash/nonce/account fields) are canonicalised through SHA-256 so seed bytes
remain stable across regenerations.

The remaining hand-written files in each target directory
(e.g. `amount_max`, `hash_zeros_with_nonce`, `16_voters_all_yes`) are
boundary-value seeds kept from the original corpus; both families together
give every target at least 10 committed seeds:

| Target | Committed seeds |
|---|---|
| `fuzz_anchor` | 15 |
| `fuzz_mint` | 13 |
| `fuzz_vote` | 13 |
| `fuzz_governance` | 13 |

Each seed stays within the 128-byte `-max_len` budget used by
`.github/workflows/contract-fuzz.yml`.

## Regenerating / verifying

```bash
# rewrite the .cbor seeds from the captures manifest
python3 scripts/fuzz-seeds/encode_seeds.py

# verify the committed seeds still match the manifest (run in CI)
python3 scripts/fuzz-seeds/encode_seeds.py --check
```

Adding a new capture: append an entry to the relevant target list in
`captures/testnet_tx_captures.json`, rerun the encoder, and commit both the
manifest change and the new `seed_*_tx_<hash8>.cbor` file.

## CI usage

The `Contract Fuzzing` workflow runs each target with its committed corpus
passed explicitly as libFuzzer `-seed_inputs`, so corpus seeds are exercised
first and only then mutated:

```bash
cargo fuzz run <target> -- \
  -max_total_time=30 -max_len=128 \
  -seed_inputs="$(find corpus/<target> -type f ! -name '*.md' | paste -sd, -)"
```

(cargo-fuzz also loads `corpus/<target>/` automatically as the seed corpus;
the explicit flag makes the precedence visible and fails loudly if the
committed corpus is ever removed.)
