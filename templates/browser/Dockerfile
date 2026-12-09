ARG REGISTRY=us-west1-docker.pkg.dev/pacific-cab-487716-k1/oneclaw
FROM ${REGISTRY}/runtime-base:latest

# Hosted Browser Bridge: Chromium and 1Claw Browser Bridge beside the agent's
# own process. The bridge listens on loopback only; the agent finds it in
# /tmp/1claw-bridge.json (CDP URL, tool endpoint and token).

USER root

# Fail the build if base image lacks the shell sidecar (stale runtime-base:latest).
RUN test -x /usr/local/bin/shroud-sidecar

# Debian's Chromium and enough fonts for real sites to lay out.
RUN apt-get update && apt-get install -y --no-install-recommends \
      chromium fonts-liberation fonts-noto-color-emoji ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && test -x /usr/bin/chromium

# The bridge and Chromium run as their own user, so the agent's process (as
# appuser) cannot read the bridge's environment or memory: the bb_ device
# credential and the session token stay out of the agent's reach, which is
# the bridge's whole promise. The entrypoint starts as root only to launch the
# bridge as `bridge` and then drops to appuser for everything else.
RUN useradd --system --create-home --home-dir /home/bridge --shell /usr/sbin/nologin bridge \
    && test -x /usr/bin/setpriv

# Pinned: this image runs holding the agent token and the bridge credential.
ARG BROWSER_BRIDGE_VERSION=0.5.5
RUN npm install -g "@1claw/browser-bridge@${BROWSER_BRIDGE_VERSION}" \
    && command -v 1claw-browser-bridge

WORKDIR /app/workspace
RUN chown -R appuser:appuser /app/workspace

COPY browser/entrypoint.sh /app/template-entrypoint.sh
RUN chmod +x /app/template-entrypoint.sh
# Root, for the entrypoint's one privileged step; see above.
USER root

CMD ["/app/template-entrypoint.sh"]

# npm run as root above (HOME=/app) leaves /app/.npm root-owned, and then any
# `npm install` the runtime does as appuser fails with EACCES before the app
# starts (x402 edgar-ledger, 2026-12-09). Hand the cache back.
USER root
RUN mkdir -p /app/.npm && chown -R appuser:appuser /app/.npm
USER root
