#!/bin/sh
# Puts the Whisper model named by WHISPER_CPP_MODEL in /models, once, from
# a fixed revision of huggingface.co/ggerganov/whisper.cpp, and checks it
# against the checksum below. Run by the whisper-model service before the
# server starts (the server itself has no internet access).
set -eu
REVISION=5359861c739e955e79d9a303bcbc70fb988958b1
name=${WHISPER_CPP_MODEL:-small-q5_1}
case "$name" in
  # 190 MB, ~0.6 GB in use. The default.
  small-q5_1) sha=ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb ;;
  # 574 MB, ~0.85 GB in use: fewer mistakes, about four times slower.
  large-v3-turbo-q5_0) sha=394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2 ;;
  *) echo "get-model: unknown WHISPER_CPP_MODEL '$name' (small-q5_1 or large-v3-turbo-q5_0)" >&2; exit 1 ;;
esac
f=/models/ggml-$name.bin
if [ -f "$f" ] && echo "$sha  $f" | sha256sum -c --status; then
  echo "model $name ready"
  exit 0
fi
echo "downloading model $name"
curl -fsSL --retry 3 -o "$f.part" "https://huggingface.co/ggerganov/whisper.cpp/resolve/$REVISION/ggml-$name.bin"
if ! echo "$sha  $f.part" | sha256sum -c --status; then
  rm -f "$f.part"
  echo "get-model: $name doesn't match its checksum; not used" >&2
  exit 1
fi
mv "$f.part" "$f"
echo "model $name ready"
