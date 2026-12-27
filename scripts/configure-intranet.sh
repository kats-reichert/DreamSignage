#!/bin/bash
# =============================================================================
#  DreamSignageX – Intranet-Konfiguration (nach install-server.sh)
#
#  Erledigt (jeweils nur, wenn die Option angegeben ist):
#    1. CA-Zertifikate in den System-Truststore (auch für LDAPS im Backend)
#    2. NTP-Server (vor dem Domain-Join: Kerberos braucht synchrone Uhren)
#    3. AD-Domain-Join (realmd/sssd). sssd trägt den Server selbst im AD-DNS ein
#       (<hostname>.<ad-domäne>, A + PTR) und hält den Eintrag aktuell –
#       kein manueller DNS-Eintrag nötig. Danach ist der Name auch für den
#       ACME-Server auflösbar.
#    4. HTTPS-Zertifikat vom internen ACME-Server (certbot, HTTP-01 über nginx)
#
#  Nach HTTPS gilt:
#    https://<domain>/admin/   Backend (http:// leitet dorthin um)
#    http(s)://<host>/<screen> Kiosks – weiterhin auch per HTTP erreichbar.
#                              Per HTTPS (CA auf dem Kiosk vertraut) funktioniert
#                              zusätzlich der Offline-Cache des Players.
#
#  Aufruf:
#    sudo bash configure-intranet.sh [OPTIONEN]
#
#  Optionen:
#    --domain=ds.firma.local      Hostname (FQDN) für Zertifikat + Backend (Pflicht für HTTPS);
#                                 mit --ad-domain: <hostname>.<ad-domäne>
#    --alt-name=NAME              weiterer Name im Zertifikat (wiederholbar, z.B. Kurzname)
#    --acme-server=URL            ACME-Directory-URL (Pflicht für HTTPS)
#    --ca-cert=pfad/ca.pem        CA-Zertifikat installieren (wiederholbar, PEM)
#    --email=admin@firma.local    Kontakt-E-Mail für ACME (optional)
#    --eab-kid=KID                EAB Key-ID (falls die CA das verlangt)
#    --eab-hmac=KEY               EAB HMAC-Key (falls die CA das verlangt)
#    --certbot-extra="..."        zusätzliche certbot-Argumente (z.B. "--key-type rsa")
#    --no-acme                    ACME überspringen
#    --http-only                  HTTPS wieder abschalten (nginx nur noch HTTP)
#    --ntp-server="ntp1 ntp2"     interne NTP-Server (leerzeichengetrennt)
#    --ntp-fallback=SERVER        Fallback-NTP (nur timesyncd)
#    --ad-domain=firma.local      AD-Domäne beitreten (Passwort wird abgefragt)
#    --ad-user=Administrator      AD-Benutzer für den Join (Standard: Administrator)
#    --ad-ou="OU=Server,DC=firma,DC=local"   OU für das Computerkonto (optional)
#    --ad-permit-group=GRUPPE     AD-Gruppe, die sich am Server anmelden darf
#                                 (wiederholbar). Ohne Angabe: Anmeldung von
#                                 AD-Benutzern am Server gesperrt (nur DNS/Join)
#    --help                       diese Hilfe
#
#  Bekanntes Problem bei internen ACME-Servern auf AD-CS-Basis (IIS/ASP.NET):
#    certbot erzeugt seit Version 2.x standardmäßig einen ECDSA-Schlüssel.
#    Viele AD-CS-Zertifikatsvorlagen erlauben nur RSA – Folge ist ein nackter
#    "500"-Fehler ganz am Ende beim finalize-Request (Account, Order und
#    Challenge laufen dabei erfolgreich durch). Abhilfe:
#      --certbot-extra="--key-type rsa --rsa-key-size 2048"
#
#  Beispiel:
#    sudo bash configure-intranet.sh \
#      --ad-domain=firma.local --ad-user=admin.join \
#      --domain=ds.firma.local --alt-name=ds \
#      --acme-server=https://ca.firma.local/acme/directory \
#      --ca-cert=/root/certs/root-ca.pem --ca-cert=/root/certs/intermediate.pem \
#      --ntp-server=ntp.firma.local \
#      --certbot-extra="--key-type rsa --rsa-key-size 2048"
#
#  Hinweis: Die AD-Anmeldung im Backend bindet direkt per LDAP (Verwaltung ->
#  AD-Anmeldung) und braucht den Domain-Join nicht; er dient hier dem DNS-Namen.
# =============================================================================
set -e

SCRIPT_DIR=$(cd "$(dirname "$(readlink -f "$0")")" && pwd)
# shellcheck source=lib-nginx.sh
. "$SCRIPT_DIR/lib-nginx.sh"

APP_DIR=/opt/ds
DOMAIN=""
ALT_NAMES=()
ACME_SERVER=""
EMAIL=""
EAB_KID=""
EAB_HMAC=""
SKIP_ACME=false
HTTP_ONLY=false
CERTBOT_EXTRA=""
CA_CERTS=()
NTP_SERVER=""
NTP_FALLBACK=""
AD_DOMAIN=""
AD_USER="Administrator"
AD_OU=""
AD_PERMIT=()

for arg in "$@"; do
  case $arg in
    --domain=*)        DOMAIN="${arg#*=}" ;;
    --alt-name=*)      ALT_NAMES+=("${arg#*=}") ;;
    --acme-server=*)   ACME_SERVER="${arg#*=}" ;;
    --ca-cert=*)       CA_CERTS+=("${arg#*=}") ;;
    --email=*)         EMAIL="${arg#*=}" ;;
    --eab-kid=*)       EAB_KID="${arg#*=}" ;;
    --eab-hmac=*)      EAB_HMAC="${arg#*=}" ;;
    --no-acme)         SKIP_ACME=true ;;
    --http-only)       HTTP_ONLY=true ;;
    --certbot-extra=*) CERTBOT_EXTRA="${arg#*=}" ;;
    --ntp-server=*)    NTP_SERVER="${arg#*=}" ;;
    --ntp-fallback=*)  NTP_FALLBACK="${arg#*=}" ;;
    --ad-domain=*)     AD_DOMAIN="${arg#*=}" ;;
    --ad-user=*)       AD_USER="${arg#*=}" ;;
    --ad-ou=*)         AD_OU="${arg#*=}" ;;
    --ad-permit-group=*) AD_PERMIT+=("${arg#*=}") ;;
    --help|-h)
      sed -n '3,62p' "$0" | sed 's/^# \{0,1\}//'
      exit 0 ;;
    *) echo "Unbekannte Option: $arg (siehe --help)"; exit 1 ;;
  esac
done

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; CYAN='\033[0;36m'; NC='\033[0m'
ok()   { echo -e "${GREEN}[OK]${NC} $1"; }
warn() { echo -e "${YELLOW}[WARN]${NC} $1"; }
fail() { echo -e "${RED}[FEHLER]${NC} $1"; exit 1; }
info() { echo -e "${CYAN}[INFO]${NC} $1"; }

[[ $EUID -ne 0 ]] && fail "Bitte als root oder mit sudo ausführen."

# Port der Anwendung aus der Konfiguration (Standard bei nginx-Betrieb: 3000)
APP_PORT=$(node -e "const c=require('$APP_DIR/config/local.json');console.log((c.server&&c.server.httpPort)||3000)" 2>/dev/null || echo 3000)
APP_BIND=$(node -e "const c=require('$APP_DIR/config/local.json');console.log((c.server&&c.server.bind)||'')" 2>/dev/null || echo "")
NGINX_MODE=true
[[ "$APP_BIND" != "127.0.0.1" ]] && NGINX_MODE=false

detect_ntp_system() {
  if systemctl is-active --quiet systemd-timesyncd 2>/dev/null; then echo "timesyncd"
  elif systemctl is-active --quiet chronyd 2>/dev/null || systemctl is-active --quiet chrony 2>/dev/null; then echo "chrony"
  elif systemctl is-active --quiet ntp 2>/dev/null; then echo "ntpd"
  elif systemctl is-enabled --quiet systemd-timesyncd 2>/dev/null; then echo "timesyncd"
  else echo "none"
  fi
}

DO_ACME=false
[[ -n "$DOMAIN" && -n "$ACME_SERVER" && "$SKIP_ACME" == false && "$HTTP_ONLY" == false ]] && DO_ACME=true

echo "============================================================"
echo "  DreamSignageX – Intranet-Konfiguration"
[[ -n "$DOMAIN"      ]] && printf "  %-14s %s\n" "Domain:"      "$DOMAIN ${ALT_NAMES[*]}"
[[ -n "$ACME_SERVER" ]] && printf "  %-14s %s\n" "ACME-Server:" "$ACME_SERVER"
[[ ${#CA_CERTS[@]} -gt 0 ]] && printf "  %-14s %s\n" "CA-Certs:" "${#CA_CERTS[@]} Datei(en)"
[[ -n "$NTP_SERVER"  ]] && printf "  %-14s %s\n" "NTP-Server:"  "$NTP_SERVER"
[[ -n "$AD_DOMAIN"   ]] && printf "  %-14s %s\n" "AD-Domäne:"   "$AD_DOMAIN (Benutzer $AD_USER)"
[[ "$HTTP_ONLY" == true ]] && printf "  %-14s %s\n" "HTTPS:" "abschalten"
echo "============================================================"
echo ""

if [[ -n "$ACME_SERVER" && -z "$DOMAIN" ]]; then
  fail "--acme-server angegeben, aber --domain fehlt.\nBeispiel: --domain=ds.firma.local --acme-server=https://ca.firma.local/acme/directory"
fi
if [[ -n "$DOMAIN" && -z "$ACME_SERVER" && "$SKIP_ACME" == false && "$HTTP_ONLY" == false ]]; then
  fail "--domain angegeben, aber --acme-server fehlt.\nBeispiel: --acme-server=https://ca.firma.local/acme/directory"
fi
if [[ ( "$DO_ACME" == true || "$HTTP_ONLY" == true ) && "$NGINX_MODE" == false ]]; then
  fail "DreamSignageX läuft ohne nginx (installiert mit --no-nginx). HTTPS gibt es nur mit nginx:\n  sudo bash install-server.sh … (ohne --no-nginx) – oder config/local.json: server.bind \"127.0.0.1\""
fi

STEP=0
TOTAL=0
[[ ${#CA_CERTS[@]} -gt 0 ]] && TOTAL=$((TOTAL + 1))
[[ "$DO_ACME" == true || "$HTTP_ONLY" == true ]] && TOTAL=$((TOTAL + 1))
[[ -n "$NTP_SERVER" ]] && TOTAL=$((TOTAL + 1))
[[ -n "$AD_DOMAIN" ]] && TOTAL=$((TOTAL + 1))
[[ $TOTAL -eq 0 ]] && { warn "Keine Aktionen angegeben. Aufruf: sudo bash $0 --help"; exit 0; }

# ── CA-Zertifikate ────────────────────────────────────────────────────────
if [[ ${#CA_CERTS[@]} -gt 0 ]]; then
  STEP=$((STEP + 1))
  echo "[$STEP/$TOTAL] CA-Zertifikate werden installiert..."
  for cert in "${CA_CERTS[@]}"; do
    [[ ! -f "$cert" ]] && fail "Datei nicht gefunden: $cert"
    if ! grep -q "BEGIN CERTIFICATE" "$cert"; then
      fail "$cert ist kein PEM-Zertifikat.\nDER umwandeln: openssl x509 -inform DER -in cert.der -out cert.pem"
    fi
    BASENAME=$(basename "$cert")
    DESTNAME="${BASENAME%.*}.crt"   # Endung .crt ist Pflicht für update-ca-certificates
    cp "$cert" "/usr/local/share/ca-certificates/${DESTNAME}"
    ok "Installiert: $DESTNAME"
  done
  update-ca-certificates
  ok "System-Truststore aktualisiert"
  # Node.js liest den System-Truststore über NODE_EXTRA_CA_CERTS (im systemd-Dienst gesetzt)
  if systemctl is-active -q ds 2>/dev/null; then
    systemctl restart ds && ok "Dienst ds neu gestartet (LDAPS vertraut jetzt der CA)"
  fi
  echo ""
fi

# ── NTP ───────────────────────────────────────────────────────────────────
if [[ -n "$NTP_SERVER" ]]; then
  STEP=$((STEP + 1))
  echo "[$STEP/$TOTAL] NTP-Server wird konfiguriert: $NTP_SERVER"
  NTP_SYS=$(detect_ntp_system)
  info "Erkanntes NTP-System: $NTP_SYS"
  case "$NTP_SYS" in
    timesyncd|none)
      [[ "$NTP_SYS" == none ]] && { warn "Kein NTP-Dienst aktiv – systemd-timesyncd wird aktiviert"; systemctl enable --now systemd-timesyncd || fail "systemd-timesyncd nicht verfügbar"; }
      TSCONF="/etc/systemd/timesyncd.conf"
      if grep -q "^NTP=" "$TSCONF" 2>/dev/null; then sed -i "s/^NTP=.*/NTP=${NTP_SERVER}/" "$TSCONF"
      elif grep -q "^#NTP=" "$TSCONF" 2>/dev/null; then sed -i "s/^#NTP=.*/NTP=${NTP_SERVER}/" "$TSCONF"
      else echo "NTP=${NTP_SERVER}" >> "$TSCONF"; fi
      if [[ -n "$NTP_FALLBACK" ]]; then
        if grep -q "^FallbackNTP=" "$TSCONF" 2>/dev/null; then sed -i "s/^FallbackNTP=.*/FallbackNTP=${NTP_FALLBACK}/" "$TSCONF"
        elif grep -q "^#FallbackNTP=" "$TSCONF" 2>/dev/null; then sed -i "s/^#FallbackNTP=.*/FallbackNTP=${NTP_FALLBACK}/" "$TSCONF"
        else echo "FallbackNTP=${NTP_FALLBACK}" >> "$TSCONF"; fi
      fi
      systemctl restart systemd-timesyncd
      ok "systemd-timesyncd: NTP-Server = $NTP_SERVER"
      ;;
    chrony)
      CHRONYCONF="/etc/chrony/chrony.conf"
      sed -i 's/^\(server\|pool\) /#&/' "$CHRONYCONF"
      for srv in $NTP_SERVER; do echo "server ${srv} iburst" >> "$CHRONYCONF"; done
      [[ -n "$NTP_FALLBACK" ]] && echo "server ${NTP_FALLBACK} iburst" >> "$CHRONYCONF"
      systemctl restart chronyd 2>/dev/null || systemctl restart chrony
      ok "chrony: NTP-Server = $NTP_SERVER"
      ;;
    ntpd)
      NTPCONF="/etc/ntp.conf"
      sed -i 's/^server /#&/' "$NTPCONF"
      for srv in $NTP_SERVER; do echo "server ${srv} iburst" >> "$NTPCONF"; done
      [[ -n "$NTP_FALLBACK" ]] && echo "server ${NTP_FALLBACK} iburst" >> "$NTPCONF"
      systemctl restart ntp
      ok "ntpd: NTP-Server = $NTP_SERVER"
      ;;
  esac
  sleep 1
  command -v timedatectl &>/dev/null && { timedatectl show --no-pager 2>/dev/null | grep -E "NTPSynchronized|NTPMessage" || true; }
  echo ""
fi

# ── AD-Domain-Join ────────────────────────────────────────────────────────
if [[ -n "$AD_DOMAIN" ]]; then
  STEP=$((STEP + 1))
  echo "[$STEP/$TOTAL] AD-Domain-Join: $AD_DOMAIN"
  command -v realm &>/dev/null || fail "realmd nicht gefunden. install-server.sh ohne --no-ad ausführen (offline: fetch-offline-deps.sh ohne --no-ad)."
  AD_LC=$(echo "$AD_DOMAIN" | tr '[:upper:]' '[:lower:]')
  SHORT=$(hostname -s)
  FQDN="$SHORT.$AD_LC"
  [[ "$SHORT" == localhost* ]] && fail "Hostname ist '$SHORT'. Erst einen sinnvollen Namen setzen: hostnamectl set-hostname ds"
  [[ ${#SHORT} -gt 15 ]] && fail "Hostname '$SHORT' ist länger als 15 Zeichen (NetBIOS-Grenze fürs Computerkonto). Bitte kürzen: hostnamectl set-hostname <name>"
  if [[ -n "$DOMAIN" ]]; then
    DOMAIN_LC=$(echo "$DOMAIN" | tr '[:upper:]' '[:lower:]')
    if [[ "$DOMAIN_LC" != "$FQDN" ]]; then
      warn "--domain=$DOMAIN, im AD-DNS eingetragen wird aber $FQDN."
      warn "Entweder Hostname anpassen (hostnamectl set-hostname ${DOMAIN_LC%%.*}) oder für $DOMAIN einen CNAME auf $FQDN anlegen."
    fi
  fi

  info "Domäne wird gesucht..."
  realm discover "$AD_DOMAIN" >/dev/null 2>&1 || fail "Domäne '$AD_DOMAIN' nicht gefunden.\nDNS-Server des Servers muss ein AD-DNS sein (/etc/resolv.conf), Netzwerk prüfen."
  ok "Domäne '$AD_DOMAIN' gefunden"

  if realm list --name-only 2>/dev/null | grep -qix "$AD_LC"; then
    ok "Server ist bereits Mitglied von $AD_DOMAIN"
    JOINED_NOW=false
  else
    JOIN_ARGS=(join --membership-software=adcli --client-software=sssd -U "$AD_USER")
    [[ -n "$AD_OU" ]] && JOIN_ARGS+=(--computer-ou="$AD_OU")
    echo "  Passwort für $AD_USER wird abgefragt..."
    realm "${JOIN_ARGS[@]}" "$AD_DOMAIN" || fail "Domain-Join fehlgeschlagen (Passwort, Rechte des Benutzers, Uhrzeit, OU prüfen)."
    ok "Domain-Join erfolgreich: $SHORT → $AD_DOMAIN"
    JOINED_NOW=true
  fi

  # Anmeldung von AD-Benutzern am Server: Standard gesperrt, nur freigegebene Gruppen
  if [[ ${#AD_PERMIT[@]} -gt 0 ]]; then
    realm deny --all >/dev/null
    for g in "${AD_PERMIT[@]}"; do realm permit -g "$g" && ok "Server-Anmeldung erlaubt für Gruppe: $g"; done
  elif [[ "$JOINED_NOW" == true ]]; then
    realm deny --all && ok "Server-Anmeldung für AD-Benutzer gesperrt (freigeben mit --ad-permit-group=GRUPPE)"
  fi

  # sssd: eigenen Namen im AD-DNS eintragen und aktuell halten (A + PTR)
  SSSD_CONF=/etc/sssd/sssd.conf
  SECTION=$(grep -i -m1 '^\[domain/' "$SSSD_CONF" 2>/dev/null || true)
  [[ -n "$SECTION" ]] || fail "$SSSD_CONF ohne [domain/…]-Abschnitt – Join unvollständig?"
  sssd_set() {  # sssd_set KEY WERT – im Domain-Abschnitt setzen/ersetzen
    if grep -q "^$1[[:space:]]*=" "$SSSD_CONF"; then
      sed -i "s|^$1[[:space:]]*=.*|$1 = $2|" "$SSSD_CONF"
    else
      sed -i "/^$(printf '%s' "$SECTION" | sed 's/[][\/.]/\\&/g')\$/a $1 = $2" "$SSSD_CONF"
    fi
  }
  sssd_set ad_hostname "$FQDN"
  sssd_set dyndns_update true
  sssd_set dyndns_update_ptr true
  sssd_set dyndns_refresh_interval 43200
  sssd_set dyndns_ttl 3600
  chmod 600 "$SSSD_CONF"
  systemctl enable sssd >/dev/null 2>&1 || true
  systemctl restart sssd
  ok "sssd: DNS-Selbstregistrierung für $FQDN aktiv (alle 12 h aufgefrischt)"

  info "Warte auf DNS-Eintrag $FQDN ..."
  MY_IPS=" $(hostname -I) "
  DNS_OK=false
  for _ in $(seq 1 24); do
    for a in $(dig +short A "$FQDN" 2>/dev/null); do
      [[ "$MY_IPS" == *" $a "* ]] && { DNS_OK=true; break 2; }
    done
    sleep 5
  done
  if [[ "$DNS_OK" == true ]]; then
    ok "DNS: $FQDN → $a"
  else
    warn "$FQDN ist (noch) nicht mit einer IP dieses Servers im DNS."
    warn "Prüfen: AD-DNS-Zone erlaubt 'Nur sichere' dynamische Updates? Log: journalctl -u sssd | grep -i dyndns"
    warn "Manuell anstoßen: systemctl restart sssd   |   Kontrolle: dig +short $FQDN"
    [[ "$DO_ACME" == true ]] && fail "Ohne DNS-Eintrag kann der ACME-Server $DOMAIN nicht prüfen – ACME abgebrochen. Nach Korrektur erneut ausführen."
  fi
  echo ""
fi

# ── HTTPS per ACME ────────────────────────────────────────────────────────
if [[ "$DO_ACME" == true ]]; then
  STEP=$((STEP + 1))
  echo "[$STEP/$TOTAL] HTTPS-Zertifikat wird angefordert..."
  echo ""
  command -v certbot &>/dev/null || fail "certbot nicht gefunden. Wurde install-server.sh (mit nginx) ausgeführt?"
  command -v nginx   &>/dev/null || fail "nginx nicht gefunden. Wurde install-server.sh (mit nginx) ausgeführt?"

  # nginx muss für die HTTP-01-Challenge laufen
  ds_write_nginx "$APP_PORT" || fail "nginx konnte nicht konfiguriert werden"

  CERTBOT_ARGS=(certonly --webroot -w "$DS_ACME_ROOT" --cert-name "$DOMAIN" -d "$DOMAIN"
                --non-interactive --agree-tos --server "$ACME_SERVER"
                --deploy-hook "systemctl reload nginx")
  for n in "${ALT_NAMES[@]}"; do CERTBOT_ARGS+=(-d "$n"); done
  if [[ -n "$EMAIL" ]]; then CERTBOT_ARGS+=(-m "$EMAIL"); else CERTBOT_ARGS+=(--register-unsafely-without-email); fi
  [[ -n "$EAB_KID" && -n "$EAB_HMAC" ]] && CERTBOT_ARGS+=(--eab-kid "$EAB_KID" --eab-hmac-key "$EAB_HMAC")
  # shellcheck disable=SC2206
  [[ -n "$CERTBOT_EXTRA" ]] && CERTBOT_ARGS+=($CERTBOT_EXTRA)

  if ! certbot "${CERTBOT_ARGS[@]}"; then
    warn "certbot fehlgeschlagen."
    if [[ "$CERTBOT_EXTRA" != *"--key-type"* ]]; then
      warn "War der Fehler ein nackter '500' beim finalize-Request (Account/Order/Challenge liefen durch)?"
      warn "Viele interne ACME-Server auf AD-CS-Basis akzeptieren certbots Standard-Schlüssel (ECDSA) nicht."
      warn "Erneut versuchen mit: --certbot-extra=\"--key-type rsa --rsa-key-size 2048\""
    fi
    warn "Sonst prüfen: Ist http://$DOMAIN/.well-known/acme-challenge/ vom ACME-Server aus erreichbar (DNS, Firewall Port 80)?"
    fail "HTTPS-Zertifikat konnte nicht ausgestellt werden (nginx läuft unverändert weiter)."
  fi
  ok "Zertifikat ausgestellt"

  # Renewal-Config: internen ACME-Server sicherstellen
  RENEWAL_CONF="/etc/letsencrypt/renewal/${DOMAIN}.conf"
  if [[ -f "$RENEWAL_CONF" ]]; then
    if grep -q "^server\s*=" "$RENEWAL_CONF"; then
      sed -i "s|^server\s*=.*|server = ${ACME_SERVER}|" "$RENEWAL_CONF"
    else
      sed -i "/^\[renewalparams\]/a server = ${ACME_SERVER}" "$RENEWAL_CONF"
    fi
    ok "Renewal-Config: ACME-Server gesetzt"
  fi

  mkdir -p "$(dirname "$DS_TLS_CONF")"
  echo "DS_TLS_DOMAIN=$DOMAIN" > "$DS_TLS_CONF"
  ds_write_nginx "$APP_PORT" || fail "nginx konnte nicht konfiguriert werden"
  [[ "$DS_NGINX_DOMAIN" == "$DOMAIN" ]] || fail "nginx läuft ohne HTTPS – Zertifikat unter /etc/letsencrypt/live/$DOMAIN prüfen"
  ok "nginx: HTTPS aktiv, Backend nur noch per HTTPS, Kiosks weiter auch per HTTP"

  if systemctl list-timers 2>/dev/null | grep -q certbot; then
    ok "Automatische Erneuerung aktiv (certbot.timer, nginx wird danach neu geladen)"
  else
    warn "certbot.timer nicht gefunden – Erneuerung prüfen: certbot renew --dry-run"
  fi
  echo ""
fi

if [[ "$HTTP_ONLY" == true ]]; then
  STEP=$((STEP + 1))
  echo "[$STEP/$TOTAL] HTTPS wird abgeschaltet..."
  rm -f "$DS_TLS_CONF"
  ds_write_nginx "$APP_PORT" || fail "nginx konnte nicht konfiguriert werden"
  ok "nginx nur noch HTTP (Zertifikate bleiben unter /etc/letsencrypt erhalten)"
  echo ""
fi

# ── Abschluss ─────────────────────────────────────────────────────────────
IP=$(hostname -I | awk '{print $1}')
CUR_DOMAIN=""
[[ -f "$DS_TLS_CONF" ]] && CUR_DOMAIN=$(sed -n 's/^DS_TLS_DOMAIN=//p' "$DS_TLS_CONF")
echo "============================================================"
echo "  Intranet-Konfiguration abgeschlossen"
echo "============================================================"
if [[ -n "$CUR_DOMAIN" ]]; then
  echo "  Backend:   https://$CUR_DOMAIN/admin/"
  echo "  Kiosks:    http://$CUR_DOMAIN/<screen>  oder  http://$IP/<screen>"
  echo "             https://$CUR_DOMAIN/<screen>  (Offline-Cache, Kiosk muss der CA vertrauen)"
  echo ""
  echo "  Zertifikat prüfen:  certbot certificates"
  echo "  Erneuerung testen:  certbot renew --dry-run"
else
  echo "  Backend:   http://$IP/admin/"
  echo "  Kiosks:    http://$IP/<screen>"
fi
[[ -n "$NTP_SERVER" ]] && echo "  NTP:       $NTP_SERVER"
JOINED=$(realm list --name-only 2>/dev/null | head -1 || true)
[[ -n "$JOINED" ]] && echo "  AD:        Mitglied von $JOINED ($(hostname -s).$JOINED)"
echo ""
exit 0
