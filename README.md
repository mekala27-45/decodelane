# DecodeLane

**Why did a nine-token answer freeze after its first token?** Replay a stream of LLM requests, see which prompts occupied the server, then try a different scheduling policy. Runs in a browser or from the command line. No model key or GPU required.

[Open the simulator](https://mekala27-45.github.io/decodelane/) · [KV Pressure Lab demo](https://mekala27-45.github.io/decodelane/pressure.html) · [Replay results](benchmark.json) · [Holdout study](holdout.json) · [Tests](https://github.com/mekala27-45/decodelane/actions/workflows/ci.yml)

![Two timelines of request C00101. Processing seven whole prompts delays the second token by 460.94 ms. A 128-token budget reduces the modeled gap to 6.5 ms.](docs/figure.svg)

### Try the tradeoff

1. Open **Code** with the default settings. Request `C00101` has a 61-token prompt and a nine-token reply. Its first token arrives in 3.91 ms under either policy. With whole prompts, the server then processes 14,110 input tokens for seven other requests before it decodes again.
2. Compare the 128-token budget with **Use 1,024 tokens**. Both keep every pause in this sample under 50 ms. The larger budget reduces p95 time to first token from 1,005.91 to 561.03 ms.
3. Under **Timing assumptions**, change prompt tokens per millisecond from 32 to 16. The same 1,024-token budget now misses the pause target. Inspect the six alternatives or export every paired measurement.

The arrival offsets and token counts come from the [Azure public traces](https://github.com/Azure/AzurePublicDataset/blob/77ed9f007086c68a9780a2091a1259523fef508d/AzureLLMInferenceDataset2023.md). **All service times are simulated.** The purpose is to reason about scheduling and test assumptions. No hardware was benchmarked.

## What changed across 3,072 requests?

Each run starts with an empty server. The same 24 disjoint windows of 128 requests are replayed at recorded timing and at four times the arrival rate. The table reports the arithmetic mean of the 24 window-level 95th percentiles, in milliseconds. The last column counts windows where the first-token p95 was higher than with whole prompts.

| Arrivals | Prompt budget | Replies with a pause >50 ms | Worst gap (ms) | Mean p95 first token (ms) | Slower windows |
|---|---|---:|---:|---:|---:|
| 1× | Whole | 1,746 | 494.03 | 2,428.33 | Baseline |
| 1× | 128 | 0 | 9.50 | 3,298.57 | 24 / 24 |
| 1× | 1,024 | 0 | 37.50 | 2,392.31 | 9 / 24 |
| 4× | Whole | 2,037 | 466.97 | 11,408.67 | Baseline |
| 4× | 128 | 0 | 9.50 | 12,797.26 | 23 / 24 |
| 4× | 1,024 | 0 | 37.50 | 11,333.04 | 8 / 24 |

Smaller chunks protect ongoing replies, but every extra step pays overhead. Averages also hide regressions. At 1×, the 1,024-token policy improves the mean while delaying the first token at p95 in nine windows.

### Does a setting transfer to later traffic?

[The holdout experiment](scripts/holdout.mjs) selects the fastest p95 that meets the 50 ms target on the **first window only** of each workload at each speed. It freezes that choice, then tests the remaining 11 windows per workload. All four selections chose 1,024 tokens at a prompt rate of 32 tokens/ms.

| Prompt rate during evaluation | Windows meeting target at 1× | Windows meeting target at 4× |
|---|---:|---:|
| 32 tokens/ms | 22 / 22 | 22 / 22 |
| 24 tokens/ms | 22 / 22 | 22 / 22 |
| 16 tokens/ms | 0 / 22 | 0 / 22 |

At the original rate and speed, 512 tokens beat the chosen setting by 2.5 ms at p95 in chat window 10. At half the prompt rate, retuning per window would select 512 tokens in 42 of 44 replays and 256 in the other two. That retrospective comparison uses information unavailable at selection time. The measurements reuse the same windows across speeds and rates. They represent two traces, with no claim of independent production trials.

## Method

[The simulator](docs/engine.mjs) tracks arrivals, queued work, partial prompts, active responses, cache reservations and every emitted token. A browser worker runs the simulations off the main thread. The CLI imports the same engine.

- **Admission.** FIFO with stable ties, eight slots and 16,384 key-value cache tokens by default. Admission reserves the known input plus output length in 16-token blocks until the last token. If the head cannot fit, later requests wait.
- **Whole prompt.** An eligible prompt gets a step to itself. Otherwise, every active stream advances one token.
- **Chunked prefill.** Every active stream advances one token each step. Queued prompts share one input budget of 64, 128, 256, 512, 1,024 or 2,048 tokens. Completing a prompt produces its first output token.
- **Timing.** A step takes `2 + promptTokens / 32 + 0.5 × decodingStreams` milliseconds by default. Arrivals during a step wait until its end.
- **Metrics.** Time to first token includes queueing. Gaps are between consecutive tokens in the same response. A reply counts once if any gap strictly exceeds the threshold. One-token responses have no gaps. Percentiles use nearest rank. Throughput includes idle time between the first arrival and last completion.
- **Selection.** Minimize first-token p95 subject to the worst observed gap meeting the limit. Break ties by smaller worst gap, then smaller budget. A failed or infeasible candidate cannot win.

**Why zero stalls is predictable.** In a chunked step, processing any prompt consumes at least one slot. With eight slots, the largest possible pause for a running response is bounded by `2 + max(8 × 0.5, budget / 32 + 7 × 0.5)` ms. For 128 and 1,024 tokens this gives 9.5 and 37.5 ms. Both fall below the target by construction. What the experiment adds is the first-token cost under different arrivals. A single slot allows only the decode term once a reply starts.

This is a simplified model of [chunked prefill](https://docs.vllm.ai/en/stable/configuration/optimization/). It assumes constant costs and known output lengths. Actual inference involves dynamic memory allocation, batching effects, heterogeneous hardware, prefix reuse, network delays and other scheduling details. The model does not reproduce a particular inference engine.

## Run locally

Use Node.js 22 or later. The simulator and CLI have no package dependencies.

```sh
node cli.mjs
node cli.mjs docs/data/chat.csv --speed 4 --sweep --json
node cli.mjs docs/data/code.csv --chunk 1024 --prefill-rate 16
node cli.mjs docs/data/code.csv --steps docs/data/steps.csv --sweep --json
node cli.mjs --help
python -m http.server 8000 --bind 127.0.0.1 --directory docs
```

Open [localhost](http://127.0.0.1:8000/). Serving over HTTP enables the module worker. **My CSV** processes files in the tab. Only use anonymous IDs, relative arrival times in milliseconds, and integer token counts. Omit prompt and response text.

```csv
id,arrival,prompt,output
short,0,32,6
long,1.25,4096,2
```

Use the exact unquoted header above. IDs must be unique and start with an ASCII letter or digit. Dots, hyphens and underscores are allowed after the first character, up to 40 characters total. The first arrival becomes time zero. Input is capped at 256 KiB, 1,000 rows and 24 hours. Each row permits 1 to 1,048,576 input tokens and 1 to 100,000 output tokens subject to available cache. Replays stop at 100,000 steps or 250,000 total output tokens.

## Estimate costs from server measurements

Click **Calibrate from steps** and then **Try synthetic example**. Inspect the fit before applying it. The example switches the suggested budget in the first code replay from 1,024 to 512 tokens under the same 50 ms target. Reset restores the original controls.

To use your own data, record one row per scheduler step in chronological order. The first two columns count input tokens processed and streams decoding during that step. The last column measures the step duration in milliseconds without queueing or idle time. Include pure decode steps, prompt processing steps and different batch sizes. Do not put request identifiers, prompts or text into this file.

```csv
prefill,decode,duration_ms
128,0,9.86
0,3,5.93
64,2,8.27
```

This fragment illustrates the schema. The fitter needs 15 to 5,000 rows and at most 256 KiB. Use 0 to 1,048,576 prompt tokens and 0 to 256 decoding streams, with at least one nonzero count per row. Durations must be positive and at most 60,000 ms. For the CLI use `--steps` in place of manual timing flags.

The [estimator](docs/calibration.mjs) fits overhead, milliseconds per prompt token and milliseconds per decoding stream with nonnegative least squares. It scales the design columns, applies Householder QR and checks all eight possible sets of free coefficients. A missing or redundant signal in the training data yields a clear error. The reciprocal of the prompt coefficient gives the displayed processing rate.

The final fifth of the file, rounded up, is reserved for testing. Only earlier rows affect the fit. Compare mean absolute error against the original defaults and inspect the 95th percentile of absolute error and signed bias. Positive bias means predicted steps took longer than observed. Check whether your held-out steps cover the concurrency and input sizes you expect to run. A good step fit can still give poor queueing estimates if the admission policy differs.

### What the example verifies

The [example generator](scripts/calibration-example.mjs) caps responses at 64 tokens for a short-completion workload, samples 125 ordered steps across the code replay and adds deterministic jitter of up to 0.25 ms. It uses 3.5 ms of overhead, 20 prompt tokens/ms and 0.8 ms per decoding stream. Training on 100 rows recovers 3.475, 20.021 and 0.839 respectively. Mean absolute error on the final 25 rows is 0.072 ms versus 3.823 ms with the defaults. This is a recovery test on synthetic observations generated by the same model. It cannot establish performance on a device.

## Reproduce the evidence

```sh
node --test
node scripts/benchmark.mjs --check
node scripts/holdout.mjs --check
node scripts/figure.mjs --check
node scripts/calibration-example.mjs --check
python -m pip install playwright==1.63.0
python -m playwright install chromium
python tests/browser.py
```

The browser suite exercises three viewport widths, local CSV validation, worker updates, request selection, reset and CSV export. To audit the samples independently, download the original [code](https://github.com/Azure/AzurePublicDataset/blob/77ed9f007086c68a9780a2091a1259523fef508d/data/AzureLLMInferenceTrace_code.csv) and [conversation](https://github.com/Azure/AzurePublicDataset/blob/77ed9f007086c68a9780a2091a1259523fef508d/data/AzureLLMInferenceTrace_conv.csv) files as raw bytes with their original names. Run `node scripts/source.mjs /path/to/data` against that directory. The script verifies both Git blob IDs and all 3,072 derived rows.

### Data attribution

[Azure Public Dataset](https://github.com/Azure/AzurePublicDataset/blob/77ed9f007086c68a9780a2091a1259523fef508d/AzureLLMInferenceDataset2023.md), distributed under [CC BY 4.0](https://github.com/Azure/AzurePublicDataset/blob/77ed9f007086c68a9780a2091a1259523fef508d/LICENSE). For a file with N records, the 12 windows start at zero-based offsets `floor(k × (N − 128) / 11)` for k from 0 to 11. Each window retains token counts, rebases time in 100 ns ticks, converts to milliseconds and adds a service prefix and one-based source row ID. No conversation contents are included.

Pratyush Patel, Esha Choukse, Chaojie Zhang, Aashaka Shah, Íñigo Goiri, Saeed Maleki and Ricardo Bianchini. [Splitwise: Efficient generative LLM inference using phase splitting](https://www.microsoft.com/en-us/research/publication/splitwise-efficient-generative-llm-inference-using-phase-splitting/), ISCA 2024.

## KV Pressure Lab (standalone growth simulator)

A separate, zero-dependency simulator (`docs/pressure-engine.mjs`, `pressure-cli.mjs`, and `docs/pressure.html`) models token-by-token KV-cache growth and preemption under **FIFO** (whole `prompt + output` reservation), dynamic **recompute**, and dynamic **host swap**. All presets and timings are synthetic simulation assumptions, not hardware measurements.

### Burst preset tradeoff example

With the **Burst** preset defaults (`capacity = 18`, `slots = 4`), dynamic recompute reduces p95 time to first token from **26.40625 ms** (FIFO) to **22.125 ms**, while increasing the worst token gap from **3 ms** (FIFO) to **10.5 ms**. Fixed integer arrival steps are shared across policies, whereas simulated millisecond durations vary by policy.

```sh
node pressure-cli.mjs --preset burst --json
```

Limits: up to `1,000` requests, `250,000` total output tokens, `100,000` steps, `200,000` cumulative timeline cells, and `256 KiB` CSV input (`id,arrival_step,prompt,output` with 1-based integer `arrival_step`). No hardware measurements are claimed.

### Exact timing and emission rules

- **Prompt-only prefill** allocates `prompt` KV tokens and emits **0** output tokens.
- **Decode** appends `+1` KV token and emits **1** output token (including the final token); KV is released at the end of the step emitting the final token.
- **Restore** recovers evicted KV tokens and emits **0** output tokens. No request may be evicted and restored on the same step.
- **Step duration (ms):** `baseMs + (prefillTokens + recomputedTokens) / prefillRate + decodeCount * decodeMs + swapOutTokens / swapOutRate + swapInTokens / swapInRate`.
- **Swap breakeven:** host swap is strictly cheaper per evicted KV token than recompute when `1 / swapOutRate + 1 / swapInRate < 1 / prefillRate` (symmetric breakeven: `2 * prefillRate`).

### Hand-case walkthrough (`capacity = 9`, `slots = 8`)

Workload: `A` arrives step 1 (`prompt = 5, output = 3`) and `B` arrives step 2 (`prompt = 3, output = 2`).

1. **S1:** `A` prefills 5 KV (`emitted = 0`).
2. **S2:** `A` decodes to 6 KV (`emitted = 1`); `B` prefills 3 KV (`emitted = 0`). Live KV peaks at **9**.
3. **S3:** Growing both requires `7 + 4 = 11 > 9`. Newest active **`B`** is evicted holding **3 KV** (`0` emitted). `A` decodes to 7 KV (`emitted = 2`).
4. **S4:** `A` decodes to 8 KV (`emitted = 3`), completes, and releases 8 KV.
5. **S5:** `B` restores 3 KV (`recomputed = 3` or `swap_in = 3`, `emitted = 0`).
6. **S6–S7:** `B` decodes to 4 KV (`emitted = 1`), then 5 KV (`emitted = 2`), and completes.

The **Control** preset uses `capacity = 13` (exact FIFO reservation `8 + 5`) and produces zero evictions across all three policies.

### Run the pressure CLI

```sh
node pressure-cli.mjs
node pressure-cli.mjs --preset control --json
node pressure-cli.mjs --preset burst --prefill-rate 8 --swap-out-rate 64 --swap-in-rate 64
node pressure-cli.mjs --help
```
