#!/bin/bash
# =============================================================================
# Lädt alles, was install-server.sh offline braucht, in einen Ordner:
#   <ziel>/debs/*.deb          ffmpeg, poppler-utils, LibreOffice (ohne GUI/Java),
#                              Schriften, nginx, certbot, realmd/sssd/adcli (AD-Join)
#                              – inkl. aller Abhängigkeiten
#   <ziel>/node-v*-linux-*.tar.xz + SHASUMS256.txt   Node.js LTS (geprüft)
#
# Auf einer Debian-13-Maschine MIT Internet ausführen, die denselben Stand wie
# der Zielserver hat (gleiche Debian-Version, möglichst gleiche Punktversion).
# Für Sicherheitsupdates im Offline-Netz einfach erneut ausführen und auf dem
# Server install-server.sh --offline <ziel> laufen lassen.
#
#   sudo bash fetch-offline-deps.sh /srv/ds-offline [--no-office] [--no-nginx] [--no-ad] [--node-major 24]
# =============================================================================
set -euo pipefail

DEST="${1:-}"
[ -n "$DEST" ] || { echo "Aufruf: $0 <zielordner> [--no-office] [--node-major N]"; exit 1; }
shift
WITH_OFFICE=1
WITH_NGINX=1
WITH_AD=1
NODE_MAJOR=24
while [ $# -gt 0 ]; do
  case "$1" in
    --no-office)  WITH_OFFICE=0; shift ;;
    --no-nginx)   WITH_NGINX=0; shift ;;
    --no-ad)      WITH_AD=0; shift ;;
    --node-major) NODE_MAJOR="$2"; shift 2 ;;
    *) echo "Unbekannte Option: $1"; exit 1 ;;
  esac
done

PKGS=(ffmpeg poppler-utils fonts-dejavu-core fonts-liberation2 curl ca-certificates xz-utils)
[ "$WITH_NGINX" -eq 1 ] && PKGS+=(nginx certbot)
[ "$WITH_AD" -eq 1 ] && PKGS+=(realmd sssd sssd-tools adcli libnss-sss libpam-sss bind9-dnsutils)
[ "$WITH_OFFICE" -eq 1 ] && PKGS+=(libreoffice-nogui fonts-crosextra-carlito fonts-crosextra-caladea fonts-noto-core)

ARCH=$(dpkg --print-architecture)
case "$ARCH" in amd64) NODE_ARCH=x64 ;; arm64) NODE_ARCH=arm64 ;; *) echo "Architektur $ARCH nicht unterstützt"; exit 1 ;; esac

mkdir -p "$DEST/debs"
DEST=$(readlink -f "$DEST")

echo "==> apt-Paketlisten aktualisieren"
apt-get update

echo "==> Abhängigkeiten auflösen (ohne Recommends)"
mapfile -t ALL < <(apt-cache depends --recurse --no-recommends --no-suggests --no-conflicts \
  --no-breaks --no-replaces --no-enhances "${PKGS[@]}" | grep -E '^[a-z0-9]' | sort -u)
echo "    ${#ALL[@]} Pakete"

echo "==> Pakete laden nach $DEST/debs"
rm -f "$DEST"/debs/*.deb
FAILED=0
( cd "$DEST/debs"
  for p in "${ALL[@]}"; do
    apt-get download -q "$p" >/dev/null 2>&1 || { echo "    übersprungen (virtuell/nicht vorhanden): $p"; FAILED=$((FAILED+1)); }
  done )
echo "    $(ls "$DEST"/debs/*.deb | wc -l) .deb-Dateien, $(du -sh "$DEST/debs" | cut -f1)"

echo "==> Node.js $NODE_MAJOR LTS laden"
BASE="https://nodejs.org/dist/latest-v${NODE_MAJOR}.x"
rm -f "$DEST"/node-v*.tar.xz
curl -fsSL "$BASE/SHASUMS256.txt" -o "$DEST/SHASUMS256.txt"
NAME=$(grep -oE "node-v[0-9.]+-linux-${NODE_ARCH}\.tar\.xz" "$DEST/SHASUMS256.txt" | head -1)
curl -fsSL "$BASE/$NAME" -o "$DEST/$NAME"
( cd "$DEST" && grep " $NAME\$" SHASUMS256.txt | sha256sum -c - )

cat > "$DEST/README.txt" <<EOF
DreamSignageX Offline-Abhängigkeiten
Erstellt: $(date -Iseconds) auf $(. /etc/os-release; echo "$PRETTY_NAME") ($ARCH)
Node.js:  $NAME
Pakete:   ${PKGS[*]}

Installation/Update auf dem Server:
  sudo bash install-server.sh --bundle dreamsignagex-<version>.tar.gz --offline $DEST
EOF
echo "==> Fertig: $DEST"
