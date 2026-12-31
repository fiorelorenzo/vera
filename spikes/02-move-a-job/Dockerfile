# One computer: a system, git and nothing of the other one.
FROM debian:trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates procps curl && rm -rf /var/lib/apt/lists/*
