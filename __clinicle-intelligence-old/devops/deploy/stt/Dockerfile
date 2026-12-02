# The speech-to-text engine: vLLM serving Cohere Transcribe Arabic (SPEC.md C-3.7). The base image has no audio
# decoder for the transcription route, so librosa and soundfile are added at the versions the measured setup used.
#
#   docker build -t clinicle-stt:0.32.0 devops/deploy/stt
#
# Never start this on a box that already serves a model on the GPU: gpu-check.sh refuses when the card is too full.
FROM vllm/vllm-openai:v0.32.0
# Should the base image hold onnxruntime (not checked), it keeps no telemetry either (DECISIONS 104).
ENV ORT_DISABLE_TELEMETRY=1
RUN pip install --no-cache-dir librosa==1.0.1 soundfile==0.14.0
COPY gpu-check.sh /usr/local/bin/gpu-check.sh
ENTRYPOINT ["/usr/local/bin/gpu-check.sh"]
