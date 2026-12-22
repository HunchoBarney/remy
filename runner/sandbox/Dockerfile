# One image for a cloud sandbox and for his own computers (Linux, or Windows and macOS through Docker).
# docker build -t remy-runner -f sandbox/Dockerfile --build-context codex=<unpacked Codex package> .
FROM node:24.12.0-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates python3 make g++ \
 && rm -rf /var/lib/apt/lists/* \
 && corepack enable \
 && groupadd -g 10001 git && useradd -u 10001 -g git -M -d /nonexistent git \
 && groupadd -g 10002 codex && useradd -u 10002 -g codex -M -d /data/codex codex \
 && mkdir -p /data && chmod 711 /data
COPY --from=codex bin /opt/codex/bin
COPY --from=codex codex-path /opt/codex/codex-path
COPY --from=codex codex-resources/bwrap /opt/codex/codex-resources/bwrap
COPY --from=codex codex-package.json /opt/codex/
COPY package.json /app/
COPY src /app/src
WORKDIR /app
CMD ["node", "src/main.ts"]
