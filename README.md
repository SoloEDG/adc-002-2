# adc-002 Chunk Protocol Workbench

Local run

```bash
npm ci
npm run dev
```

Container run

```bash
docker compose up --build
```

The parser accepts UTF-8 JSON Lines input and lets you compare deterministic byte chunk boundaries.

## Incremental UTF-8 decoder

Decoding is implemented by a hand-written streaming decoder in `src/utf8.ts`
(`IncrementalUtf8Decoder`, fatal semantics — it never emits a `U+FFFD`
replacement character):

- **Arbitrary byte slices** can be fed in any size; a multi-byte character may
  span slices. Incomplete bytes are held in the decoder's pending buffer and
  resumed when the next slice arrives.
- **Invalid continuation bytes** (a missing/misplaced `10xxxxxx` byte, a stray
  continuation byte without a lead, an overlong encoding, a surrogate or an
  out-of-range scalar) stop decoding immediately, with the error anchored to
  the absolute offset of the first offending byte in the full byte stream.
- **End of input with a residual prefix** is reported as `truncated` (offset of
  the prefix start), not as a replacement character.
- Every input byte produces a decode event retaining the raw byte, absolute
  offset, action (`accept` / `buffer` / `flush` / `error`) and pending-buffer
  change. Trace rows additionally retain each slice's raw hex, its boundary
  offset and the pending buffer before/after the slice.

### Three-way partition comparison

`compareScenarios` runs the same byte stream three ways and checks that the
completed records, decoded text and error (including offset) agree:

1. one-shot — the whole stream as a single slice;
2. per-byte — one byte per slice;
3. cut inside a four-byte character — the stream is split between the second
   and third byte of the first `F0–F4` sequence, so the pending prefix must be
   buffered across slices.

### Session history

Each run freezes an immutable snapshot (`SessionHistory`, deep-cloned) keyed by
an input fingerprint (length + FNV-1a). Re-running after modifying the input
adds a new entry; previous records, traces and error offsets are never
overwritten by newer results.

## Tests

```bash
npm test          # node:test, requires Node 22 (native TypeScript type stripping)
npm run typecheck
npm run build
```

The suite covers the three partition scenarios, pending-byte buffering,
first-error offset stability across chunk sizes, EOF truncation, overlong and
surrogate rejection, byte-perfect trace reconstruction, and history
non-overwrite after input mutation.
