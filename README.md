# TranscriptGrid browser Whisper benchmark

This harness measures the TranscriptGrid tool bundle in real Chrome and records which data crosses the browser's network boundary. The app files are read from a supplied checkout and served on a temporary loopback port. Production pages and analytics receive no benchmark traffic.

<!-- BEGIN HARDWARE -->
Measured on **Apple M1 Max** (MacBookPro18,2, 10 logical CPUs, 68719476736 bytes (64 GiB) of RAM), macOS 26.7.3 (25G342), Chrome/158.0.8127.88 in headless mode, Playwright 1.64.1, Node.js v26.12.0 and Transformers.js 4.3.1.
<!-- END HARDWARE -->

## Reproduce the run

Install Node.js, ffmpeg and Google Chrome on macOS, and make sure the English Samantha voice is available to `say`. Use a checkout that supplies `sites/transcriptgrid.com/tools/video-transcript-generator`. The checked-in results give the checkout revision and hashes of all tool files. Match the hashes for a comparison against this bundle. The harness and fixture generator are MIT licensed. The TranscriptGrid app bundle is supplied separately.

```sh
npm ci
npm run fixtures
npm run bench -- --site /path/to/site-checkout/sites/transcriptgrid.com
node scripts/verify-results.mjs --update-docs
npm run verify
```

The benchmark uses the installed Google Chrome by default. Set `CHROME_PATH` to a different Chromium executable if needed. Use `--models tiny` and `--durations 15` for a smoke run. Set `--output-subdir smoke` to preserve the reference JSON when experimenting. A full run replaces the reference JSON files. Run `node scripts/verify-results.mjs --update-docs` to update the tables after reproducing it, then run `npm run verify` to check them.

If Chrome cannot reach Hugging Face directly and your machine has a working HTTP proxy, run `BENCH_PROXY_SERVER="$HTTPS_PROXY" npm run bench -- --site /path/to/site-checkout/sites/transcriptgrid.com`. The reference run used this option. It keeps ordinary browser TLS validation enabled. The separate direct-connection diagnostic records what happened without an explicit Chrome proxy.

### Speech fixtures

`npm run fixtures` generates mono PCM WAV files using fixed English passages, Samantha, a fixed speech rate and a canonical WAV header. The passages cycle for longer audio and include short pauses. The same machine produced matching hashes on consecutive generations. Check the manifest when using another macOS voice build or ffmpeg version. The reference text is included in the manifest. The generated WAVs are ignored by Git.

<!-- BEGIN FIXTURES -->
| WAV | Duration (s) | File bytes | SHA-256 |
| --- | ---: | ---: | --- |
| speech-15s.wav | 15 | 480044 | `5cd4567b2a95f018e308ec02b31cc7a304258730621c37cfdfe60e17e660987e` |
| speech-60s.wav | 60 | 1920044 | `530b2946c68e6deb4a232e921b5a5c96714d09c0229f3677407d93e94795e8c2` |
| speech-300s.wav | 300 | 9600044 | `d34c7b42eeee0ed99b758d151f8e4672a33297424e327a4234174ab9f6b78514` |
| speech-900s.wav | 900 | 28800044 | `0dc9724096c04536e074526526c6f10233ada35af7969fd0138add7009726658` |
<!-- END FIXTURES -->

## Timings

<!-- BEGIN TIMINGS -->
| Model | Audio (s) | Cache | Result | Init (ms) | Processing (ms) | RTF | Click to done (ms) |
| --- | ---: | --- | --- | ---: | ---: | ---: | ---: |
| Xenova/whisper-base | 15 | cold | ok | 69621.9 | 3455.9 | 0.230393 | 73306.1 |
| Xenova/whisper-base | 15 | cached-reload | ok | 885.7 | 3433.4 | 0.228893 | 4348.9 |
| Xenova/whisper-base | 60 | resident | ok | — | 12852.4 | 0.214207 | 12910.7 |
| Xenova/whisper-base | 300 | resident | ok | — | 64945.7 | 0.216486 | 65150.2 |
| Xenova/whisper-base | 900 | resident | ok | — | 193060 | 0.214511 | 193669.5 |
| Xenova/whisper-base | 15 | offline-resident | ok | — | 3291.5 | 0.219433 | 3322.5 |
| Xenova/whisper-tiny | 15 | cold | ok | 22870.8 | 1649.8 | 0.109987 | 24553.7 |
| Xenova/whisper-tiny | 15 | cached-reload | ok | 834.7 | 1710.7 | 0.114047 | 2575.5 |
| Xenova/whisper-tiny | 60 | resident | ok | — | 6163.5 | 0.102725 | 6220.4 |
| Xenova/whisper-tiny | 300 | resident | ok | — | 28747.4 | 0.095825 | 28961.3 |
| Xenova/whisper-tiny | 900 | resident | ok | — | 86817.2 | 0.096464 | 87429.9 |
| Xenova/whisper-tiny | 15 | offline-resident | ok | — | 1566.5 | 0.104433 | 1591.3 |
<!-- END TIMINGS -->

Cold trials start in separate clean browser contexts. Cached-reload trials navigate again in the same context and initialize a fresh worker. Resident trials reuse that worker for the longer WAVs. Offline-resident trials repeat the smoke clip with Playwright's context offline. A dash in the Init column indicates that no worker initialization was measured for that trial. The cold and cached-reload rows include time from the worker load message to its ready response. Processing is measured from the first Transcribing status to Done. It includes the chunk loop and grid rendering. RTF divides processing seconds by audio seconds. Click-to-done also includes decode, model setup and the work leading up to the first transcription status.

## Memory and output checks

<!-- BEGIN MEMORY -->
| Model | Audio (s) | Cache | Peak page JS heap (bytes) | Peak renderers RSS (bytes) | Peak Chrome tree RSS (bytes) | Words | Cues | Normalized word edits / reference words | Exports |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| Xenova/whisper-base | 15 | cold | 8788368 | 2813378560 | 3470966784 | 24 | 2 | 0 / 24 | SRT, VTT, CSV, XLSX |
| Xenova/whisper-base | 15 | cached-reload | 5104496 | 2923347968 | 3587244032 | 24 | 2 | 0 / 24 | SRT, VTT, CSV, XLSX |
| Xenova/whisper-base | 60 | resident | 11548552 | 3436249088 | 4105191424 | 96 | 5 | 0 / 96 | SRT, VTT, CSV, XLSX |
| Xenova/whisper-base | 300 | resident | 159795640 | 3730456576 | 4420845568 | 492 | 24 | 3 / 492 | SRT, VTT, CSV, XLSX |
| Xenova/whisper-base | 900 | resident | 393730348 | 3676094464 | 4415963136 | 1480 | 75 | 14 / 1480 | SRT, VTT, CSV, XLSX |
| Xenova/whisper-base | 15 | offline-resident | 41801664 | 3073998848 | 3812884480 | 24 | 2 | 0 / 24 | SRT, VTT, CSV, XLSX |
| Xenova/whisper-tiny | 15 | cold | 9685996 | 2113634304 | 2792046592 | 24 | 1 | 0 / 24 | SRT, VTT, CSV, XLSX |
| Xenova/whisper-tiny | 15 | cached-reload | 18548404 | 2229764096 | 2908930048 | 24 | 1 | 0 / 24 | SRT, VTT, CSV, XLSX |
| Xenova/whisper-tiny | 60 | resident | 18984964 | 2513141760 | 3190325248 | 96 | 4 | 3 / 96 | SRT, VTT, CSV, XLSX |
| Xenova/whisper-tiny | 300 | resident | 29833316 | 2680225792 | 3367419904 | 491 | 30 | 20 / 492 | SRT, VTT, CSV, XLSX |
| Xenova/whisper-tiny | 900 | resident | 399046848 | 3251486720 | 3965353984 | 1475 | 98 | 61 / 1480 | SRT, VTT, CSV, XLSX |
| Xenova/whisper-tiny | 15 | offline-resident | 58604196 | 2542911488 | 3253239808 | 24 | 1 | 0 / 24 | SRT, VTT, CSV, XLSX |
<!-- END MEMORY -->

The sample interval and raw readings are in the results JSON. Page JS heap is a CDP metric. Renderer RSS aggregates every renderer in the test Chrome tree. Chrome tree RSS aggregates the root process and its descendants and can count shared pages more than once. These are sampled peaks. The output check compares normalized words to the fixture references and checks SRT and VTT time ranges, CSV rows and the native XLSX worksheet against the grid's cue count.

## Network evidence

<!-- BEGIN NETWORK -->
| Model | Audio (s) | Cache | External HTTP requests | External encoded transfer (bytes) | Full ONNX weight payload (bytes) | Observed audio upload (bytes) | External WebSockets | External transcription calls |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Xenova/whisper-base | 15 | cold | 29 | 83362685 | 76908389 | 0 | 0 | 0 |
| Xenova/whisper-base | 15 | cached-reload | 1 | 0 | 0 | 0 | 0 | 0 |
| Xenova/whisper-base | 60 | resident | 0 | 0 | 0 | 0 | 0 | 0 |
| Xenova/whisper-base | 300 | resident | 0 | 0 | 0 | 0 | 0 | 0 |
| Xenova/whisper-base | 900 | resident | 0 | 0 | 0 | 0 | 0 | 0 |
| Xenova/whisper-base | 15 | offline-resident | 0 | 0 | 0 | 0 | 0 | 0 |
| Xenova/whisper-tiny | 15 | cold | 29 | 47290100 | 40852675 | 0 | 0 | 0 |
| Xenova/whisper-tiny | 15 | cached-reload | 1 | 0 | 0 | 0 | 0 | 0 |
| Xenova/whisper-tiny | 60 | resident | 0 | 0 | 0 | 0 | 0 | 0 |
| Xenova/whisper-tiny | 300 | resident | 0 | 0 | 0 | 0 | 0 | 0 |
| Xenova/whisper-tiny | 900 | resident | 0 | 0 | 0 | 0 | 0 | 0 |
| Xenova/whisper-tiny | 15 | offline-resident | 0 | 0 | 0 | 0 | 0 | 0 |
<!-- END NETWORK -->

<!-- BEGIN FINDINGS -->
Base initialized in 69621.9 ms cold and 885.7 ms after a cached reload. Its cold ONNX weight bodies totaled 76908389 bytes. ONNX Runtime reported 1 WASM thread in the worker.

Tiny initialized in 22870.8 ms cold and 834.7 ms after a cached reload. Its cold ONNX weight bodies totaled 40852675 bytes. ONNX Runtime reported 1 WASM thread in the worker.

Chrome loaded `ort-wasm-simd-threaded.asyncify.wasm`. The worker diagnostics report the thread setting separately from the SIMD build name.

All 12 trial windows recorded 0 bytes of audio upload, 0 external WebSockets and 0 calls to an external transcription API. External hosts recorded during those windows were `cdn.jsdelivr.net`, `huggingface.co`, `us.aws.cdn.hf.co`.
<!-- END FINDINGS -->

CDP attaches to the page and dedicated workers before they run. The audit starts before file selection, ends at the completion or error observed by the harness and retains the sanitized request manifest, redirect hops, methods, body lengths, response metrics and WebSocket frames. CDP captures requests observationally, so HTTP cache remains enabled. Service workers are blocked. A separate loopback positive control verifies body capture in the page and worker and outgoing WebSocket frame capture.

Full ONNX weight bytes are the decoded bodies of complete successful downloads. External encoded transfer includes recognized model-support and runtime responses plus protocol overhead reported by Chrome. Audited request counts also include redirects, range probes and cache hits. A dash indicates the corresponding value could not be established from the capture. The audit covers the app targets on this local run. Its scope does not include unrelated browser or system traffic or a production-page verification. The bundle uses WASM in the recorded run, so these results cannot rank WebGPU. The backend probe and browser diagnostics are in the JSON.

Clean synthetic English, a single machine and a single pass per configuration make this a reference run. A cold load depends on the network route and CDN cache state. Native inference can suit sustained or batched workloads. Cloud services can suit centrally managed workflows that permit uploads. This benchmark timed neither path.

## Evidence files

- [Raw benchmark results](results/benchmark-results.json)
- [Sanitized network manifest](results/network-audit.json)
- [Direct-network diagnostic results](results/diagnostic-direct/benchmark-results.json)
- [Direct-network diagnostic request manifest](results/diagnostic-direct/network-audit.json)
- [Audio fixture manifest](fixtures/manifest.json)
- [TranscriptGrid](https://transcriptgrid.com/)
