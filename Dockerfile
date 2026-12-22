# Self-host CodeLoops: docker build -t codeloops .
#   docker run -p 4777:4777 -v codeloops:/data -v codeloops-key:/key codeloops
# The server key (/key) seals API key secrets; keep it in its own volume, apart from /data.
# Hosted with self-service signup: add -e CODELOOPS_SIGNUP=open
FROM oven/bun:1.3.3 AS build
WORKDIR /src
COPY package.json bun.lock ./
COPY packages ./packages
RUN bun install --frozen-lockfile --production --ignore-scripts
RUN bun build packages/cli/src/main.ts --compile --outfile /codeloops

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends jq ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --from=build /codeloops /usr/local/bin/codeloops
ENV CODELOOPS_DATA=/data
ENV CODELOOPS_SERVER_KEY_FILE=/key/server.key
VOLUME /data /key
EXPOSE 4777
ENTRYPOINT ["codeloops"]
CMD ["serve", "--host", "0.0.0.0", "--port", "4777"]
