FROM debian:trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends chromium fonts-noto-core fonts-noto-color-emoji ca-certificates && rm -rf /var/lib/apt/lists/* && useradd -m person
USER person
ENTRYPOINT ["chromium", "--headless=new", "--remote-debugging-address=127.0.0.1", "--user-data-dir=/home/person/profile", "--no-first-run", "--disable-sync", "--disable-background-networking", "--disable-component-update", "--hide-scrollbars"]
