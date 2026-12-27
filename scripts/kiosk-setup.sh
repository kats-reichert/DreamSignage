#!/bin/bash
# =============================================================================
#  DreamSignageX – Kiosk-Client einrichten und umkonfigurieren (Debian 13)
#
#  Erstinstallation auf einem nackten Debian MIT Internet:
#    sudo bash kiosk-setup.sh [--site kiosk-site.conf]
#  Umkonfigurieren (auch ohne Internet), jederzeit erneut:
#    sudo kiosk-setup
#
#  Richtet ein:
#    - Hostname, statische IP, DNS, NTP (systemd-networkd/-resolved/-timesyncd)
#    - Chromium im Vollbild auf <SERVER_URL>/<channel>, Autologin (LightDM +
#      Openbox), Mauszeiger aus, kein Bildschirmschoner, Neustart bei Absturz
#    - SNMPv3 (read-only) mit Standort, SSH (auch für root)
#    - nächtlicher Neustart (Standard 04:00)
#  Kein Domain-Join.
#
#  Ablauf: Erst werden alle Werte abgefragt (Enter = bisheriger Wert), dann
#  Pakete installiert (nur bei der Erstinstallation), dann alles eingerichtet.
#  Die Netzwerkumstellung kommt ganz zum Schluss – danach sind die
#  Paketquellen nicht mehr erreichbar, umkonfigurieren geht trotzdem.
#
#  Standortweite Werte und Passwörter stehen in kiosk-site.conf (Vorlage:
#  kiosk-site.example.conf). Gesucht wird: --site DATEI, kiosk-site.conf neben
#  diesem Skript, /etc/kiosk/site.conf. Fehlende Werte werden abgefragt.
#
#  Optionen:
#    --site DATEI   Standort-Konfiguration
#    --help         diese Hilfe
# =============================================================================
set -e
export DEBIAN_FRONTEND=noninteractive

SELF=$(readlink -f "$0")
SCRIPT_DIR=$(dirname "$SELF")
KDIR=/etc/kiosk
KCONF=$KDIR/kiosk.conf      # Werte dieses Kiosks (lesbar für den Kiosk-Benutzer)
SCONF=$KDIR/site.conf       # Standortwerte inkl. Passwörter (nur root)
STATE=/var/lib/kiosk
SITE_FILE=""

while [ $# -gt 0 ]; do
  case "$1" in
    --site) [ $# -ge 2 ] || { echo "--site braucht eine Datei"; exit 1; }; SITE_FILE=$(readlink -f "$2"); shift 2 ;;
    -h|--help) sed -n '3,29p' "$SELF" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unbekannte Option: $1 (siehe --help)"; exit 1 ;;
  esac
done

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; CYAN='\033[0;36m'; NC='\033[0m'
ok()   { echo -e "${GREEN}[OK]${NC} $1"; }
warn() { echo -e "${YELLOW}[WARN]${NC} $1"; }
fail() { echo -e "${RED}[FEHLER]${NC} $1"; exit 1; }
info() { echo -e "${CYAN}==>${NC} $1"; }

[[ $EUID -eq 0 ]] || fail "Bitte als root ausführen."

# ------------------------------------------------------------------ Werte laden
# Konfiguration einlesen; Windows-Zeilenenden (CRLF, z.B. vom Bearbeiten unter
# Windows) werden dabei entfernt, sonst hinge an jedem Wert ein "\r"
load_conf() {
  # shellcheck disable=SC1090
  . <(tr -d '\r' < "$1")
}
# Reihenfolge: altes Kiosk-Skript (/etc/kiosk.conf) < Standortdatei < dieser Kiosk
if [ -f /etc/kiosk.conf ] && [ ! -f "$KCONF" ]; then
  oldval() { sed -n "s/^$1=\"\{0,1\}\([^\"]*\)\"\{0,1\}\$/\1/p" /etc/kiosk.conf | head -1; }
  IP_ADDR=$(oldval IP); SNMP_LOCATION=$(oldval SNMP_LOCATION)
  OLD_URL=$(oldval URL)
  if [ -n "$OLD_URL" ]; then CHANNEL=${OLD_URL##*/}; SERVER_URL=${OLD_URL%/*}; fi
fi
if [ -z "$SITE_FILE" ]; then
  for f in "$SCRIPT_DIR/kiosk-site.conf" "$SCONF"; do [ -f "$f" ] && { SITE_FILE=$f; break; }; done
fi
if [ -n "$SITE_FILE" ]; then
  [ -f "$SITE_FILE" ] || fail "Standortdatei nicht gefunden: $SITE_FILE"
  # shellcheck disable=SC1090
  load_conf "$SITE_FILE"
  info "Standortwerte aus $SITE_FILE"
fi
# shellcheck disable=SC1090
[ -f "$KCONF" ] && load_conf "$KCONF"

KIOSK_USER=${KIOSK_USER:-kiosk}
SNMP_USER=${SNMP_USER:-kioskmon}
REBOOT_TIME=${REBOOT_TIME-04:00}
HOST_NAME=${HOST_NAME:-$(hostname -s)}

# ------------------------------------------------------------------ Abfragen
valid_ip()   { [[ "$1" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]; }
valid_ips()  { [ -n "$1" ] || return 1; local x; for x in $1; do valid_ip "$x" || return 1; done; }
valid_host() { [[ "$1" =~ ^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$ ]]; }
valid_chan() { [[ "$1" =~ ^[[:alnum:]][[:alnum:]_.-]{0,59}$ ]]; }
valid_url()  { [[ "$1" =~ ^https?://[^/[:space:]]+/?$ ]]; }
valid_mask() { [[ "$1" =~ ^[0-9]{1,2}$ ]] && [ "$1" -ge 8 ] && [ "$1" -le 32 ]; }
valid_time() { [ -z "$1" ] || [ "$1" = "-" ] || [[ "$1" =~ ^([01][0-9]|2[0-3]):[0-5][0-9]$ ]]; }
valid_any()  { true; }

ask() { # ask VAR "Frage" prüffunktion   (Enter = bisheriger Wert)
  local var=$1 q=$2 check=$3 cur v
  cur=${!var}
  while true; do
    read -r -p "$q${cur:+ [$cur]}: " v
    v=${v:-$cur}
    if "$check" "$v"; then printf -v "$var" '%s' "$v"; return; fi
    echo "  Ungültige Eingabe."
  done
}
ask_secret() { # ask_secret VAR "Frage" – nur, wenn noch kein Wert vorhanden
  local var=$1 a b
  [ -n "${!var}" ] && return
  while true; do
    read -r -s -p "$2: " a; echo
    read -r -s -p "  wiederholen: " b; echo
    if [ "$a" = "$b" ] && [ ${#a} -ge 8 ]; then printf -v "$var" '%s' "$a"; return; fi
    echo "  Stimmen nicht überein oder kürzer als 8 Zeichen."
  done
}

echo "============================================================"
echo "  DreamSignageX – Kiosk-Einrichtung   (Enter = Wert in [ ])"
echo "============================================================"
echo "-- dieser Kiosk"
ask HOST_NAME     "Hostname"                                    valid_host
ask CHANNEL       "Channel (Screen-Adresse im Backend)"         valid_chan
ask IP_ADDR       "Statische IP-Adresse"                        valid_ip
ask SNMP_LOCATION "SNMP-Standort"                               valid_any
echo "-- Standort (aus kiosk-site.conf, falls vorhanden)"
ask SERVER_URL    "Signage-Server (z.B. http://192.168.10.20)"  valid_url
ask NETMASK       "Netzmaske (CIDR, z.B. 24)"                   valid_mask
ask GATEWAY       "Gateway"                                     valid_ip
ask DNS           "DNS-Server (mehrere mit Leerzeichen)"        valid_ips
ask SEARCH_DOMAIN "Suchdomäne (optional)"                       valid_any
ask NTP           "NTP-Server (mehrere mit Leerzeichen)"        valid_ips
ask SNMP_CONTACT  "SNMP-Kontakt"                                valid_any
ask REBOOT_TIME   "Nächtlicher Neustart (HH:MM, - = keiner)"    valid_time
[ "$REBOOT_TIME" = "-" ] && REBOOT_TIME=""
ask_secret SNMP_AUTH_PASS "SNMPv3-Passwort Auth (SHA) für $SNMP_USER"
ask_secret SNMP_PRIV_PASS "SNMPv3-Passwort Verschlüsselung (AES)"
[ -z "$CA_CERT" ] || [ -f "$CA_CERT" ] || [ -f "$KDIR/ca.crt" ] || fail "CA_CERT nicht gefunden: $CA_CERT"

URL="${SERVER_URL%/}/$CHANNEL"
echo ""
echo "  Kiosk:    $HOST_NAME  ->  $URL"
echo "  Netzwerk: $IP_ADDR/$NETMASK, Gateway $GATEWAY, DNS $DNS${SEARCH_DOMAIN:+ ($SEARCH_DOMAIN)}, NTP $NTP"
echo "  SNMP:     $SNMP_USER @ \"$SNMP_LOCATION\"   Neustart: ${REBOOT_TIME:-keiner}"
read -r -p "Übernehmen? [j/N] " c
[[ "$c" =~ ^[jJyY]$ ]] || { echo "Abgebrochen, nichts geändert."; exit 0; }

# ------------------------------------------------------------------ Pakete
PKGS=(openssh-server lightdm xserver-xorg xinit openbox chromium unclutter-xfixes
      x11-xserver-utils watchdog snmpd systemd-resolved systemd-timesyncd libnss3-tools curl)
MISSING=()
for p in "${PKGS[@]}"; do dpkg -s "$p" >/dev/null 2>&1 || MISSING+=("$p"); done
if [ ${#MISSING[@]} -gt 0 ]; then
  info "Installiere Pakete (braucht Internet): ${MISSING[*]}"
  # CD-/DVD-Quellen vom Installationsmedium abschalten
  sed -i '/^deb cdrom:/s/^/# kiosk-setup: /' /etc/apt/sources.list 2>/dev/null || true
  for f in /etc/apt/sources.list.d/*.list; do [ -f "$f" ] && sed -i '/^deb cdrom:/s/^/# kiosk-setup: /' "$f"; done
  if ! grep -rqsE '^\s*(deb\s+(\[[^]]*\]\s+)?(https?|ftp)://|URIs:\s*(https?|ftp)://)' /etc/apt/sources.list /etc/apt/sources.list.d/; then
    . /etc/os-release
    cat > /etc/apt/sources.list.d/debian.sources <<EOF
Types: deb
URIs: http://deb.debian.org/debian
Suites: $VERSION_CODENAME $VERSION_CODENAME-updates
Components: main contrib non-free non-free-firmware
Signed-By: /usr/share/keyrings/debian-archive-keyring.gpg

Types: deb
URIs: http://security.debian.org/debian-security
Suites: $VERSION_CODENAME-security
Components: main contrib non-free non-free-firmware
Signed-By: /usr/share/keyrings/debian-archive-keyring.gpg
EOF
    ok "Debian-Paketquellen eingetragen"
  fi
  apt-get update || fail "Paketquellen nicht erreichbar. Erstinstallation braucht Internet – nichts geändert."
  apt-get install -y "${MISSING[@]}" || fail "Paketinstallation fehlgeschlagen."
  ok "Pakete installiert"
else
  ok "Alle Pakete vorhanden (keine Installation nötig)"
fi

# ------------------------------------------------------------------ Konfiguration speichern
mkdir -p "$KDIR" "$STATE"
chmod 700 "$STATE"
q() { printf '%q' "$1"; }
cat > "$KCONF" <<EOF
# DreamSignageX-Kiosk – Werte dieses Kiosks (geschrieben von kiosk-setup)
HOST_NAME=$(q "$HOST_NAME")
CHANNEL=$(q "$CHANNEL")
IP_ADDR=$(q "$IP_ADDR")
SNMP_LOCATION=$(q "$SNMP_LOCATION")
URL=$(q "$URL")
KIOSK_USER=$(q "$KIOSK_USER")
EOF
chmod 644 "$KCONF"
cat > "$SCONF.new" <<EOF
# DreamSignageX-Kiosk – Standortwerte (geschrieben von kiosk-setup, nur root)
SERVER_URL=$(q "$SERVER_URL")
NETMASK=$(q "$NETMASK")
GATEWAY=$(q "$GATEWAY")
DNS=$(q "$DNS")
SEARCH_DOMAIN=$(q "$SEARCH_DOMAIN")
NTP=$(q "$NTP")
SNMP_USER=$(q "$SNMP_USER")
SNMP_AUTH_PASS=$(q "$SNMP_AUTH_PASS")
SNMP_PRIV_PASS=$(q "$SNMP_PRIV_PASS")
SNMP_CONTACT=$(q "$SNMP_CONTACT")
KIOSK_USER=$(q "$KIOSK_USER")
REBOOT_TIME=$(q "${REBOOT_TIME:--}")
CA_CERT=$(q "$CA_CERT")
ROOT_SSH_KEYS=$(q "$ROOT_SSH_KEYS")
EOF
chmod 600 "$SCONF.new"; mv "$SCONF.new" "$SCONF"
# Skript selbst ablegen – Umkonfigurieren geht so auch ohne Netz
if [ "$SELF" != /usr/local/sbin/kiosk-setup ]; then install -m 755 "$SELF" /usr/local/sbin/kiosk-setup; fi
ok "Konfiguration: $KCONF, $SCONF; Befehl zum Umkonfigurieren: kiosk-setup"

# ------------------------------------------------------------------ Hostname
CUR_HOST=$(hostname -s)
if [ "$CUR_HOST" != "$HOST_NAME" ]; then hostnamectl set-hostname "$HOST_NAME"; fi
if grep -q '^127\.0\.1\.1' /etc/hosts; then
  sed -i "s/^127\.0\.1\.1.*/127.0.1.1\t$HOST_NAME${SEARCH_DOMAIN:+ $HOST_NAME.$SEARCH_DOMAIN}/" /etc/hosts
else
  printf '127.0.1.1\t%s\n' "$HOST_NAME" >> /etc/hosts
fi
ok "Hostname: $HOST_NAME"

# ------------------------------------------------------------------ Kiosk-Benutzer + Anzeige
if ! id "$KIOSK_USER" >/dev/null 2>&1; then
  adduser --disabled-password --gecos "Kiosk" "$KIOSK_USER" >/dev/null
  ok "Benutzer $KIOSK_USER angelegt (ohne Passwort, nur Autologin)"
fi
KHOME=$(getent passwd "$KIOSK_USER" | cut -d: -f6)

mkdir -p /etc/lightdm/lightdm.conf.d
cat > /etc/lightdm/lightdm.conf.d/50-kiosk.conf <<EOF
[Seat:*]
autologin-user=$KIOSK_USER
autologin-user-timeout=0
autologin-session=openbox
user-session=openbox
xserver-command=X -s 0 -dpms -nocursor
EOF
systemctl set-default graphical.target >/dev/null
systemctl enable lightdm >/dev/null 2>&1 || true

cat > /usr/local/bin/kiosk-browser.sh <<'EOF'
#!/bin/bash
# Startet Chromium im Kiosk-Modus mit der URL aus /etc/kiosk/kiosk.conf
. /etc/kiosk/kiosk.conf
PROFILE="$HOME/.config/kiosk-chromium"
ORIGIN=$(echo "$URL" | sed -E 's#^(https?://[^/]+).*#\1#')
# Hostname als Anzeigename für die Statusseite des Servers
case "$URL" in *name=*) ;; *\?*) URL="$URL&name=$(hostname -s)" ;; *) URL="$URL?name=$(hostname -s)" ;; esac
# kein "Seiten wiederherstellen?" nach Stromausfall/Absturz
PREFS="$PROFILE/Default/Preferences"
[ -f "$PREFS" ] && sed -i 's/"exited_cleanly":false/"exited_cleanly":true/; s/"exit_type":"[^"]*"/"exit_type":"Normal"/' "$PREFS"
# Das Profil bleibt erhalten: darin liegt der Offline-Cache des Players.
# --unsafely-treat-insecure-origin-as-secure: Offline-Cache (Service Worker) auch per HTTP
exec chromium \
  --kiosk --noerrdialogs --disable-infobars --disable-session-crashed-bubble \
  --disable-features=Translate --no-first-run --test-type --password-store=basic \
  --check-for-update-interval=31536000 --overscroll-history-navigation=0 --disable-pinch \
  --autoplay-policy=no-user-gesture-required \
  --unsafely-treat-insecure-origin-as-secure="$ORIGIN" \
  --user-data-dir="$PROFILE" \
  "$URL"
EOF
chmod 755 /usr/local/bin/kiosk-browser.sh

mkdir -p "$KHOME/.config/openbox"
cat > "$KHOME/.config/openbox/autostart" <<'EOF'
# DreamSignageX-Kiosk (geschrieben von kiosk-setup)
xset s off -dpms s noblank
OUT=$(xrandr | awk '/ connected/{print $1; exit}')
[ -n "$OUT" ] && xrandr --output "$OUT" --auto
unclutter-xfixes --timeout 1 &
# Chromium bei Absturz oder nach "kiosk-setup" sofort neu starten
( while true; do /usr/local/bin/kiosk-browser.sh; sleep 3; done ) &
EOF
chown -R "$KIOSK_USER:$KIOSK_USER" "$KHOME/.config"

# CA für HTTPS-Server (Chromium nutzt die NSS-Datenbank des Benutzers)
if [ -n "$CA_CERT" ] && [ -f "$CA_CERT" ]; then
  grep -q "BEGIN CERTIFICATE" "$CA_CERT" || fail "$CA_CERT ist kein PEM-Zertifikat"
  install -m 644 "$CA_CERT" "$KDIR/ca.crt"
fi
if [ -f "$KDIR/ca.crt" ] && [[ "$SERVER_URL" == https://* ]]; then
  install -m 644 "$KDIR/ca.crt" /usr/local/share/ca-certificates/kiosk-ca.crt && update-ca-certificates >/dev/null
  runuser -u "$KIOSK_USER" -- mkdir -p "$KHOME/.pki/nssdb"
  [ -f "$KHOME/.pki/nssdb/cert9.db" ] || runuser -u "$KIOSK_USER" -- certutil -d "sql:$KHOME/.pki/nssdb" -N --empty-password
  if runuser -u "$KIOSK_USER" -- certutil -d "sql:$KHOME/.pki/nssdb" -A -t "C,," -n kiosk-ca -i "$KDIR/ca.crt"; then
    ok "CA für $SERVER_URL in Chromium hinterlegt"
  else
    warn "CA konnte nicht in Chromium hinterlegt werden"
  fi
fi
ok "Kiosk-Anzeige: $URL"

# ------------------------------------------------------------------ Watchdog (Hardware)
if [ -e /dev/watchdog ]; then
  sed -i 's|^#\{0,1\}watchdog-device.*|watchdog-device = /dev/watchdog|' /etc/watchdog.conf
  systemctl enable watchdog >/dev/null 2>&1 || true
  systemctl restart watchdog || warn "watchdog startet nicht"
  ok "Hardware-Watchdog aktiv"
else
  systemctl disable --now watchdog >/dev/null 2>&1 || true
fi

# ------------------------------------------------------------------ Nächtlicher Neustart
if [ -n "$REBOOT_TIME" ]; then
  cat > /etc/systemd/system/kiosk-reboot.service <<'EOF'
[Unit]
Description=Kiosk: nächtlicher Neustart
[Service]
Type=oneshot
ExecStart=/usr/bin/systemctl reboot
EOF
  cat > /etc/systemd/system/kiosk-reboot.timer <<EOF
[Unit]
Description=Kiosk: nächtlicher Neustart um $REBOOT_TIME
[Timer]
OnCalendar=*-*-* $REBOOT_TIME:00
Persistent=false
[Install]
WantedBy=timers.target
EOF
  systemctl daemon-reload
  systemctl enable --now kiosk-reboot.timer >/dev/null 2>&1
  ok "Neustart täglich um $REBOOT_TIME"
else
  systemctl disable --now kiosk-reboot.timer >/dev/null 2>&1 || true
  ok "kein nächtlicher Neustart"
fi
# Aufräumen: Neustart/Watchdog des alten Kiosk-Skripts aus /etc/crontab
sed -i '/kiosk reboot\|kiosk_watchdog\.sh/d' /etc/crontab 2>/dev/null || true
rm -f /usr/local/bin/kiosk_watchdog.sh

# ------------------------------------------------------------------ SSH (auch root)
mkdir -p /etc/ssh/sshd_config.d
cat > /etc/ssh/sshd_config.d/10-kiosk.conf <<'EOF'
# DreamSignageX-Kiosk: Anmeldung als root erlaubt (Passwort oder Schlüssel)
PermitRootLogin yes
PasswordAuthentication yes
EOF
if [ -n "$ROOT_SSH_KEYS" ]; then
  install -d -m 700 /root/.ssh
  touch /root/.ssh/authorized_keys; chmod 600 /root/.ssh/authorized_keys
  while IFS= read -r k; do
    [ -n "$k" ] && ! grep -qxF "$k" /root/.ssh/authorized_keys && echo "$k" >> /root/.ssh/authorized_keys
  done <<< "$ROOT_SSH_KEYS"
fi
systemctl enable ssh >/dev/null 2>&1 || true
if sshd -t; then systemctl restart ssh; else warn "sshd-Konfiguration fehlerhaft – SSH nicht neu gestartet"; fi
if [ "$(passwd -S root 2>/dev/null | awk '{print $2}')" != "P" ] && [ -z "$ROOT_SSH_KEYS" ]; then
  warn "root hat kein Passwort – SSH als root geht erst mit Passwort:"
  passwd root || warn "root-Passwort nicht gesetzt"
fi
ok "SSH aktiv (root erlaubt)"

# ------------------------------------------------------------------ SNMPv3
SUM=$(printf '%s\n%s\n%s' "$SNMP_USER" "$SNMP_AUTH_PASS" "$SNMP_PRIV_PASS" | sha256sum | cut -d' ' -f1)
systemctl stop snmpd
if [ "$(cat "$STATE/snmp.sum" 2>/dev/null)" != "$SUM" ] || ! grep -q "\"$SNMP_USER\"" /var/lib/snmp/snmpd.conf 2>/dev/null; then
  # Benutzer (neu) anlegen – alte Einträge dieses Benutzers entfernen
  sed -i "/\"$SNMP_USER\"/d; /^createUser $SNMP_USER /d" /var/lib/snmp/snmpd.conf 2>/dev/null || true
  net-snmp-create-v3-user -ro -a SHA -A "$SNMP_AUTH_PASS" -x AES -X "$SNMP_PRIV_PASS" "$SNMP_USER" >/dev/null
  echo "$SUM" > "$STATE/snmp.sum"; chmod 600 "$STATE/snmp.sum"
  ok "SNMPv3-Benutzer $SNMP_USER angelegt"
fi
cat > /etc/snmp/snmpd.conf <<EOF
# DreamSignageX-Kiosk (geschrieben von kiosk-setup)
agentAddress udp:161
sysLocation $SNMP_LOCATION
sysContact $SNMP_CONTACT
sysName $HOST_NAME
view all included .1 80
rouser $SNMP_USER authPriv -V all
includeAllDisks 10%
disk / 10%
extend chromium_status /usr/bin/pgrep -c chromium
EOF
systemctl enable snmpd >/dev/null 2>&1 || true
systemctl start snmpd
ok "SNMPv3: $SNMP_USER (SHA/AES), Standort \"$SNMP_LOCATION\""

# ------------------------------------------------------------------ Paket-Aktualisierung abschalten
# Im Zielnetz sind die Paketquellen nicht erreichbar.
systemctl disable --now apt-daily.timer apt-daily-upgrade.timer >/dev/null 2>&1 || true

# ------------------------------------------------------------------ NTP
TSCONF=/etc/systemd/timesyncd.conf
if grep -q '^NTP=' "$TSCONF" 2>/dev/null; then sed -i "s|^NTP=.*|NTP=$NTP|" "$TSCONF"
elif grep -q '^#NTP=' "$TSCONF" 2>/dev/null; then sed -i "s|^#NTP=.*|NTP=$NTP|" "$TSCONF"
else echo "NTP=$NTP" >> "$TSCONF"; fi
systemctl enable systemd-timesyncd >/dev/null 2>&1 || true
systemctl restart systemd-timesyncd
ok "NTP: $NTP"

# ------------------------------------------------------------------ Netzwerk (zum Schluss)
IFACE=$(ip -o link show | awk -F': ' '/state UP/ {print $2}' | grep -E '^e(n|th|np|no|ns|nx)' | head -n1 || true)
[ -n "$IFACE" ] || IFACE=$(ip -o link show | awk -F': ' '{print $2}' | grep -E '^e(n|th|np|no|ns|nx)' | head -n1 || true)
[ -n "$IFACE" ] || fail "Keine Ethernet-Schnittstelle gefunden."
NETFILE=/etc/systemd/network/10-kiosk.network
NEW_NET=$(
  echo "[Match]"; echo "Name=$IFACE"; echo ""
  echo "[Network]"; echo "Address=$IP_ADDR/$NETMASK"; echo "Gateway=$GATEWAY"
  for d in $DNS; do echo "DNS=$d"; done
  [ -n "$SEARCH_DOMAIN" ] && echo "Domains=$SEARCH_DOMAIN"
  echo "NTP=$NTP"; echo "IPv6AcceptRA=no"; echo "LinkLocalAddressing=no"
)
if [ "$(cat "$NETFILE" 2>/dev/null)" = "$NEW_NET" ] && systemctl is-active -q systemd-networkd; then
  ok "Netzwerk unverändert ($IFACE: $IP_ADDR/$NETMASK)"
else
  info "Stelle Netzwerk um: $IFACE -> $IP_ADDR/$NETMASK (SSH-Verbindung bricht ggf. ab)"
  systemctl disable --now NetworkManager >/dev/null 2>&1 || true
  printf 'auto lo\niface lo inet loopback\n' > /etc/network/interfaces
  systemctl disable -q networking 2>/dev/null || true
  pkill -x dhclient 2>/dev/null || true
  pkill -x dhcpcd 2>/dev/null || true
  echo "$NEW_NET" > "$NETFILE"
  ip -4 addr flush dev "$IFACE" dynamic 2>/dev/null || true
  systemctl enable systemd-networkd systemd-resolved >/dev/null 2>&1
  ln -sf /run/systemd/resolve/resolv.conf /etc/resolv.conf
  systemctl restart systemd-networkd
  for _ in $(seq 1 20); do
    networkctl status "$IFACE" 2>/dev/null | grep -q 'State: routable' && break
    sleep 1
  done
  systemctl restart systemd-resolved
  ok "Netzwerk: $IFACE $IP_ADDR/$NETMASK, Gateway $GATEWAY, DNS $DNS"
fi

# ------------------------------------------------------------------ Browser neu laden
pkill -u "$KIOSK_USER" -x chromium 2>/dev/null || true

echo ""
echo "============================================================"
echo "  Kiosk eingerichtet: $HOST_NAME -> $URL"
echo "  Umkonfigurieren:    sudo kiosk-setup"
echo "  Läuft noch keine Anzeige: einmal neu starten (reboot)"
echo "============================================================"
