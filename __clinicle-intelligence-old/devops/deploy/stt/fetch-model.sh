#!/bin/sh
# Download the model into <dir> and check every file against SHA256SUMS. The model is gated on Hugging Face, so
# HF_TOKEN must be set. Run from this folder, with the image built:
#
#   HF_TOKEN=... ./fetch-model.sh ./stt-model
set -eu

dir="${1:?usage: fetch-model.sh <dir>}"
here="$(cd "$(dirname "$0")" && pwd)"
revision="c3e911b42149bf7a1e53d5cef9878aee87515a23"
image="${OMB_STT_IMAGE:-clinicle-stt:0.32.0}"

mkdir -p "$dir"
dir="$(cd "$dir" && pwd)"
docker run --rm -e HF_TOKEN --entrypoint hf -v "$dir:/model" "$image" \
  download CohereLabs/cohere-transcribe-arabic-07-2026 --revision "$revision" --local-dir /model
cp "$here/SHA256SUMS" "$dir/.SHA256SUMS"
(cd "$dir" && sha256sum -c .SHA256SUMS) && rm "$dir/.SHA256SUMS"
