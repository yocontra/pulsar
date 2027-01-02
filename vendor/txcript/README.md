# txcript

WebAssembly build of [txcript](https://github.com/skillsynchq/txcript) (Apache-2.0), without changes to its source. Pulsar uses it to convert a conversation between the session formats of the harnesses.

- Commit: `2bf712eb76dd733ccea97997947265f5e4f1f9cb`. npm 0.14.4 does not have the fixes for parallel tool calls and compaction.
- Features: `wasm` only.
- `txcript.js` is renamed to `txcript.cjs`, because Pulsar is an ES module package.

To update, run `scripts/vendor-txcript.sh <commit>`, then `bun test test/convert.test.ts`.
