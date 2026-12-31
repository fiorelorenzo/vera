FROM debian:trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends chromium xvfb xauth fonts-noto-core fonts-noto-color-emoji ca-certificates && rm -rf /var/lib/apt/lists/* && useradd -m person \
 && mkdir -p /etc/chromium/policies/managed && echo '{"PasswordManagerEnabled":false,"AutofillAddressEnabled":false,"AutofillCreditCardEnabled":false,"WebRtcIPHandling":"disable_non_proxied_udp"}' > /etc/chromium/policies/managed/nothing-kept.json
COPY inside.ts gate.ts /
USER person
# Bun is the one of the computer that starts the container, lent to it.
ENTRYPOINT ["bun", "/inside.ts"]
