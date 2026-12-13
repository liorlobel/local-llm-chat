# Example: Qwen4-35B-A3B on a 24 GB Apple silicon Mac

A launcher script and a `launchers.json` that load Qwen4-35B-A3B with llama.cpp from the **Models** button,
at three context window sizes. They were set up and measured on a MacBook Air M5 with 24 GB; the same files
work on any Apple silicon Mac with the memory for them.

| File | What it is |
| --- | --- |
| `start-qwen4.sh` | Starts `llama-server` with the model. The window size and the model name come from `CTX` and `ALIAS`. |
| `launchers.json` | Lists the script three times: 144K, 100K and 64K. |

## Why this build

Qwen4-35B-A3B has 35B weights plus a 20.5B-parameter n-gram table. Most Mac builds of it (MLX 3-bit and 4-bit,
about 31 GB) load that table into memory and do not fit 24 GB. ISTA-DASLab's GGUF builds keep the table in a
file of its own, which llama.cpp reads from the SSD one row per token; only the model itself, about 14 GB for
the IQ3_XXS build, goes to the GPU. The IQ3_XXS build scores as the full model does on ISTA-DASLab's benchmarks
(100.2% of BF16 over five tasks).

## Set it up

1. Install llama.cpp (a build from December 4, 2026 or later has Qwen4) and the Hugging Face downloader:

   ```bash
   brew install llama.cpp
   ```

   ```bash
   pip install -U "huggingface_hub[hf_xet]"
   ```

2. Download the model file (15.5 GB) and the n-gram table (41 GB). Name the two files: with `--include`
   followed by several patterns, `hf download` may take the later patterns for file names and skip the model.

   ```bash
   hf download ISTA-DASLab/Qwen4-35B-A3B-GSQ-RCO-GGUF Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS-00001-of-00002.gguf ngram/Qwen4-35B-A3B-ngram-BF16.gguf --local-dir ~/models/Qwen4-35B-A3B-GSQ-RCO-GGUF
   ```

   The table also comes at Q8_0 (`ngram/Qwen4-35B-A3B-ngram-Q8_0.gguf`, 21.8 GB) for less disk space;
   ISTA-DASLab has not benchmarked it. Keep the folder out of Desktop, Documents and Downloads, which macOS
   protects (see *Loading models from the app (macOS)* in the main README).

3. Copy `start-qwen4.sh` into that folder:

   ```bash
   cp examples/mac/start-qwen4.sh ~/models/Qwen4-35B-A3B-GSQ-RCO-GGUF/
   ```

4. In the app, **Settings > Local models > Edit launchers.json**, and replace its contents with
   `launchers.json` from here (or add its three entries to yours). Then pick a size from **Models**.

5. Recommended settings in the app:
   - **Settings > General > Temperature: 1.0.** The app sends its temperature with every request, and Qwen
     recommends 1.0 for thinking mode, which Qwen4 uses by default. The other sampling values come from the
     script.
   - **Context length: 0**, so that the app reads the window from the server. llama.cpp fixes the window when
     the model loads; the field is only sent to Ollama.
   - **Settings > Local models > Unload the model after 15 minutes without chatting**, so that the memory the
     model holds is given back when it is not used. Only a model this app loaded is unloaded.

## Memory

llama.cpp reserves the cache for the whole window when the model loads, so the size picked is held from the
start, however short the chat. The model itself takes about 14 GB on the GPU and the token embedding 1 GB of
RAM; the cache is stored at 8 bits.

| Entry | Window | Wired in total (about) |
| --- | --- | --- |
| Qwen4-35B-A3B | 147,456 (144K) | 18 GB (measured) |
| Qwen4-35B-A3B 100K | 102,400 | 17.5 GB |
| Qwen4-35B-A3B 64K | 65,536 | 17 GB |

On a 24 GB Mac the model fits under macOS's default limit for the GPU (17.8 GB there) without changing
`iogpu.wired_limit_mb`, but other apps are moved to compressed memory and swap while it runs: quit heavy ones,
or unload the model when you are done.

Measured at 144K on the MacBook Air M5: 42 tokens per second writing, 330 tokens per second reading a
20,000-token prompt (about a minute), and a fact placed in the middle of that prompt was found.

## Why three entries and three names

The app tells which entry is loaded by looking for its `match` in the model name the server reports. All three
start the same model, so each sets its own `ALIAS` (the reported name) and the same text as its `match`;
otherwise the app could not tell 64K from 144K, and a switch between them would look like "already loaded".
The app keeps per-model settings (Settings > Model settings) under that name, so each size has its own.
