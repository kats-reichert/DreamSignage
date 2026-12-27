#!/bin/bash
# =============================================================================
#  DreamSignageX – Netzwerk des Servers einrichten (statische IP, DNS, NTP)
#
#  Stellt den Server auf systemd-networkd + systemd-resolved um:
#    - NetworkManager wird deaktiviert, /etc/network/interfaces nur noch Loopback
#    - /etc/systemd/network/10-server.network mit statischer IP
#    - DNS über systemd-resolved, NTP über systemd-timesyncd
#
#  Fehlende Pakete (systemd-resolved, systemd-timesyncd) werden per apt
#  installiert – das Skript daher ausführen, solange der Server noch Internet
#  (oder ein Paket-Mirror) hat, z.B. als letzten Schritt vor dem Umzug ins
#  Produktivnetz.
#
#  Aufruf (fragt alle Werte ab):
#    sudo bash configure-network.sh
#
#  Achtung: Bei Anmeldung per SSH bricht die Verbindung ab, sobald die neue
#  IP aktiv ist.
#
#  Für den AD-Domain-Join (configure-intranet.sh --ad-domain) muss als
#  DNS-Server ein AD-DNS eingetragen werden.
# =============================================================================
set -e

if [[ $EUID -ne 0 ]]; then
  echo "Bitte als root ausführen!"
  exit 1
fi
case "${1:-}" in -h|--help) sed -n '3,22p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;; esac

# ------------------------- Pakete (vor jeder Änderung) -------------------------
MISSING=()
for p in systemd-resolved systemd-timesyncd; do
  dpkg -s "$p" >/dev/null 2>&1 || MISSING+=("$p")
done
if [[ ${#MISSING[@]} -gt 0 ]]; then
  echo "Installiere: ${MISSING[*]}"
  if ! DEBIAN_FRONTEND=noninteractive apt-get install -y "${MISSING[@]}"; then
    echo "Pakete konnten nicht installiert werden (kein Internet?). Netzwerk bleibt unverändert."
    exit 1
  fi
fi

# ------------------------- Benutzerabfragen -------------------------
valid_ip() { [[ "$1" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]; }
ask_ip() { # ask_ip VAR "Frage" [mehrere erlaubt]
  local v
  while true; do
    read -r -p "$2: " v
    local okv=1
    [[ -n "$v" ]] || okv=0
    for x in $v; do valid_ip "$x" || okv=0; done
    [[ -z "$3" && "$v" == *" "* ]] && okv=0
    [[ $okv -eq 1 ]] && { printf -v "$1" '%s' "$v"; return; }
    echo "  Ungültige Eingabe."
  done
}

ask_ip ip_addr    "Statische IP-Adresse (z.B. 192.168.10.20)"
while true; do
  read -r -p "Netzmaske (CIDR, z.B. 24 für 255.255.255.0): " netmask
  [[ "$netmask" =~ ^[0-9]{1,2}$ && "$netmask" -ge 8 && "$netmask" -le 32 ]] && break
  echo "  Bitte eine Zahl zwischen 8 und 32."
done
ask_ip gateway    "Gateway (z.B. 192.168.10.1)"
ask_ip dns_server "DNS-Server, mehrere mit Leerzeichen (z.B. 192.168.10.10 192.168.10.11)" multi
read -r -p "Suchdomäne (optional, z.B. firma.local): " search_domain
ask_ip ntp_server "NTP-Server, mehrere mit Leerzeichen (z.B. 192.168.10.10)" multi

# Netzwerkschnittstelle ermitteln (erste aktive Ethernet-Schnittstelle)
NET_INTERFACE=$(ip -o link show | awk -F': ' '/state UP/ {print $2}' | grep -E '^e(n|th|np|no|ns|nx)' | head -n1 || true)
if [[ -z "$NET_INTERFACE" ]]; then
  NET_INTERFACE=$(ip -o link show | awk -F': ' '{print $2}' | grep -E '^e(n|th|np|no|ns|nx)' | head -n1 || true)
fi
[[ -n "$NET_INTERFACE" ]] || { echo "Keine Ethernet-Schnittstelle gefunden."; exit 1; }

echo ""
echo "  Schnittstelle: $NET_INTERFACE"
echo "  Adresse:       $ip_addr/$netmask"
echo "  Gateway:       $gateway"
echo "  DNS:           $dns_server${search_domain:+ (Suchdomäne $search_domain)}"
echo "  NTP:           $ntp_server"
read -r -p "Übernehmen? [j/N] " confirm
[[ "$confirm" =~ ^[jJyY]$ ]] || { echo "Abgebrochen, nichts geändert."; exit 0; }

# ------------------------- Netzwerk -------------------------
echo "Konfiguriere systemd-networkd mit statischer IP..."

# NetworkManager deaktivieren, falls installiert
systemctl disable --now NetworkManager 2>/dev/null || true

# ifupdown (interfaces) neutralisieren → nur noch Loopback
cat <<EOF > /etc/network/interfaces
auto lo
iface lo inet loopback
EOF
# ifupdown beim Booten nicht mehr starten und dessen DHCP-Client beenden –
# sonst bleibt die DHCP-Adresse neben der statischen am Interface hängen
systemctl disable -q networking 2>/dev/null || true
pkill -x dhclient 2>/dev/null || true
pkill -x dhcpcd 2>/dev/null || true
ip -4 addr flush dev "$NET_INTERFACE" dynamic 2>/dev/null || true

# andere networkd-Dateien für dieses Interface (z.B. DHCP) würden mitwirken
for f in /etc/systemd/network/*.network /run/systemd/network/*.network; do
  [[ -f "$f" && "$f" != /etc/systemd/network/10-server.network ]] || continue
  echo "Hinweis: weitere Netzwerkdatei gefunden: $f – bei Bedarf entfernen (z.B. DHCP=yes)"
done

{
  echo "[Match]"
  echo "Name=$NET_INTERFACE"
  echo ""
  echo "[Network]"
  echo "Address=$ip_addr/$netmask"
  echo "Gateway=$gateway"
  for d in $dns_server; do echo "DNS=$d"; done
  [[ -n "$search_domain" ]] && echo "Domains=$search_domain"
  echo "NTP=$ntp_server"
  echo "IPv6AcceptRA=no"
  echo "LinkLocalAddressing=no"
} > /etc/systemd/network/10-server.network

systemctl enable --now systemd-networkd
systemctl enable --now systemd-resolved
ln -sf /run/systemd/resolve/resolv.conf /etc/resolv.conf
systemctl restart systemd-networkd systemd-resolved
echo "Statische IP-Konfiguration abgeschlossen."

# ------------------------- NTP -------------------------
TSCONF=/etc/systemd/timesyncd.conf
if grep -q '^NTP=' "$TSCONF" 2>/dev/null; then
  sed -i "s|^NTP=.*|NTP=$ntp_server|" "$TSCONF"
elif grep -q '^#NTP=' "$TSCONF" 2>/dev/null; then
  sed -i "s|^#NTP=.*|NTP=$ntp_server|" "$TSCONF"
else
  echo "NTP=$ntp_server" >> "$TSCONF"
fi
systemctl enable systemd-timesyncd
systemctl restart systemd-timesyncd

echo ""
echo "Aktueller Zeitstatus:"
timedatectl status | grep -E 'System clock|NTP|Time zone' || true
echo ""
echo "Netzwerk eingerichtet – bitte prüfen: ip addr show $NET_INTERFACE; resolvectl status"
