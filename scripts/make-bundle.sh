#!/bin/bash
# Erstellt ein Offline-Paket inkl. node_modules für Server ohne Internet.
#   bash scripts/make-bundle.sh      -> dist/dreamsignagex-<version>.tar.gz
# Auf einem Rechner mit Internet ausführen, Paket dann auf den Server kopieren.
set -euo pipefail
cd "$(dirname "$0")/.."
VERSION=$(node -p "require('./package.json').version")
OUT="dist/dreamsignagex-$VERSION.tar.gz"
mkdir -p dist
npm ci --omit=dev --no-audit --no-fund
tar --exclude='./cache' --exclude='./log' --exclude='./data' --exclude='./dist' --exclude='./.git' \
    --exclude='./installscripts' --exclude='./config/local.json' \
    -czf "$OUT" .
echo "Paket erstellt: $OUT"
