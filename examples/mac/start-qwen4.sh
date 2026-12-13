#!/bin/bash
# Example launcher for Local LLM Chat on an Apple silicon Mac: Qwen4-35B-A3B with llama.cpp.
# See README.md in this folder. Copy it next to the model files, for example to
#   ~/models/Qwen4-35B-A3B-GSQ-RCO-GGUF/start-qwen4.sh
# and list it in launchers.json (the example beside this file lists it three times, one per window size).
#
# The app runs a .sh launcher with /bin/bash 3.2 and does not read the #! line, so this script is plain
# bash. It ends in `exec`: the launcher has to be the server itself, so that Unload ends the right process.
#
# Model: ISTA-DASLab/Qwen4-35B-A3B-GSQ-RCO-GGUF, build IQ3_XXS (about 14 GB on the GPU), plus its n-gram
# table (41 GB at BF16). llama.cpp keeps the token embedding (1 GB) in RAM and reads the n-gram table from
# the SSD one row per token, so neither counts against the GPU limit; this is what makes the model fit a
# 24 GB Mac. Measured on a 24 GB MacBook Air M5 at the full 144K window: about 18 GB wired, 42 tokens/s
# decoding, 330 tokens/s reading a 20K-token prompt.
#
# Environment (each launchers.json entry can set these in its "env"):
#   CTX            the context window in tokens (default 147456 = 144K). llama.cpp reserves the cache
#                  for the whole window when the model loads, so a smaller window frees memory at once.
#   ALIAS          the model name the server reports (default qwen4-35b-a3b). Give each window size its
#                  own name, and its own "match" in launchers.json, so that the app can tell which one is
#                  loaded.
#   LLAMA_SERVER   the llama-server program (default: the one on PATH, else Homebrew's).
#   LLAMA_ARG_LOG_FILE is set by the app to the log it shows; llama-server reads it by itself.
#
# Sampling: Qwen's recommendation for thinking mode, which Qwen4 uses unless told otherwise: temperature
# 1.0, top_p 0.95, top_k 20, min_p 0, presence_penalty 0. The app sends its own temperature with every
# request (Settings > General), so set that to 1.0 as well; boxes left empty in Settings > Model settings
# use these values.

DIR="$(cd "$(dirname "$0")" && pwd)"
CTX="${CTX:-147456}"
ALIAS="${ALIAS:-qwen4-35b-a3b}"
LLAMA_SERVER="${LLAMA_SERVER:-$(command -v llama-server || echo /opt/homebrew/bin/llama-server)}"

exec "$LLAMA_SERVER" \
  -m "$DIR/Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS-00001-of-00002.gguf" \
  --ple "$DIR/ngram/Qwen4-35B-A3B-ngram-BF16.gguf" \
  --alias "$ALIAS" \
  -ngl 99 \
  -c "$CTX" \
  -np 1 \
  -fa on \
  -ctk q8_0 -ctv q8_0 \
  -ctkd q8_0 -ctvd q8_0 \
  --spec-type draft-mtp --spec-draft-n-max 3 \
  --temp 1.0 --top-p 0.95 --top-k 20 --min-p 0 --presence-penalty 0 \
  --jinja \
  --host 127.0.0.1 --port 8080 \
  "$@"
