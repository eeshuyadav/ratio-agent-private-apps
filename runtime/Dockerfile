FROM rust:1-bookworm AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY crates crates
RUN cargo build --release --bin gateway --bin platform-api

FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends bubblewrap ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /src/target/release/gateway /src/target/release/platform-api /usr/local/bin/
COPY package.json ./
COPY shim/src shim/src
COPY apps apps
ENV APPS_DIR=/app/apps NODE_ENV=production
USER node
