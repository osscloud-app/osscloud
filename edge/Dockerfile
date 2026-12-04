# Front-door Caddy: the stock image plus two plug-ins:
# - caddy-dns/cloudflare lets Caddy prove domain ownership through DNS and so
#   get one wildcard certificate per workspace (*.acme.example.com).
# - caddyserver/replace-response (Caddy's own) adds where.js to app pages
#   shown in the launcher's frame.
ARG CADDY_VERSION=2.11.9
FROM caddy:${CADDY_VERSION}-builder-alpine AS build
ARG CADDY_DNS_CLOUDFLARE_VERSION=v0.2.4
ARG REPLACE_RESPONSE_VERSION=v0.0.0-20250618171559-80962887e4c6
# The builder image builds its own Caddy version (its CADDY_VERSION env).
RUN xcaddy build \
    --with github.com/caddy-dns/cloudflare@${CADDY_DNS_CLOUDFLARE_VERSION} \
    --with github.com/caddyserver/replace-response@${REPLACE_RESPONSE_VERSION}

FROM caddy:${CADDY_VERSION}-alpine
COPY --from=build /usr/bin/caddy /usr/bin/caddy
