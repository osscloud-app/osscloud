# The notetaker's speech to text: whisper.cpp's HTTP server (MIT;
# github.com/ggml-org/whisper.cpp), built from a release tag, CPU only.
# One image for any x86-64 or arm64 CPU: ggml picks the best
# code path (AVX2, AVX-512, NEON…) when it starts. MP3 is decoded in the
# server itself (no ffmpeg). scripts/notetaker-sync.sh builds it.
FROM debian:trixie-slim AS build
RUN apt-get update \
 && apt-get install -y --no-install-recommends build-essential cmake git ca-certificates \
 && rm -rf /var/lib/apt/lists/*
# The release and the commit it must point at (Renovate updates both).
ARG WHISPER_CPP_VERSION=v1.9.6
ARG WHISPER_CPP_COMMIT=96ec4d9823e9d0211944172da35f9f29134af990
RUN git clone -q --depth 1 --branch "$WHISPER_CPP_VERSION" https://github.com/ggml-org/whisper.cpp /src \
 && test "$(git -C /src rev-parse HEAD)" = "$WHISPER_CPP_COMMIT"
WORKDIR /src
RUN cmake -B build -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=ON \
      -DGGML_NATIVE=OFF -DGGML_BACKEND_DL=ON -DGGML_CPU_ALL_VARIANTS=ON \
      -DWHISPER_BUILD_TESTS=OFF -DWHISPER_SDL2=OFF -DWHISPER_CURL=OFF \
 && cmake --build build -j 4 --target whisper-server \
 && mkdir -p /out/lib && cp build/bin/whisper-server /out/ \
 && find build -name '*.so*' -exec cp -P {} /out/lib/ \;

FROM debian:trixie-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends libgomp1 curl ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && useradd -r -u 1000 -m whisper \
 && mkdir /models && chown whisper /models
COPY --from=build /out/whisper-server /usr/local/bin/
COPY --from=build /out/lib/ /usr/local/lib/whisper/
COPY get-model.sh /usr/local/bin/get-model
ENV LD_LIBRARY_PATH=/usr/local/lib/whisper
USER whisper
# ggml loads its CPU backends from the working directory.
WORKDIR /usr/local/lib/whisper
ENTRYPOINT ["whisper-server"]
