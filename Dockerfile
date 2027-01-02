# ════════════════════════════════════════════════════════════════
# Bridge — Production Dockerfile
# Sprint 50 Security Fix: güvenli multi-stage build
#
# GÜVENLİK NOTLARI:
#   • Build sırasında hiçbir secret/env inject edilmez — runtime'da .env'den okunur.
#   • node:24.20.0-bookworm-slim tabanı — CI ana runtime ile hizalıdır; proje minimum Node 22.19 uyumluluğunu ayrı CI job'ında doğrular.
#   • Non-root kullanıcı (bridge:bridge) — container breakout riski minimize.
#   • Runtime image'da devDependencies yok — npm audit surface küçültülmüş.
#   • /app/uploads dışındaki dosya sistemi read-only çalışabilir (docker compose'da
#     read_only: true + tmpfs eklenebilir, bkz. DEPLOYMENT_GUIDE.md).
#   • HEALTHCHECK wget ile yapılır; curl runtime image içine alınmaz.
# ════════════════════════════════════════════════════════════════

# ── Stage 0: the Rust game rules as WebAssembly (ADR-0019) ──────
# Only `SOCIAL_GAMES_ENGINE=shadow` or `wasm` uses it; the default engine stays TypeScript.
FROM rust:1.100.1-slim-bookworm AS game-rules
WORKDIR /src
COPY rust ./rust
# The workspace also names the phones' software renderer, which lives with the desktop arcade; cargo reads every
# member's manifest, so it has to be there (with the manifest of its own workspace, which it inherits from) even
# though the game rules do not use it.
COPY prototypes/gpui-arcade/Cargo.toml ./prototypes/gpui-arcade/Cargo.toml
COPY prototypes/gpui-arcade/soft3d ./prototypes/gpui-arcade/soft3d
# bridge-mobile also uses the desktop voice transport; Cargo resolves its manifest even for the WASM-only build.
COPY prototypes/gpui-client/Cargo.toml ./prototypes/gpui-client/Cargo.toml
COPY prototypes/gpui-client/bridge-voice ./prototypes/gpui-client/bridge-voice
RUN rustup target add wasm32-unknown-unknown \
 && cd rust && cargo build --locked -p bridge-game-rules --release --target wasm32-unknown-unknown

# ── Stage 1: Bağımlılık kurulumu + Build ────────────────────────
FROM node:24.20.0-bookworm-slim AS build

# Güvenlik: build sırasında gereksiz araçları kaldır
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-pip make g++ ca-certificates && rm -rf /var/lib/apt/lists/*   # mediasoup native build için

WORKDIR /app

# Önce sadece package.json — layer cache'i build adımından ayırmak için
COPY package*.json ./
COPY scripts ./scripts
COPY server/package*.json ./server/
COPY vendor/deepmerge ./vendor/deepmerge

# Root devDeps (esbuild + client build için)
RUN npm ci --ignore-scripts=false
# Server devDeps (tsc + ts-jest için)
RUN cd server && npm ci --ignore-scripts=false

COPY . .

# 1. Server TypeScript → server/dist/
RUN node scripts/generate-openapi-runtime.js && cd server && npm run build

# 2. Client bundle → client/dist/
RUN npm run build

# ── Stage 2: Sadece production bağımlılıkları ──────────────────
FROM node:24.20.0-bookworm-slim AS deps
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-pip make g++ ca-certificates && rm -rf /var/lib/apt/lists/*   # mediasoup native modülleri için
COPY scripts ./scripts
COPY server/package*.json ./server/
COPY vendor/deepmerge ./vendor/deepmerge
RUN cd server && npm ci --omit=dev --ignore-scripts=false

# ── Stage 3: Minimal runtime image ─────────────────────────────
FROM node:24.20.0-bookworm-slim AS runtime

# Güvenlik: imajı minimal tut — sadece wget (healthcheck için)
RUN apt-get update && apt-get install -y --no-install-recommends wget ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Non-root kullanıcı oluştur
RUN groupadd --system bridge && useradd --system --gid bridge --home-dir /app --shell /usr/sbin/nologin bridge

# Derlenmiş server kodu
COPY --from=build /app/server/dist         ./server/dist
COPY --from=game-rules /src/rust/target/wasm32-unknown-unknown/release/bridge_game_rules.wasm ./server/dist/game-rules.wasm
COPY --from=build /app/server/package.json ./server/package.json

# Derlenmiş client kodu
COPY --from=build /app/client/dist         ./client/dist

# Built-in plugin manifestleri ve derlenmiş index.js dosyaları
COPY --from=build /app/plugins             ./server/plugins

# Production bağımlılıkları
COPY --from=deps  /app/server/node_modules ./server/node_modules

# Uploads + data dizinleri — sadece bunlar yazılabilir (kod: server/dist → ../uploads)
RUN mkdir -p /app/server/uploads /app/server/uploads/_quarantine /app/data \
 && chown -R bridge:bridge /app \
 && chmod 750 /app/server/uploads /app/data

# Non-root olarak çalış
USER bridge

# Yalnızca container-internal — reverse proxy (nginx/caddy) dışarı yönlendirir
EXPOSE 3001

# ── Güvenlik kontrol noktası ─────────────────────────────────
# JWT_SECRET ve REFRESH_SECRET eksikse server/middleware/auth.ts zaten
# process.exit(1) ile durur. Dockerfile'da bu değerler ARG/ENV olarak
# TANIMLANMAMALI — secret'lar yalnızca runtime'da .env / docker secrets
# / k8s secrets üzerinden inject edilmelidir.
# Bkz. DEPLOYMENT_GUIDE.md → "Güvenli Secret Yönetimi"

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -qO- http://localhost:3001/api/health/ready || exit 1

CMD ["node", "server/dist/index.js"]
