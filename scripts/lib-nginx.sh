#!/bin/bash
# =============================================================================
# DreamSignageX – nginx-Konfiguration (wird von install-server.sh und
# configure-intranet.sh eingebunden, nicht direkt aufrufen).
#
# Aufbau:
#   Port 80   Kiosk-Pfade immer per HTTP (Screens, Player, Medien, Playlist,
#             Lauftexte, Socket.IO) + ACME-Challenge.
#             Ohne Zertifikat: auch das Backend per HTTP.
#             Mit Zertifikat:  Backend (/admin, /api außer Playlist/Lauftexte)
#                              -> Umleitung auf https://<domain>
#   Port 443  alles (nur mit Zertifikat)
#
# Kein HSTS: Browser würden sich sonst HTTPS für den Host merken, und die
# Kiosks sollen ausdrücklich auch per HTTP zugreifen können.
#
# Zustand: /etc/ds/tls.conf (DS_TLS_DOMAIN=…), geschrieben von configure-intranet.sh
# =============================================================================

DS_NGINX_SITE=/etc/nginx/sites-available/ds
DS_NGINX_SNIPPET=/etc/nginx/snippets/ds-proxy.conf
DS_ACME_ROOT=/var/www/ds-acme
DS_TLS_CONF=/etc/ds/tls.conf

# ds_write_nginx APP_PORT  – schreibt Site + Snippet und lädt nginx neu
ds_write_nginx() {
  local app_port="$1" domain="" cert key v6=0
  [ -f "$DS_TLS_CONF" ] && domain=$(sed -n 's/^DS_TLS_DOMAIN=//p' "$DS_TLS_CONF" | head -1)
  cert="/etc/letsencrypt/live/$domain/fullchain.pem"
  key="/etc/letsencrypt/live/$domain/privkey.pem"
  if [ -n "$domain" ] && { [ ! -f "$cert" ] || [ ! -f "$key" ]; }; then
    echo "[!] Zertifikat für $domain fehlt – nginx vorerst nur mit HTTP" >&2
    domain=""
  fi
  # IPv6 nur, wenn der Host es hat (sonst startet nginx nicht)
  [ -f /proc/net/if_inet6 ] && v6=1

  mkdir -p "$DS_ACME_ROOT/.well-known/acme-challenge" /etc/nginx/snippets
  chmod 755 "$DS_ACME_ROOT"

  cat > "$DS_NGINX_SNIPPET" <<EOF
# Verwaltet von DreamSignageX (scripts/lib-nginx.sh) – wird bei Updates überschrieben
proxy_pass http://ds_app;
proxy_http_version 1.1;
proxy_set_header Upgrade \$http_upgrade;
proxy_set_header Connection \$ds_connection;
proxy_set_header Host \$host;
proxy_set_header X-Real-IP \$remote_addr;
proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
proxy_set_header X-Forwarded-Proto \$scheme;
proxy_read_timeout 3600s;
proxy_send_timeout 3600s;
EOF

  {
    cat <<EOF
# Verwaltet von DreamSignageX (scripts/lib-nginx.sh) – wird bei Updates überschrieben.
# HTTPS einrichten/ändern: sudo bash /opt/ds/scripts/configure-intranet.sh --help
upstream ds_app {
    server 127.0.0.1:$app_port;
    keepalive 16;
}

# WebSocket (Socket.IO) und Keepalive zum Upstream
map \$http_upgrade \$ds_connection {
    default upgrade;
    ''      '';
}

server {
    listen 80 default_server;
EOF
    [ "$v6" = 1 ] && echo "    listen [::]:80 default_server;"
    cat <<EOF
    server_name _;

    # Größe begrenzt die Anwendung (upload.maxFileMb); direkt durchreichen statt zwischenspeichern
    client_max_body_size 0;
    proxy_request_buffering off;

    location ^~ /.well-known/acme-challenge/ {
        root $DS_ACME_ROOT;
        default_type text/plain;
    }
EOF
    if [ -n "$domain" ]; then
      cat <<EOF

    # Backend nur per HTTPS – Kiosk-Pfade bleiben per HTTP erreichbar
    location = / {
        return 301 https://$domain/admin/;
    }
    location = /admin {
        return 301 https://$domain/admin/;
    }
    location /admin/ {
        return 301 https://$domain\$request_uri;
    }
    location /api/ {
        return 301 https://$domain\$request_uri;
    }
    location ~ ^/api/screens/[^/]+/(playlist|tickers)\$ {
        limit_except GET { deny all; }
        include $DS_NGINX_SNIPPET;
    }
EOF
    fi
    cat <<EOF

    location / {
        include $DS_NGINX_SNIPPET;
    }
}
EOF
    if [ -n "$domain" ]; then
      cat <<EOF

server {
    listen 443 ssl;
EOF
      [ "$v6" = 1 ] && echo "    listen [::]:443 ssl;"
      cat <<EOF
    http2 on;
    server_name $domain;

    ssl_certificate     $cert;
    ssl_certificate_key $key;
    ssl_protocols TLSv1.2 TLSv1.3;
    ssl_prefer_server_ciphers off;
    ssl_session_cache shared:ds_ssl:10m;
    ssl_session_timeout 1d;

    client_max_body_size 0;
    proxy_request_buffering off;

    location / {
        include $DS_NGINX_SNIPPET;
    }
}
EOF
    fi
  } > "$DS_NGINX_SITE"

  rm -f /etc/nginx/sites-enabled/default
  ln -sf "$DS_NGINX_SITE" /etc/nginx/sites-enabled/ds
  nginx -t -q || { echo "[x] nginx-Konfiguration fehlerhaft ($DS_NGINX_SITE)" >&2; return 1; }
  systemctl enable -q nginx
  if systemctl is-active -q nginx; then systemctl reload nginx; else systemctl start nginx; fi
  DS_NGINX_DOMAIN="$domain"
}
