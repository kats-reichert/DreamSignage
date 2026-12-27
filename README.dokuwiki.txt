====== DreamSignageX ======

Digital Signage für beliebig viele Bildschirme mit einem kleinen Web-Backend: **Dateien hochladen, Dauer und Reihenfolge festlegen, fertig.**
Die Bildschirme sind einfache Kiosk-Browser, die eine einzige Seite aufrufen. Komplett on-premise, ohne Internet.

DreamSignageX ist ein Fork von [[https://github.com/Ammarillo/DreamSignage|DreamSignage]] von [[https://github.com/Ammarillo|Aurelio Brenker (Ammarillo)]]. Ab Version 2 wurde der Kern neu geschrieben (Gründe siehe [[#architektur|Architektur]]).

----

===== Überblick =====

  * **Backend** unter ''%%http://<server>/admin/%%'': Anmeldung mit Windows-Konto (AD) oder lokalem Konto.
  * **Admins** legen Screens an, verwalten Benutzer, weisen Redakteuren ihre Screens zu und sehen den Status aller Player.
  * **Redakteure** bearbeiten nur die ihnen zugewiesenen Screens:
    * Dateien hochladen (Drag & Drop) und löschen
    * pro Datei: Anzeigedauer, Darstellung (einpassen/füllen), Ton, aktiv/pausiert
    * Reihenfolge per Ziehen
    * Lauftexte (rot oben / blau unten)
    * Player ihrer Screens sehen und neu laden
  * Es gibt bewusst **keinen Inhaltseditor**: Inhalte werden als fertige Dateien (Bild, Video, PDF, PowerPoint …) erstellt und hochgeladen.
  * **Screens** rufen ''%%http://<server>/<adresse>%%'' auf. Änderungen erscheinen sofort, ohne Neustart.

----

===== Benutzer und Rechte =====

^ Rolle ^ darf ^
| Admin | alles: Screens anlegen/ändern/löschen, Screen-Einstellungen, Benutzer, Zuweisungen, AD-Einstellungen, alle Player |
| Redakteur | nur zugewiesene Screens: Dateien, Dauer/Darstellung/Ton/aktiv, Reihenfolge, Lauftexte, Player dieser Screens |

**AD-Anmeldung** (Backend → Verwaltung → AD-Anmeldung):

  * Zwei AD-Gruppen: **Admins** und **Redakteure** (Name/CN oder vollständiger DN). Die Rolle wird bei **jeder** Anmeldung aus der Gruppenmitgliedschaft bestimmt. Wer in keiner der beiden Gruppen ist, kommt nicht hinein.
  * Unbekannte AD-Benutzer werden beim ersten Login automatisch angelegt. **Welche Screens** ein Redakteur bearbeiten darf, legt ein Admin unter „Benutzer“ fest. AD-Benutzer lassen sich dafür auch schon vor ihrer ersten Anmeldung anlegen.
  * Es zählt die direkte Gruppenmitgliedschaft (''%%memberOf%%''), keine verschachtelten Gruppen.
  * „Verbindung testen“ zeigt mit einem echten Konto, ob die Anmeldung klappt, welche Gruppen gefunden werden und welche Rolle das Konto bekäme.

**Lokale Konten** funktionieren immer, auch wenn das AD nicht erreichbar ist (Notzugang). Beim allerersten Start legt der Server das Konto ''%%admin%%'' mit Zufallspasswort an. Das Passwort steht in ''%%data/ERSTES-ADMIN-PASSWORT.txt%%'' und wird vom Installationsskript angezeigt. Die Datei verschwindet, sobald das Passwort unter „Mein Konto“ geändert wird.

Schutzmechanismen:

  * Passwörter mit scrypt gespeichert, Mindestlänge 10 Zeichen
  * Sitzungs-Cookie ''%%HttpOnly%%''/''%%SameSite=Strict%%'', Abmeldung nach 12 h Inaktivität
  * Bremse nach wiederholten Fehlversuchen (pro Benutzer und pro IP)
  * CSRF-Schutz über einen Pflicht-Header
  * Ein gesperrter Benutzer verliert sofort alle Sitzungen
  * Der letzte aktive Admin kann weder gesperrt noch gelöscht werden

----

===== Inhalte =====

==== Pro Datei einstellbar ====

^ Einstellung ^ Bedeutung ^
| Dauer | ''%%30%%'', ''%%1:30%%'', ''%%2m%%'' … Leer = Standard des Screens. Bei PDF/Office **pro Seite**, bei Videos **maximale** Laufzeit (leer = ganzes Video) |
| Darstellung | einpassen (komplett sichtbar, ggf. Rand) / füllen (Ränder werden abgeschnitten) / Standard des Screens |
| Ton | nur Videos, Standard stumm |
| aktiv | aus = pausiert: Die Datei bleibt gespeichert, wird aber nicht angezeigt |

Beim Hochladen werden Angaben im Dateinamen als Vorbelegung übernommen, z.B. ''%%Plakat [30s, füllen].png%%'' oder ''%%Film [ton].mp4%%''.

==== Unterstützte Dateien ====

^ Typ ^ Endungen ^ Verarbeitung ^
| Bild | jpg, jpeg, png, gif, webp, avif, svg, bmp, ico | wird übernommen, mit ffprobe auf Beschädigung geprüft |
| Bild (Umwandlung) | tif, tiff, heic | → PNG (ffmpeg) |
| Video | mp4, webm, m4v, ogv | wird übernommen, wenn der Browser es abspielen kann; sonst → H.264 |
| Video (Umwandlung) | mov, mkv, avi, wmv, mpg, ts, 3gp, flv, … | Containerwechsel oder → H.264/AAC (ffmpeg) |
| PDF | pdf | jede Seite als Bild (pdftoppm). Fehlt pdftoppm, rendert der Browser die PDF |
| Office | pptx, ppt, ppsx, docx, doc, xlsx, xls, odp, odt, ods, rtf | → PDF (LibreOffice) → Seiten als Bilder |
| Webseite | Button „Webseite hinzufügen“ im Backend, oder als Datei: url (Windows-Verknüpfung), json ''%%{"url": "https://…"}%%'' | iFrame. Seiten, die Einbetten verbieten, bleiben leer |
| HTML | html, htm | iFrame (isoliert) |

Videos größer als ''%%videoMaxHeight%%'' (Standard 1080p) werden herunterskaliert, damit schwache Kiosk-PCs nicht ruckeln. Den Verarbeitungsstatus („wird verarbeitet“, „bereit“, „Fehler: …“) zeigt die Dateiliste.

==== Lauftexte ====

Zwei Felder pro Screen: **dringend** (roter Balken oben) und **Information** (blauer Balken unten). Jede Zeile ist eine Meldung, mehrere Meldungen werden mit „+++“ verbunden. Ein leeres Feld blendet den Balken aus.

==== Screen-Einstellungen (Admin) ====

Bezeichnung, Adresse (Kiosk-URL), Standard-Anzeigedauer, Darstellung, Hintergrundfarbe, Uhr, Übergang, Überblenddauer, Lauftext-Geschwindigkeit. Leere Felder übernehmen die Werte aus ''%%defaults%%'' der Serverkonfiguration.

----

===== Installation (Server) =====

Für Debian 13 gibt es ein Installationsskript, das alles erledigt:

  * Node.js LTS (offizielles Binary, geprüft per SHA256)
  * ffmpeg, Poppler, LibreOffice ohne GUI und ohne Java
  * Dienstbenutzer ''%%ds%%'' und ein gehärteter systemd-Dienst
  * Datenverzeichnis ''%%/var/lib/ds%%''
  * nginx auf Port 80 vor der Anwendung (diese lauscht nur auf ''%%127.0.0.1:3000%%'') und certbot für HTTPS
  * sssd und adcli für den AD-Domain-Join

Erneut ausführen = Update.

<code bash>
# auf einem Rechner mit Internet: App-Paket bauen
bash scripts/make-bundle.sh                                   # → dist/dreamsignagex-<version>.tar.gz

# Server MIT Internet (z.B. Testphase)
sudo bash scripts/install-server.sh --bundle dreamsignagex-<version>.tar.gz

# … oder ohne Paket: Quellcode direkt von GitHub laden und auf dem Server bauen
curl -fsSLO https://raw.githubusercontent.com/<besitzer>/<repo>/master/scripts/install-server.sh
sudo bash install-server.sh --github <besitzer>/<repo>          # optional @<branch|tag|commit>

# Server OHNE Internet: Abhängigkeiten auf einer Debian-13-Maschine mit Internet sammeln …
sudo bash scripts/fetch-offline-deps.sh /srv/ds-offline
# … Ordner + Paket auf den Server bringen und dort:
sudo bash install-server.sh --bundle dreamsignagex-<version>.tar.gz --offline /srv/ds-offline
</code>

Optionen (siehe ''%%--help%%''):

  * ''%%--github <besitzer>/<repo>[@ref]%%'': Quellcode von GitHub statt ''%%--bundle%%'' (Standard-Ref ''%%master%%''; das Repo muss öffentlich sein). Erst herunterladen, dann ausführen, nicht ''%%curl … | bash%%''
  * ''%%--data /var/lib/ds%%'': Datenverzeichnis
  * ''%%--no-nginx%%'': ohne nginx, die Anwendung lauscht direkt auf ''%%--port%%'' (Standard 80). Damit ist kein HTTPS möglich
  * ''%%--port%%'': Port der Anwendung
  * ''%%--no-office%%''
  * ''%%--no-ad%%'': keine Pakete für den Domain-Join (gilt auch für ''%%fetch-offline-deps.sh%%'')
  * ''%%--node-major 24%%''

Nach der Installation im Backend anmelden (Zugangsdaten zeigt das Skript), **Passwort ändern**, AD-Anmeldung einrichten, Screens anlegen und Redakteure zuweisen.

==== Netzwerk (statische IP, DNS, NTP) ====

<code bash>
sudo bash /opt/ds/scripts/configure-network.sh
</code>

Das Skript fragt IP-Adresse, Netzmaske, Gateway, DNS-Server, Suchdomäne und NTP-Server ab und zeigt die Werte vor dem Übernehmen noch einmal an. Danach läuft das Netzwerk über systemd-networkd und systemd-resolved, NetworkManager und ''%%/etc/network/interfaces%%'' werden abgeschaltet.

  * Fehlende Pakete (''%%systemd-resolved%%'', ''%%systemd-timesyncd%%'') holt das Skript per apt. Deshalb ausführen, solange der Server noch Internet hat, z.B. als letzten Schritt vor dem Umzug ins Produktivnetz.
  * Per SSH bricht die Verbindung ab, sobald die neue IP aktiv ist.
  * Für den Domain-Join muss als DNS-Server ein AD-DNS eingetragen sein.

==== HTTPS und Intranet (interne CA, NTP, Domain-Join, ACME) ====

<code bash>
sudo bash /opt/ds/scripts/configure-intranet.sh \
  --ad-domain=firma.local --ad-user=admin.join \
  --domain=ds.firma.local --alt-name=ds \
  --acme-server=https://ca.firma.local/acme/directory \
  --ca-cert=/root/certs/root-ca.pem \
  --ntp-server=ntp.firma.local \
  --certbot-extra="--key-type rsa --rsa-key-size 2048"   # bei AD-CS-basierten ACME-Servern
</code>

Jede Option ist einzeln nutzbar, Details unter ''%%--help%%''.

  * ''%%--ca-cert%%'' legt die CA in den System-Truststore. Den nutzen certbot und die Anwendung, z.B. für LDAPS gegen das AD.
  * Die Schritte laufen in dieser Reihenfolge: CA, NTP, Domain-Join, ACME. Kerberos braucht für den Join eine synchrone Uhr, und der ACME-Server muss den Namen danach schon auflösen können.
  * ''%%--ad-domain%%'' tritt der Domäne bei (''%%adcli join%%'', das Passwort wird abgefragt). sssd trägt den Server dann **selbst im AD-DNS ein** (A und PTR) und frischt den Eintrag alle 12 Stunden auf. Ein manueller DNS-Eintrag ist nicht nötig.
    * Eingetragen wird ''%%<hostname>.<ad-domäne>%%''. ''%%--domain%%'' sollte genau dieser Name sein (Hostname vorher mit ''%%hostnamectl set-hostname ds%%'' setzen, max. 15 Zeichen). Sonst ist ein CNAME nötig.
    * Die AD-DNS-Zone muss sichere dynamische Updates erlauben (Standard bei AD-integrierten Zonen).
    * Das Skript wartet bis zu 2 Minuten auf den DNS-Eintrag. Ohne Eintrag bricht es vor ACME ab.
    * AD-Benutzer dürfen sich nach dem Join **nicht** am Server anmelden. Freigabe für Gruppen mit ''%%--ad-permit-group=GRUPPE%%'' (wiederholbar). ''%%--ad-ou%%'' legt das Computerkonto in einer bestimmten OU an.
    * Ist der nächste Domänencontroller schreibgeschützt (RODC, Fehler ''%%0000202B%%''), mit ''%%--ad-server=<dc>%%'' einen beschreibbaren DC vorgeben. Das Skript erkennt einen RODC und weist darauf hin.
  * Das Zertifikat holt certbot per HTTP-01 über nginx. Die Erneuerung läuft automatisch (''%%certbot.timer%%''), danach lädt nginx neu.
  * Mit Zertifikat ist das **Backend nur noch per HTTPS** erreichbar. ''%%http://%%'' leitet auf ''%%https://<domain>/admin/%%'' um.
  * **Die Kiosks können weiter per HTTP zugreifen.** Screens, Player, Medien, Playlist, Lauftexte und Socket.IO bleiben auf Port 80 offen. Per HTTPS geht es ebenso. Dann funktioniert auch der Offline-Cache ohne Chromium-Flag, vorausgesetzt, der Kiosk vertraut der CA.
  * Absichtlich ohne HSTS, sonst würden Browser HTTP für den Host sperren.
  * ''%%--http-only%%'' schaltet HTTPS wieder ab.
  * Die AD-Anmeldung im Backend bindet direkt per LDAP und braucht den Domain-Join nicht. Er dient nur dem DNS-Namen.

> **Sichern:** ''%%/var/lib/ds%%'' (Datenbank ''%%ds.sqlite%%'' + hochgeladene Originale in ''%%media/%%'') und ''%%/opt/ds/config/local.json%%''. Der Cache (''%%/opt/ds/cache%%'') muss nicht gesichert werden, er wird bei Bedarf neu aufgebaut.

> **Sicherheitsupdates im Offline-Netz:** Der Server verarbeitet hochgeladene Dateien mit ffmpeg, Poppler und LibreOffice. Für diese Programme erscheinen regelmäßig Sicherheitsupdates. ''%%fetch-offline-deps.sh%%'' regelmäßig neu ausführen und den Server mit ''%%--offline%%'' aktualisieren. Dabei kommt auch das neueste Node.js-LTS-Patch-Release mit.

==== Manuelle Installation ====

Voraussetzung: **Node.js ≥ 22.13** (empfohlen: 24 LTS; Debians ''%%nodejs%%''-Paket ist Node 20, das upstream seit April 2026 keinen Support mehr hat). Die Datenbank ist das in Node eingebaute ''%%node:sqlite%%''. Es gibt keine nativen Module, also auch keinen Compiler auf dem Server.

Optionale Werkzeuge. Ohne sie läuft alles, nur die betroffenen Formate sind eingeschränkt. Die Übersicht im Backend zeigt Admins, was fehlt:

^ Paket ^ wofür ^
| ''%%ffmpeg%%'' | Videos prüfen/umwandeln, TIFF/HEIC, Bildprüfung |
| ''%%poppler-utils%%'' | PDF-Seiten serverseitig rendern (schneller und schonender für die Kiosks) |
| ''%%libreoffice-nogui%%'' | Office-Dateien |
| ''%%fonts-dejavu-core%%'', ''%%fonts-liberation2%%'', ''%%fonts-crosextra-carlito%%'' | passende Schriften für Office-Dateien |

Werden Werkzeuge später installiert, erkennt der Server das innerhalb von 5 Minuten und verarbeitet betroffene Dateien neu.

<code bash>
bash scripts/make-bundle.sh                        # auf einem Rechner mit Internet
mkdir -p /opt/ds && tar -xzf dreamsignagex-*.tar.gz -C /opt/ds
cp /opt/ds/config/local.example.json /opt/ds/config/local.json   # anpassen
node /opt/ds/server.js                             # bzw. als systemd-Dienst
</code>

**Update:** Dienst stoppen, neues Paket über ''%%/opt/ds%%'' auspacken (Daten, ''%%config/local.json%%'' und Cache bleiben), Dienst starten. Datenbank-Migrationen laufen beim Start automatisch. Laufende Kiosks laden den neuen Player selbst, sobald sie wieder verbunden sind.

----

===== Konfiguration =====

''%%config/default.json%%'' enthält die Standardwerte. Für eine Installation **''%%config/local.json%%''** anlegen und nur geänderte Werte eintragen. Die Datei wird bei Updates nicht überschrieben. Die AD-Einstellungen stehen nicht hier, sondern werden im Backend gepflegt (Datenbank).

^ Schlüssel ^ Standard ^ Bedeutung ^
| ''%%server.httpPort%%'' | 80 | HTTP-Port der Anwendung (hinter nginx: 3000) |
| ''%%server.bind%%'' | ''%%0.0.0.0%%'' | hinter nginx: ''%%127.0.0.1%%'' |
| ''%%server.trustProxy%%'' | false | hinter nginx: ''%%"loopback"%%''. Client-IP aus ''%%X-Forwarded-For%%'', HTTPS aus ''%%X-Forwarded-Proto%%'' (Cookie wird dann ''%%Secure%%'') |
| ''%%paths.data%%'' | ''%%./data%%'' | Datenbank + hochgeladene Dateien (**sichern**) |
| ''%%paths.cache%%'' | ''%%./cache%%'' | verarbeitete Medien. Darf gelöscht werden, wird neu aufgebaut |
| ''%%upload.maxFileMb%%'' | 2048 | maximale Dateigröße pro Upload |
| ''%%upload.minFreeMb%%'' | 2048 | Upload ablehnen, wenn danach weniger Speicher frei wäre |
| ''%%auth.sessionHours%%'' | 12 | Abmeldung nach so langer Inaktivität |
| ''%%admin.user/password%%'' | leer | nur beim allerersten Start: lokales Admin-Konto (leer = ''%%admin%%'' mit Zufallspasswort) |
| ''%%processing.concurrency%%'' | 1 | parallele Umwandlungen |
| ''%%processing.renderMaxSize%%'' | 1920 | PDF/Office-Seiten: längste Kante in Pixel (für 4K-Screens 3840) |
| ''%%processing.videoMaxHeight%%'' | 1080 | größere Videos werden verkleinert (0 = nie) |
| ''%%processing.maxPdfPages%%'' | 200 | maximale Seitenzahl pro Dokument |
| ''%%processing.timeoutSeconds%%'' | 900 | Zeitlimit pro Umwandlung (bei Videos mindestens 4× Laufzeit) |
| ''%%processing.cacheGraceHours%%'' | 24 | nicht mehr benutzte Cache-Einträge so lange behalten |
| ''%%tools.*%%'' | Programmname | Pfade zu ffmpeg, ffprobe, pdftoppm, soffice (unter Windows werden winget-Installationen automatisch gefunden) |
| ''%%defaults.*%%'' |   | Standardwerte für Screen-Einstellungen |
| ''%%status.keepOfflineDays%%'' | 7 | getrennte Player so lange im Status zeigen |

Umgebungsvariablen: ''%%DS_HTTP_PORT%%'', ''%%DS_DATA_DIR%%'', ''%%DS_CACHE_DIR%%'', ''%%DS_CONFIG%%'' (zusätzliche Konfigurationsdatei).

----

===== Kiosk-Clients =====

==== Einrichten mit `kiosk-setup.sh` (Debian 13) ====

Auf einem nackten Debian (ohne Desktop) **mit Internet**:

<code bash>
curl -fsSLO https://raw.githubusercontent.com/<besitzer>/<repo>/master/scripts/kiosk-setup.sh
# kiosk-site.conf (Standortwerte + Passwörter) per USB/scp daneben legen
sudo bash kiosk-setup.sh
</code>

Das Skript fragt Hostname, Channel (Screen-Adresse), IP-Adresse und SNMP-Standort ab, zeigt alles zur Bestätigung und richtet dann ein:

  * Chromium im Vollbild auf ''%%<SERVER_URL>/<channel>?name=<hostname>%%'', Autologin (LightDM + Openbox), kein Mauszeiger, kein Bildschirmschoner. Stürzt Chromium ab, startet er sofort neu. Das Profil bleibt erhalten, damit der Offline-Cache auch nach einem Neustart greift.
  * SNMPv3 read-only (SHA/AES) mit Standort und Kontakt, SSH mit Anmeldung als root.
  * NTP, nächtlicher Neustart (Standard 04:00, systemd-Timer), Hardware-Watchdog, falls vorhanden.
  * Zum Schluss Hostname, statische IP und DNS. Danach sind die Paketquellen nicht mehr erreichbar, die automatische Paketaktualisierung wird deshalb abgeschaltet.

**Umkonfigurieren**, auch ohne Internet: ''%%sudo kiosk-setup%%''. Das Skript liegt nach der Installation unter ''%%/usr/local/sbin/%%''. Alle Fragen zeigen den bisherigen Wert, Enter übernimmt ihn. Ändert sich das Netzwerk nicht, wird es auch nicht neu gestartet. Chromium lädt die neue Adresse sofort.

Standortweite Werte (Server-Adresse, Netzmaske, Gateway, DNS, NTP, SNMP-Zugangsdaten, Neustartzeit) stehen in ''%%kiosk-site.conf%%'', Vorlage ''%%scripts/kiosk-site.example.conf%%''. Die Datei enthält Passwörter und gehört **nicht** ins Repo. Auf dem Kiosk liegt danach eine Kopie unter ''%%/etc/kiosk/site.conf%%'' (nur root). Fehlende Werte fragt das Skript ab. Kiosks, die mit dem alten Kiosk-Skript eingerichtet wurden, übernimmt es samt IP, URL und Standort.

==== Chromium-Flags (bei eigener Einrichtung) ====

Jeder Bildschirm ruft ''%%http://<server>/<adresse>%%'' im Kiosk-Modus auf. Empfohlene Chromium-Flags:

<code>
--kiosk --noerrdialogs --disable-infobars --disable-session-crashed-bubble
--autoplay-policy=no-user-gesture-required                 # für Videos mit Ton
--unsafely-treat-insecure-origin-as-secure=http://<server> # Offline-Cache über HTTP
--user-data-dir=<festes Profil>                            # Profil NICHT bei jedem Start löschen
</code>

**Offline-Cache:** Der Player legt alle Medien der Playlist im Browser ab (Service Worker). Fällt der Server aus, läuft der Screen weiter, auch nach einem Neustart des Kiosks. Voraussetzung: HTTPS **oder** das Flag ''%%--unsafely-treat-insecure-origin-as-secure%%'', und ein Chromium-Profil, das erhalten bleibt. Ob der Cache aktiv ist, steht pro Player im Status.

''%%?preview=1%%'' an der URL öffnet eine Vorschau. Sie zählt nicht als Player und legt keinen Cache an.

**Anzeigename im Status:** ''%%?name=Kiosk-Foyer%%'' an der URL (''%%kiosk-setup.sh%%'' hängt automatisch ''%%?name=<hostname>%%'' an). Ohne Namen versucht der Server Reverse-DNS (PTR-Eintrag der IP), sonst wird die IP angezeigt. Mehrere Player hinter derselben IP (z.B. ein PC mit zwei Monitoren) werden über eine im Browser gespeicherte Geräte- und Fenster-ID getrennt geführt.

Getrennte Player bleiben ''%%status.keepOfflineDays%%'' (Standard 7) Tage als „offline“ sichtbar und lassen sich auch von Hand entfernen. Startet ein Kiosk neu, ersetzt sein neuer Eintrag den alten. Ruft ein Kiosk eine Adresse auf, für die es keinen Screen gibt, sehen Admins ihn in der Übersicht unter „Player ohne angelegten Screen“.

----

===== API =====

Öffentlich (für die Player):

  * ''%%GET /api/screens/<adresse>/playlist%%''
  * ''%%GET /api/screens/<adresse>/tickers%%''
  * ''%%GET /healthz%%'': ''%%200%%'' wenn die Datenbank erreichbar ist (für Monitoring)

Alles andere unter ''%%/api/%%'' braucht eine Anmeldung (Sitzungs-Cookie aus ''%%POST /api/login%%''). Ändernde Anfragen brauchen außerdem den Header ''%%X-DS: 1%%''. Die Endpunkte stehen kommentiert in ''%%src/api.js%%''.

----

===== Architektur =====

<code>
Backend (Upload) ──► Datenbank + data/media ──► Verarbeitung ──► Cache ──► Playlist je Screen ──► Socket.IO ──► Player (Kiosk)
                     (node:sqlite)               (ffmpeg, poppler,          (Version = Hash)                    (2 Slots, SW-Cache)
                                                  LibreOffice)
</code>

**Server** (''%%server.js%%'', ''%%src/%%'')

  * ''%%db.js%%'': SQLite-Datenbank (eingebaut in Node) mit Migrationen
  * ''%%auth.js%%'': lokale Konten (scrypt), AD-Bind (ldapts), Rollen aus AD-Gruppen, Sitzungen, Bremse
  * ''%%store.js%%'': Screens und Dateien (Originale mit Zufallsnamen in ''%%data/media/<screen>/%%'')
  * ''%%api.js%%'': JSON-API mit Berechtigungsprüfung, Upload (multer)
  * ''%%library.js%%'': baut aus der Datenbank die Playlist pro Screen und stößt die Verarbeitung an. Die Version ist ein Hash, Clients bekommen nur echte Änderungen.
  * ''%%processor.js%%'': Warteschlange mit Zeitlimits. Jede Datei landet unter einem Inhalts-Hash im Cache (atomar über ein temporäres Verzeichnis). Danach ist sie unveränderlich und beliebig lange cachebar. Fehler werden pro Datei angezeigt und nach 10 Minuten erneut versucht.
  * ''%%players.js%%'': welcher Kiosk ist online, was zeigt er, welche Fehler meldet er
  * Abhängigkeiten: ''%%express%%'', ''%%socket.io%%'', ''%%multer%%'', ''%%ldapts%%''. Die Oberfläche nutzt Bootstrap 5 und Bootstrap Icons, beide lokal unter ''%%public/vendor/%%''.

**Backend** (''%%public/admin/%%''): eine Seite ohne Build-Schritt (Bootstrap, Vanilla-JS), Daten über ''%%/api%%''.

**Player** (''%%public/player/%%'')

  * Es sind nur zwei Inhalte gleichzeitig geladen (sichtbar + nächster). Der Speicher bleibt dadurch auch nach Wochen stabil.
  * Eine kaputte Datei wird übersprungen und gemeldet, statt den Screen zu blockieren.
  * Watchdogs: Ladezeitlimit, Video-Endzeit, Erkennung eingefrorener Videos.
  * Die letzte Playlist liegt im ''%%localStorage%%'', die Medien im Service-Worker-Cache. Bei einer Serverunterbrechung läuft die Wiedergabe weiter.
  * Ist auf dem Server eine neue Player-Version installiert, laden sich die Kiosks nach dem Verbinden selbst neu.

==== Erweitern ====

  * **Neue Einstellung pro Datei** (z.B. Zeitfenster „Mo–Fr 7–16 Uhr“): neue Migration in ''%%src/db.js%%'' (Spalte in ''%%media%%''), Prüfung in ''%%Store.updateMedia()%%'', Feld in ''%%Library.entry()%%''/''%%buildPlaylist()%%'', Eingabe in ''%%mediaRow()%%'' (''%%public/admin/admin.js%%''), Auswertung im Player in ''%%step()%%''.
  * **Neuer Dateityp**: Endung in ''%%KINDS%%'' (''%%src/filenames.js%%''), Verarbeitung in ''%%Processor.process()%%'', ggf. neuer ''%%type%%'' im Player (''%%createSlot().load%%''), Endung in ''%%ACCEPT%%'' (''%%admin.js%%'').
  * **Neue Screen-Einstellung**: Regel in ''%%SETTING_RULES%%'' (''%%src/library.js%%''), Standardwert in ''%%config/default.json%%'', Feld in ''%%renderScreenSettings()%%'' (''%%admin.js%%''), Auswertung in ''%%applySettings()%%'' im Player.

----

===== Lizenz =====

ISC, basierend auf [[https://github.com/Ammarillo/DreamSignage|DreamSignage]] von Aurelio Brenker.
