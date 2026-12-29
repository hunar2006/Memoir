# Related notes on Home

This optional English search is off by default. The download is pending publication. Settings will download the bundle from Memoir's GitHub Releases only when you select **Download and turn on**. The model does not write answers. Its suggestions can be irrelevant even when the passages sound convincing.

After a free question, Home keeps the full word list and skips any note already displayed. Only the local UI starts the background worker. It can take time to build the first index. If the index changes during that build, Home skips suggestions for that question. It keeps finished vectors for unchanged notes that are still eligible. A command screen, a filtered search, a missing index or a failed worker can leave you with just the usual results. A long note is ranked using its first 254 word pieces. The worker searches the winning notes for a relevant passage and expands it to sentence boundaries. Open the passage to read the original.

## Local files

Memoir checks the compressed bundle against SHA256 at installation and each time a worker loads it. Only the fixed runtime files are staged in a private temporary directory during session creation. Note text and queries stay out of that directory. No extra npm packages are installed.

The store's ignored `.index` directory contains the bundle, `home-minilm-notices.txt` and `related/vectors.bin`. Treat vectors like the notes themselves, including in backups. A changed note has a different cache key. The worker checks for obsolete entries on each related lookup and periodically while running. It stops after about two minutes without a related search to release the model from memory. The next lookup starts it again and cleans up entries that became obsolete while it was stopped. Settings removes the bundle, notices and cache. The ordinary index and Markdown stay intact.

## Components and notices

The 20,260,679 byte file `home-minilm-v1.gz` has SHA256 `f5e27c0b3fab9386e570d170106ebe0a4d6bff7f1f49dabfec0ad6432dbd5ecf`. The decompressed bytes are the following unmodified upstream files concatenated in order.

1. [all-MiniLM-L6-v2](https://huggingface.co/sentence-transformers/all-MiniLM-L6-v2/tree/1110a243fdf4706b3f48f1d95db1a4f5529b4d41) from Sentence Transformers, `onnx/model_quint8_avx2.onnx` and `tokenizer.json`, under [Apache 2.0](https://huggingface.co/sentence-transformers/all-MiniLM-L6-v2/blob/1110a243fdf4706b3f48f1d95db1a4f5529b4d41/LICENSE).
2. [ONNX Runtime Web 1.22.0](https://www.npmjs.com/package/onnxruntime-web/v/1.22.0) from Microsoft, `dist/ort.wasm.min.mjs`, `dist/ort-wasm-simd-threaded.mjs` and `dist/ort-wasm-simd-threaded.wasm`, under [MIT](https://github.com/microsoft/onnxruntime/blob/v1.22.0/LICENSE).
3. The full model license, the full Microsoft license and [third-party notices](https://github.com/microsoft/onnxruntime/blob/v1.22.0/ThirdPartyNotices.txt). Settings installs a readable copy alongside the bundle.
