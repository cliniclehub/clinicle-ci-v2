#!/bin/sh
# Entrypoint of the stt image: start `vllm serve "$@"` only when the GPU has room for the model.
# The rule is used + OMB_STT_GPU_NEED_MIB must stay under OMB_STT_GPU_MAX_USED_PERCENT of the card (7168 MiB and
# 83 percent: about 7 GB more on top of what is in use must stay under 80 of 96 GB). A card that is too full would make
# the driver evict another process's memory (WDDM), so refusing to start is the safe answer.
# OMB_STT_KEY, when set, is passed to vLLM as its API key.
set -eu

need="${OMB_STT_GPU_NEED_MIB:-7168}"
percent="${OMB_STT_GPU_MAX_USED_PERCENT:-83}"

if ! reading="$(nvidia-smi --query-gpu=memory.used,memory.total --format=csv,noheader,nounits)"; then
  echo "gpu-check: nvidia-smi failed, so the GPU's free memory is unknown" >&2
  exit 1
fi
reading="$(echo "$reading" | head -n 1)"  # the first GPU
used="${reading%%,*}"
total="${reading##*,}"
used="$(echo "$used" | tr -d ' ')"
total="$(echo "$total" | tr -d ' ')"

if [ $((used + need)) -gt $((total * percent / 100)) ]; then
  echo "gpu-check: ${used} MiB of ${total} MiB are in use and the model needs about ${need} MiB; the limit is ${percent}% of the card. Not starting." >&2
  exit 1
fi

if [ -n "${OMB_STT_KEY:-}" ]; then
  exec vllm serve "$@" --api-key "$OMB_STT_KEY"
fi
exec vllm serve "$@"
