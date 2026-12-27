#!/bin/bash
# =============================================================================
# DreamSignageX – Server-Installation für Debian 13 (trixie)
#
# Installiert bzw. aktualisiert:
#   - Node.js LTS (offizielles Binary nach /opt/node; Debians nodejs-Paket ist
#     Node 20 und upstream seit April 2026 ohne Support)
#   - ffmpeg, poppler-utils, LibreOffice (ohne GUI, ohne Java) + Schriften
#   - DreamSignageX nach /opt/ds, Daten nach /var/lib/ds, Dienstbenutzer "ds",
#     systemd-Dienst "ds"
#   - realmd/sssd/adcli für den AD-Domain-Join (configure-intranet.sh --ad-domain)
#   - nginx davor (Port 80) + certbot; die Anwendung lauscht nur auf 127.0.0.1:3000.
#     HTTPS danach mit:  sudo bash /opt/ds/scripts/configure-intranet.sh --help
#     (Kiosks bleiben auch mit HTTPS per HTTP erreichbar)
#
# Online (Testphase mit Internet):
#   sudo bash install-server.sh --bundle dreamsignagex-2.0.0.tar.gz
#
# Online direkt von GitHub (kein Paket kopieren, nur dieses Skript laden):
#   curl -fsSLO https://raw.githubusercontent.com/<besitzer>/<repo>/master/scripts/install-server.sh
#   sudo bash install-server.sh --github <besitzer>/<repo>
#   (nicht "curl … | bash": apt/npm würden den Rest des Skripts aus der Pipe lesen)
#
# Offline (Ordner aus fetch-offline-deps.sh, enthält debs/ und node-*.tar.xz):
#   sudo bash install-server.sh --bundle dreamsignagex-2.0.0.tar.gz --offline /media/usb/ds-offline
#
# Erneut ausführen = Update. config/local.json, Daten (Datenbank + hochgeladene
# Dateien), Cache und Logs bleiben.
#
# SICHERN: /var/lib/ds (Datenbank ds.sqlite + media/) und /opt/ds/config/local.json
#
# Optionen:
#   --bundle DATEI      App-Paket aus scripts/make-bundle.sh (sonst: das Verzeichnis,
#                       in dem dieses Skript liegt, falls dort server.js + node_modules sind)
#   --github B/R[@REF]  Quellcode von GitHub laden (Repo B/R, Branch/Tag/Commit REF,
#                       Standard master) und auf dem Server bauen (npm ci). Statt --bundle
#   --offline ORDNER    Pakete/Node aus ORDNER statt aus dem Internet
#   --data PFAD         Datenverzeichnis (Standard: /var/lib/ds), nur bei Erstinstallation
#   --no-nginx          ohne nginx: Anwendung lauscht direkt auf --port (Standard 80),
#                       kein HTTPS möglich. Nur bei Erstinstallation
#   --port N            Port der Anwendung (Standard: 3000 hinter nginx, sonst 80),
#                       nur bei Erstinstallation
#   --no-office         LibreOffice nicht installieren (keine Office-Dateien)
#   --no-ad             Pakete für den AD-Domain-Join nicht installieren
#   --node-major N      Node.js-Hauptversion (Standard: 24)
# =============================================================================
set -euo pipefail

APP_DIR=/opt/ds
NODE_DIR=/opt/node
SVC_USER=ds
SVC_NAME=ds
DATA_DIR=/var/lib/ds
HTTP_PORT=""
WITH_NGINX=1
NODE_MAJOR=24
NODE_MIN=22
BUNDLE=""
GITHUB=""
OFFLINE=""
WITH_OFFICE=1
WITH_AD=1

# Pakete ohne "Recommends" – vermeidet u.a. Java (LibreOffice-Calc-JDBC, CVE-2026-63277)
APT_BASE=(ffmpeg poppler-utils fonts-dejavu-core fonts-liberation2 curl ca-certificates xz-utils)
APT_WEB=(nginx certbot)
# AD-Join (realm join) + DNS-Selbstregistrierung durch sssd (nsupdate, dig)
APT_AD=(realmd sssd sssd-tools adcli libnss-sss libpam-sss bind9-dnsutils)
APT_OFFICE=(libreoffice-nogui fonts-crosextra-carlito fonts-crosextra-caladea fonts-noto-core)

log()  { echo -e "\e[1;34m==>\e[0m $*"; }
warn() { echo -e "\e[1;33m[!]\e[0m $*" >&2; }
die()  { echo -e "\e[1;31m[x]\e[0m $*" >&2; exit 1; }

while [ $# -gt 0 ]; do
  case "$1" in
    --bundle)     BUNDLE="$(readlink -f "$2")"; shift 2 ;;
    --github)     [ $# -ge 2 ] || die "--github braucht BESITZER/REPO[@REF]"; GITHUB="$2"; shift 2 ;;
    --offline)    OFFLINE="$(readlink -f "$2")"; shift 2 ;;
    --data)       DATA_DIR="$2"; shift 2 ;;
    --port)       HTTP_PORT="$2"; shift 2 ;;
    --no-office)  WITH_OFFICE=0; shift ;;
    --no-nginx)   WITH_NGINX=0; shift ;;
    --no-ad)      WITH_AD=0; shift ;;
    --node-major) NODE_MAJOR="$2"; shift 2 ;;
    -h|--help)    sed -n '2,45p' "$0"; exit 0 ;;
    *) die "Unbekannte Option: $1 (siehe --help)" ;;
  esac
done

[ "$EUID" -eq 0 ] || die "Bitte als root ausführen."
. /etc/os-release
[ "${ID:-}" = "debian" ] || warn "Getestet für Debian 13 – gefunden: ${PRETTY_NAME:-unbekannt}"
ARCH=$(dpkg --print-architecture)
case "$ARCH" in amd64) NODE_ARCH=x64 ;; arm64) NODE_ARCH=arm64 ;; *) die "Nicht unterstützte Architektur: $ARCH" ;; esac
[ -n "$OFFLINE" ] && [ ! -d "$OFFLINE" ] && die "Offline-Ordner nicht gefunden: $OFFLINE"
if [ -n "$GITHUB" ]; then
  [ -z "$BUNDLE" ] || die "--github und --bundle schließen sich aus"
  [ -z "$OFFLINE" ] || die "--github braucht Internet und passt nicht zu --offline"
  GH_REPO="${GITHUB%%@*}"
  GH_REF="master"
  [[ "$GITHUB" == *@* ]] && GH_REF="${GITHUB#*@}"
  [[ "$GH_REPO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || die "--github erwartet BESITZER/REPO[@REF], z.B. --github meinname/DreamSignage@master"
  [[ "$GH_REF" =~ ^[A-Za-z0-9_./-]+$ ]] || die "Ungültige Referenz: $GH_REF"
fi

# ------------------------------------------------------------------ Pakete
# Bei einem Update entscheidet die vorhandene Konfiguration über den nginx-Betrieb
if [ -f "$APP_DIR/config/local.json" ] && command -v node >/dev/null 2>&1; then
  OLD_BIND=$(node -e "const c=require('$APP_DIR/config/local.json');console.log((c.server&&c.server.bind)||'')" 2>/dev/null || true)
  if [ "$OLD_BIND" = "127.0.0.1" ]; then WITH_NGINX=1; else WITH_NGINX=0; fi
fi
[ -n "$HTTP_PORT" ] || { [ "$WITH_NGINX" -eq 1 ] && HTTP_PORT=3000 || HTTP_PORT=80; }

PKGS=("${APT_BASE[@]}")
[ "$WITH_NGINX" -eq 1 ] && PKGS+=("${APT_WEB[@]}")
[ "$WITH_OFFICE" -eq 1 ] && PKGS+=("${APT_OFFICE[@]}")
[ "$WITH_AD" -eq 1 ] && PKGS+=("${APT_AD[@]}")

export DEBIAN_FRONTEND=noninteractive
if [ -n "$OFFLINE" ]; then
  log "Installiere Pakete aus $OFFLINE/debs (offline)"
  ls "$OFFLINE"/debs/*.deb >/dev/null 2>&1 || die "Keine .deb-Dateien in $OFFLINE/debs"
  apt-get install -y --no-install-recommends --no-download "$OFFLINE"/debs/*.deb
else
  log "Installiere Pakete per apt: ${PKGS[*]}"
  apt-get update
  apt-get install -y --no-install-recommends "${PKGS[@]}"
fi

if command -v java >/dev/null 2>&1; then
  warn "Java ist installiert. LibreOffice kann damit Datenbank-Funktionen aus Dokumenten ausführen"
  warn "(CVE-2026-63277). Wenn Java nicht anderweitig gebraucht wird: apt purge default-jre-headless"
fi

# ------------------------------------------------------------------ Node.js
node_major() { command -v node >/dev/null 2>&1 && node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0; }

install_node_tarball() {
  local tarball="$1"
  log "Installiere Node.js aus $(basename "$tarball") nach $NODE_DIR"
  rm -rf "$NODE_DIR.new"
  mkdir -p "$NODE_DIR.new"
  tar -xJf "$tarball" -C "$NODE_DIR.new" --strip-components=1
  rm -rf "$NODE_DIR"
  mv "$NODE_DIR.new" "$NODE_DIR"
  ln -sf "$NODE_DIR/bin/node" /usr/local/bin/node
  ln -sf "$NODE_DIR/bin/npm" /usr/local/bin/npm
}

verify_sha() { # datei shasums-datei
  local name; name=$(basename "$1")
  local want; want=$(grep " $name\$" "$2" | awk '{print $1}')
  [ -n "$want" ] || die "Keine Prüfsumme für $name in $(basename "$2")"
  echo "$want  $1" | sha256sum -c --quiet - || die "Prüfsumme von $name stimmt nicht!"
}

CUR_MAJOR=$(node_major)
if [ -n "$OFFLINE" ]; then
  TB=$(ls "$OFFLINE"/node-v*-linux-"$NODE_ARCH".tar.xz 2>/dev/null | sort -V | tail -1 || true)
  if [ -n "$TB" ]; then
    [ -f "$OFFLINE/SHASUMS256.txt" ] && verify_sha "$TB" "$OFFLINE/SHASUMS256.txt" || warn "Keine SHASUMS256.txt – Node-Tarball ungeprüft"
    NEW_VER=$(basename "$TB" | sed -E 's/^node-v([0-9.]+)-.*/\1/')
    if [ "$(command -v node >/dev/null && node -v | tr -d v || echo 0)" != "$NEW_VER" ]; then install_node_tarball "$TB"; fi
  elif [ "$CUR_MAJOR" -lt "$NODE_MIN" ]; then
    die "Node.js >= $NODE_MIN fehlt und kein node-*.tar.xz in $OFFLINE"
  fi
else
  BASE="https://nodejs.org/dist/latest-v${NODE_MAJOR}.x"
  TMP=$(mktemp -d)
  curl -fsSL "$BASE/SHASUMS256.txt" -o "$TMP/SHASUMS256.txt"
  NAME=$(grep -oE "node-v[0-9.]+-linux-${NODE_ARCH}\.tar\.xz" "$TMP/SHASUMS256.txt" | head -1)
  [ -n "$NAME" ] || die "Node.js $NODE_MAJOR nicht gefunden unter $BASE"
  NEW_VER=$(echo "$NAME" | sed -E 's/^node-v([0-9.]+)-.*/\1/')
  if [ "$(command -v node >/dev/null && node -v | tr -d v || echo 0)" != "$NEW_VER" ]; then
    log "Lade Node.js $NEW_VER"
    curl -fsSL "$BASE/$NAME" -o "$TMP/$NAME"
    verify_sha "$TMP/$NAME" "$TMP/SHASUMS256.txt"
    install_node_tarball "$TMP/$NAME"
  else
    log "Node.js $NEW_VER ist aktuell"
  fi
  rm -rf "$TMP"
fi
[ "$(node_major)" -ge "$NODE_MIN" ] || die "Node.js-Version zu alt: $(node -v 2>/dev/null || echo keine)"
NODE_BIN=$(readlink -f "$(command -v node)")
log "Node.js $(node -v) ($NODE_BIN)"

# ------------------------------------------------------------------ Quellcode von GitHub
GH_SRC=""
if [ -n "$GITHUB" ]; then
  GH_SRC=$(mktemp -d)
  chmod 755 "$GH_SRC"   # mktemp: 700 – tar würde das sonst auf $APP_DIR übertragen
  trap 'rm -rf "$GH_SRC"' EXIT
  log "Lade $GH_REPO ($GH_REF) von GitHub"
  curl -fsSL "https://codeload.github.com/$GH_REPO/tar.gz/$GH_REF" \
    | tar -xz -C "$GH_SRC" --strip-components=1 --no-same-owner \
    || die "Download fehlgeschlagen (Repo/Referenz prüfen, Repo muss öffentlich sein)"
  [ -f "$GH_SRC/server.js" ] && [ -f "$GH_SRC/package-lock.json" ] || die "$GH_REPO@$GH_REF ist kein DreamSignageX-Quellcode"
  log "Version $(cd "$GH_SRC" && node -p "require('./package.json').version"), installiere Abhängigkeiten (npm ci)"
  (cd "$GH_SRC" && npm ci --omit=dev --no-audit --no-fund --ignore-scripts) || die "npm ci fehlgeschlagen"
fi

# ------------------------------------------------------------------ Benutzer
if ! id "$SVC_USER" >/dev/null 2>&1; then
  log "Lege Dienstbenutzer $SVC_USER an"
  useradd --system --home-dir "$APP_DIR/cache/home" --shell /usr/sbin/nologin "$SVC_USER"
fi

# ------------------------------------------------------------------ Anwendung
FIRST_INSTALL=0
[ -f "$APP_DIR/server.js" ] || FIRST_INSTALL=1
systemctl stop "$SVC_NAME" 2>/dev/null || true
mkdir -p "$APP_DIR"

if [ -n "$BUNDLE" ] || [ -n "$GH_SRC" ]; then
  [ -z "$BUNDLE" ] || [ -f "$BUNDLE" ] || die "Paket nicht gefunden: $BUNDLE"
  # alten Code (außer Konfiguration/Daten) entfernen, damit gelöschte Dateien nicht liegen bleiben
  find "$APP_DIR" -mindepth 1 -maxdepth 1 ! -name config ! -name cache ! -name log ! -name data -exec rm -rf {} +
  if [ -n "$BUNDLE" ]; then
    log "Entpacke $(basename "$BUNDLE") nach $APP_DIR"
    tar -xzf "$BUNDLE" -C "$APP_DIR" --no-same-owner
  else
    log "Kopiere $GH_REPO@$GH_REF nach $APP_DIR"
    tar -C "$GH_SRC" --exclude='./config/local.json' -cf - . | tar -C "$APP_DIR" -xf - --no-same-owner
  fi
else
  SRC=$(cd "$(dirname "$(readlink -f "$0")")/.." && pwd)
  [ -f "$SRC/server.js" ] && [ -d "$SRC/node_modules" ] || die "Kein --bundle angegeben und $SRC ist kein entpacktes Paket."
  if [ "$SRC" != "$APP_DIR" ]; then
    log "Kopiere $SRC nach $APP_DIR"
    tar -C "$SRC" --exclude='./cache' --exclude='./log' --exclude='./data' \
        --exclude='./config/local.json' --exclude='./.git' -cf - . | tar -C "$APP_DIR" -xf - --no-same-owner
  fi
fi
[ -d "$APP_DIR/node_modules" ] || die "node_modules fehlt im Paket (mit scripts/make-bundle.sh bauen)"

# ------------------------------------------------------------------ Konfiguration
if [ ! -f "$APP_DIR/config/local.json" ]; then
  log "Schreibe $APP_DIR/config/local.json"
  if [ "$WITH_NGINX" -eq 1 ]; then
    SERVER_JSON="\"httpPort\": $HTTP_PORT, \"bind\": \"127.0.0.1\", \"trustProxy\": \"loopback\""
  else
    SERVER_JSON="\"httpPort\": $HTTP_PORT"
  fi
  cat > "$APP_DIR/config/local.json" <<EOF
{
  "server": { $SERVER_JSON },
  "paths": { "data": "$DATA_DIR" }
}
EOF
  chmod 640 "$APP_DIR/config/local.json"
else
  DATA_DIR=$(node -e "const c=require('$APP_DIR/config/local.json');console.log((c.paths&&c.paths.data)||'$APP_DIR/data')" 2>/dev/null || echo "$DATA_DIR")
  HTTP_PORT=$(node -e "const c=require('$APP_DIR/config/local.json');console.log((c.server&&c.server.httpPort)||80)" 2>/dev/null || echo "$HTTP_PORT")
  log "Behalte vorhandene config/local.json (Daten: $DATA_DIR)"
fi

mkdir -p "$DATA_DIR" "$APP_DIR/cache/home" "$APP_DIR/log"
chown -R root:root "$APP_DIR"
chmod 755 "$APP_DIR"
chown root:"$SVC_USER" "$APP_DIR/config/local.json"
chown -R "$SVC_USER":"$SVC_USER" "$APP_DIR/cache" "$APP_DIR/log" "$DATA_DIR"
chmod 750 "$DATA_DIR"

# ------------------------------------------------------------------ systemd
log "Richte systemd-Dienst $SVC_NAME ein"
cat > /etc/systemd/system/$SVC_NAME.service <<EOF
[Unit]
Description=DreamSignageX Digital Signage
After=network-online.target
Wants=network-online.target

[Service]
User=$SVC_USER
Group=$SVC_USER
WorkingDirectory=$APP_DIR
ExecStart=$NODE_BIN $APP_DIR/server.js
Restart=always
RestartSec=5
Environment=NODE_ENV=production
Environment=HOME=$APP_DIR/cache/home
# System-Truststore (interne CA, z.B. für LDAPS) – configure-intranet.sh --ca-cert
Environment=NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt
# Port < 1024 ohne root
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE
# Härtung: hochgeladene Dateien werden mit ffmpeg/LibreOffice verarbeitet (fremde Inhalte)
NoNewPrivileges=yes
ProtectSystem=strict
ReadWritePaths=$APP_DIR/cache $APP_DIR/log $DATA_DIR
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
ProtectClock=yes
ProtectHostname=yes
RestrictSUIDSGID=yes
RestrictNamespaces=yes
LockPersonality=yes
RestrictRealtime=yes
SystemCallArchitectures=native
UMask=0027
LimitNOFILE=65536

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable --now "$SVC_NAME"

# ------------------------------------------------------------------ Prüfung
log "Warte auf den Dienst …"
OK=0
for i in $(seq 1 30); do
  if curl -fs "http://127.0.0.1:$HTTP_PORT/healthz" >/dev/null 2>&1 || curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$HTTP_PORT/healthz" 2>/dev/null | grep -q 503; then OK=1; break; fi
  sleep 1
done
[ "$OK" -eq 1 ] || { journalctl -u "$SVC_NAME" -n 30 --no-pager; die "Dienst antwortet nicht."; }

# ------------------------------------------------------------------ nginx
IP=$(hostname -I | awk '{print $1}')
TLS_DOMAIN=""
if [ "$WITH_NGINX" -eq 1 ]; then
  log "Richte nginx ein (Port 80 -> 127.0.0.1:$HTTP_PORT)"
  # shellcheck source=lib-nginx.sh
  . "$APP_DIR/scripts/lib-nginx.sh"
  ds_write_nginx "$HTTP_PORT" || die "nginx konnte nicht eingerichtet werden"
  TLS_DOMAIN="$DS_NGINX_DOMAIN"
  # reload wirkt asynchron – kurz auf die neue Konfiguration warten
  NGX_OK=0
  for i in $(seq 1 10); do curl -fs -o /dev/null "http://127.0.0.1/healthz" && { NGX_OK=1; break; }; sleep 1; done
  [ "$NGX_OK" -eq 1 ] || warn "nginx antwortet nicht auf http://127.0.0.1/healthz – prüfen: curl -i http://127.0.0.1/healthz"
  BASE_HTTP="http://${TLS_DOMAIN:-$IP}"
  BASE_ADMIN="${TLS_DOMAIN:+https://$TLS_DOMAIN}"
  BASE_ADMIN="${BASE_ADMIN:-http://$IP}"
else
  P=""; [ "$HTTP_PORT" = 80 ] || P=":$HTTP_PORT"
  BASE_HTTP="http://$IP$P"
  BASE_ADMIN="$BASE_HTTP"
fi

echo
echo "=================================================================="
echo " DreamSignageX läuft."
echo "   Backend:       $BASE_ADMIN/admin/"
echo "   Screen-URL:    $BASE_HTTP/<adresse>   (beim Anlegen des Screens festgelegt)"
echo "   Daten:         $DATA_DIR   <- sichern (Datenbank + hochgeladene Dateien)"
echo "   Logs:          journalctl -u $SVC_NAME -f   bzw. $APP_DIR/log/"
if [ -f "$DATA_DIR/ERSTES-ADMIN-PASSWORT.txt" ]; then
echo
echo " Erste Anmeldung (danach im Backend unter \"Mein Konto\" ändern):"
sed 's/^/   /' "$DATA_DIR/ERSTES-ADMIN-PASSWORT.txt" | head -2
fi
echo
echo " Werkzeuge:"
for t in ffmpeg ffprobe pdftoppm soffice; do
  if command -v $t >/dev/null 2>&1; then echo "   [ok] $t"; else echo "   [--] $t fehlt"; fi
done
echo
echo " AD-Anmeldung: im Backend unter Verwaltung -> AD-Anmeldung einrichten"
echo " (Server, Base-DN, Gruppe Admins, Gruppe Redakteure)."
if [ "$WITH_NGINX" -eq 1 ] && [ -z "$TLS_DOMAIN" ]; then
echo
echo " HTTPS (interne CA/ACME, CA-Zertifikate, NTP):"
echo "   sudo bash $APP_DIR/scripts/configure-intranet.sh --help"
fi
echo "=================================================================="
