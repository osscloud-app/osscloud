# The phone's call server: Asterisk (GPL-2.0; asterisk.org), built from a
# release tarball checked against its SHA-256, with the bundled pjproject.
# Also carries flite, which turns the recording notice text into speech.
# scripts/phone-sync.sh builds it.
FROM debian:trixie-slim AS build
RUN apt-get update \
 && apt-get install -y --no-install-recommends build-essential pkg-config curl ca-certificates bzip2 patch \
      libedit-dev libjansson-dev libxml2-dev uuid-dev libsqlite3-dev libssl-dev libsrtp2-dev libcurl4-openssl-dev \
 && rm -rf /var/lib/apt/lists/*
# The release and its checksum (Renovate updates both).
ARG ASTERISK_VERSION=22.12.0
ARG ASTERISK_SHA256=f8b2ba98aac6c4ff3376bc0a2868bea6ed577ca684efb7ec739ae6e8ce6e35e2
RUN curl -fsSLo /tmp/asterisk.tar.gz "https://downloads.asterisk.org/pub/telephony/asterisk/releases/asterisk-$ASTERISK_VERSION.tar.gz" \
 && echo "$ASTERISK_SHA256  /tmp/asterisk.tar.gz" | sha256sum -c - \
 && mkdir /src && tar -xzf /tmp/asterisk.tar.gz -C /src --strip-components=1
WORKDIR /src
RUN ./configure --with-pjproject-bundled --with-srtp --without-x11 --without-gtk2 >/dev/null \
 && make menuselect.makeopts >/dev/null \
 && menuselect/menuselect --disable BUILD_NATIVE \
      --enable CORE-SOUNDS-EN-ULAW --disable CORE-SOUNDS-EN-GSM \
      --enable MOH-OPSOUND-ULAW --disable MOH-OPSOUND-WAV \
      menuselect.makeopts \
 && (make -j"$(( $(nproc) > 4 ? 4 : $(nproc) ))" >/dev/null 2>&1 || make)
# Installs into /out, without headers and /var/run.
RUN make install DESTDIR=/out >/dev/null \
 && rm -rf /out/usr/include /out/var/run

FROM debian:trixie-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends libedit2 libjansson4 libxml2 libuuid1 libsqlite3-0 libssl3t64 libsrtp2-1 libcurl4t64 \
      ca-certificates flite \
 && rm -rf /var/lib/apt/lists/* \
 && useradd -r -u 1000 -m asterisk
COPY --from=build /out/ /
COPY phone-done.sh /usr/local/bin/phone-done
COPY conf/ /etc/asterisk/
RUN ldconfig && chmod 755 /usr/local/bin/phone-done \
 && mkdir -p /etc/asterisk/generated /var/lib/asterisk/db /var/lib/asterisk/sounds/phone /recordings /var/spool/asterisk /var/run/asterisk /var/log/asterisk \
 && chown -R asterisk /var/lib/asterisk /var/spool/asterisk /var/run/asterisk /var/log/asterisk /recordings
USER asterisk
ENTRYPOINT ["asterisk", "-f"]
