# One image for a cloud sandbox and for his own computers (Linux, or Windows and macOS through Docker).
# docker build -t remy-runner -f sandbox/Dockerfile .
# With --build-context codex=<unpacked Codex package>, that is used instead of downloading it.
ARG TARGETARCH
# The releases Remy pins, as in vendor/t3code/apps/server/src/provider/CodexInstallation.ts. Only the one for this computer's processor is downloaded.
FROM scratch AS release-amd64
ADD --checksum=sha256:1d44b28bc4ac9937d7d3532264baa68a507ce364956a0d4ebb856f331cdee254 https://github.com/openai/codex/releases/download/rust-v0.166.0/codex-package-x86_64-unknown-linux-musl.tar.gz /codex.tar.gz

FROM scratch AS release-arm64
ADD --checksum=sha256:7821b77dda2e6283fb1f63f3165177a271da8833e857cf673c6ca1c9db3bfcc6 https://github.com/openai/codex/releases/download/rust-v0.166.0/codex-package-aarch64-unknown-linux-musl.tar.gz /codex.tar.gz

FROM release-${TARGETARCH} AS release

FROM --platform=$BUILDPLATFORM node:24.12.0-bookworm-slim AS download
COPY --from=release /codex.tar.gz /
RUN mkdir /codex && tar -xzf /codex.tar.gz -C /codex

FROM scratch AS codex
COPY --from=download /codex /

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
