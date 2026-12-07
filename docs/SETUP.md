# Einrichtung & Betrieb

## Voraussetzungen

- **Node.js 22+** (nutzt eingebautes `node:sqlite`)
- **Amnesia Server v2.37+** mit aktiviertem `module-runner` Container
- Eine öffentliche HTTPS-Domain für den Cortex Hub (z. B. `cortex.deinedomain.de`), da Amnesias `ModuleProxy` lokale Adressen ablehnt

---

## Option A: Standard-Setup mit Cortex Hub (empfohlen)

### 1. Hub starten

```bash
cp docker/Caddyfile.example docker/Caddyfile
# Domain in docker/Caddyfile anpassen
docker compose -f docker/docker-compose.yml --profile tls up -d
```

Lies das beim ersten Start erzeugte Initial-Token aus den Logs aus (alternativ in `docker-compose.yml` über `HUB_BOOTSTRAP_TOKEN` fest vorgeben):

```bash
docker compose -f docker/docker-compose.yml logs cortex-hub
```

### 2. Modul packen & optional signieren

```bash
npm install
npm run build
npm run keygen -- --out ./keys
npm run pack -- --hub cortex.deinedomain.de --sign ./keys/priv.pem --trusted
```

Das Ergebnis liegt unter `dist/cortex-1.0.0.zip`.

### 3. Installation in Amnesia

1. Als Admin in Amnesia anmelden → **Administration → Module**.
2. Optional unter **Vertraute Schlüssel** den Inhalt von `keys/pub.pem` hinzufügen.
3. `dist/cortex-1.0.0.zip` hochladen.
4. Berechtigungen (`vaults:read`, `notes:recent`, `notes:read`, `notes:write`, `notify`, `net:cortex.deinedomain.de`) prüfen und bestätigen, Modul einschalten und für berechtigte Nutzer/Gruppen freigeben.
5. In der Amnesia-Navigation **Cortex** öffnen → **Verbindung & Einstellungen** → das Hub-Token aus Schritt 1 speichern.

### 4. Private Rechner koppeln (`cortex-node`)

1. In Amnesia unter **Cortex → Rechner & Pairing** auf **Neuen Rechner koppeln** klicken.
2. Auf dem privaten Rechner die gewünschten Projektordner explizit freigeben und koppeln:

```bash
npx @cortex/node pair --hub https://cortex.deinedomain.de --code CTX-XXXX-XXXX --name "Workstation" --allow ~/Code --allow ~/Work
npx @cortex/node start
```

Optional als Hintergrunddienst einrichten (Linux `systemd --user` / macOS `launchd`):

```bash
npx @cortex/node service install
```

---

## Option B: Einzelrechner ohne separaten Hub (`--direct`)

Wenn du nur auf **einen** privaten Rechner zugreifen möchtest und bereits einen Tunnel (z. B. **Tailscale Funnel** oder **Cloudflare Tunnel**) auf eine HTTPS-Domain hast:

```bash
npx @cortex/node start --direct --port 8787 --allow ~/Code
```

Der `cortex-node` startet dann einen eingebetteten Hub lokal auf Port 8787, den du direkt über deinen Tunnel unter `https://mein-pc.deinedomain.de` freigeben kannst.

---

## Option C: Cloud-Git-Worker (optional)

1. Cloud-Worker mit im Compose-Stack starten (`--profile cloud`) oder auf einer Cloud-VM koppeln:

```bash
npx @cortex/cloud-worker pair --hub https://cortex.deinedomain.de --code CTX-XXXX-XXXX --data ./cloud-workspaces
npx @cortex/cloud-worker start --data ./cloud-workspaces
```

2. In Cortex unter **Cloud-Git Repos** ein Repository hinzufügen (URL, Default-Branch, optional GitHub PAT).
3. Aufgabe mit Wunsch-Harness und neuem Feature-Branch starten, Diffs im Inspector prüfen, committen, pushen und PR erstellen.
