<p align="center">
  <img src="docs/assets/cortex-banner.png" alt="Cortex — Remote Shell & GUI für Claude Code, Codex & Antigravity Agents in Amnesia" width="100%" />
</p>

<h1 align="center">Cortex</h1>

<p align="center">
  <strong>Installierbares Amnesia-Modul &amp; Remote Control Plane für Claude Code, OpenAI Codex und Antigravity Agents — On-Prem und in der Cloud.</strong>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Amnesia-Module_SDK_v1_(v2.37%2B)-8b5cf6?style=flat-square" alt="Amnesia Module SDK v1" />
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22.0.0-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js >= 22" />
  <img src="https://img.shields.io/badge/Harnesses-Claude%20Code%20%C2%B7%20Codex%20%C2%B7%20Antigravity-26262e?style=flat-square" alt="Harnesses" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue?style=flat-square" alt="MIT License" /></a>
</p>

---

**Cortex** bündelt lokal auf deinen eigenen Rechnern laufende CLI-Agents (**Claude Code**, **OpenAI Codex**, **Antigravity**) sowie **Cloud-Git Runner** in einer nativen, vom Ask-AI-Layout inspirierten Drei-Spalten-Oberfläche direkt in **[Amnesia](https://github.com/mellnDE/amnesia)**.

> [!IMPORTANT]
> **On-Prem First — kein Agent läuft im Amnesia-Container:** Amnesia lädt ausschließlich das sandboxed Modul-Paket (`ZIP`) über den stateless `module-runner`. Die eigentlichen Harnesses (`claude`, `codex`, `agy`) laufen weiterhin auf deinem eigenen Laptop, Homelab oder Dev-Server über `@cortex/node` mit deinen dort vorhandenen Logins, Abos, SSH-Keys und lokalen Tools — verbunden über eine ausgehende WebSocket-Verbindung zum `@cortex/hub`.

---

## Inhaltsverzeichnis

- [Screenshots](#screenshots)
- [Funktionsumfang &amp; Harnesses](#funktionsumfang--harnesses)
- [Architektur](#architektur)
- [Monorepo-Struktur](#monorepo-struktur)
- [Schnellstart](#schnellstart)
- [Sicherheit &amp; Amnesia-Kompatibilität](#sicherheit--amnesia-kompatibilität)
- [Entwicklung &amp; Tests](#entwicklung--tests)
- [Dokumentation &amp; Lizenz](#dokumentation--lizenz)

---

## Screenshots

Alle Screenshots wurden direkt gegen das gepackte Cortex-Modul innerhalb eines gehosteten Amnesia-Iframes mit injizierten Amnesia-Theme-Tokens gerendert:

<table>
  <tr>
    <td align="center" width="50%">
      <img src="docs/assets/screenshots/cortex-session-dark.png" alt="Claude Code Session, Approval Card und ANSI Terminal im Space Dark Theme" />
      <br /><sub><b>Claude Code · Space Dark</b> — Streaming-Diffs, Freigabe-Dialog &amp; Live-PTY-Terminal</sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/assets/screenshots/cortex-git-diffs.png" alt="Codex Session mit Git Status und Unified Diff Inspector" />
      <br /><sub><b>OpenAI Codex · Git &amp; Diffs</b> — Geänderte Dateien, Hunk-Diffs &amp; Branch-Inspektor</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <img src="docs/assets/screenshots/cortex-theme-honey.png" alt="Antigravity Session mit Agent Inspector im Honey Light Theme" />
      <br /><sub><b>Antigravity · Honey Light</b> — Plan-Ansicht &amp; Agent-Inspektor (Tokens, MCP, Skills, Tools)</sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/assets/screenshots/cortex-theme-leaf.png" alt="Neue Session Launcher im Leaf Dark Theme" />
      <br /><sub><b>Launcher · Leaf Dark</b> — On-Prem Rechner oder Cloud-Git Repo mit Modell- &amp; Effort-Wahl</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <img src="docs/assets/screenshots/cortex-nodes-pairing.png" alt="Rechner & Pairing Verwaltung mit Einmal-Pairing-Code" />
      <br /><sub><b>Rechner &amp; Pairing</b> — Node-Status, Freigegebene Pfade &amp; One-Click Pairing-Codes</sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/assets/screenshots/cortex-start-widget.png" alt="Amnesia Start-Page Widget" />
      <br /><sub><b>Amnesia Start-Widget</b> — Kompakte Live-Übersicht über Nodes, Freigaben &amp; aktive Agents</sub>
    </td>
  </tr>
</table>

---

## Funktionsumfang & Harnesses

Cortex normalisiert die nativen JSON/RPC-Protokolle und PTY-Streams aller unterstützten CLIs auf ein gemeinsames Event-Modell:

| Harness | Protokoll &amp; Steuerung | Native Features in Cortex | Live Discovery &amp; Wrap |
| :--- | :--- | :--- | :--- |
| **Claude Code** (`claude`) | Bidirektionales `stream-json` + Python3 PTY | Modell-/Effort-Wahl, Permission Modes, Freigaben (`Einmal` / `Session` / `Ablehnen`), Thinking, Diffs, MCP-Status, Slash Commands | `~/.claude/projects` + `tmux` + `cortex-node wrap` |
| **OpenAI Codex** (`codex`) | `codex app-server` JSON-RPC 2.0 + PTY | Reasoning Effort, Turn-Steuerung, Plan-Updates, File Changes, Tool-Freigaben, Token-Statistik | `~/.codex/sessions` + `tmux` + `cortex-node wrap` |
| **Antigravity** (`agy`) | `agy acp` JSON-RPC 2.0 + PTY | Modellwechsel, Plan-/Task-Updates, Dateiedits, Tool-Freigaben, Skills &amp; MCP-Übersicht | `~/.gemini/antigravity-cli` + `tmux` + `cortex-node wrap` |
| **Shell / Wrap / Custom** | Interaktives PTY (`TERM=xterm-256color`) + `HarnessAdapter` | Freie Remote-Shell, `SIGINT`/`SIGTERM`, `tmux`-Steuerung, erweiterbare `HarnessRegistry` (vorbereitet für [mellnDE/jinxed](https://github.com/mellnDE/jinxed)) | Jeder laufende `tmux`-Pane oder `cortex-node wrap -- <cmd>` |

### Integration in Amnesia

- **Theme- &amp; Sprach-Synchronisation:** Übernimmt automatisch Amnesias CSS-Variablen (`--bg*`, `--text*`, `--accent*`, `--border`, `--radius*`) für **Space, Honig, Laub, Classic, Frutiger Aero** und **Kanäle** sowie `de` / `en`.
- **Vault-Integration:** Aktuelle Notizen via `@`-Menü direkt als Kontext an einen Agent senden oder abgeschlossene Sessions per Klick als strukturierte Markdown-Notiz inklusive Diffs in deinen Vault exportieren (`notes.recent`, `notes.read`, `notes.create`).
- **Start-Widget &amp; Command Palette:** Zeigt offene Freigaben auf der Amnesia-Startseite und registriert Schnellbefehle (`Session öffnen`, `Neue Session`, `Offene Freigaben`, `Rechner & Pairing`, `Tageszusammenfassung`).
- **Benachrichtigungen:** Optionale `vault.notify`-Alerts bei wartenden Tool-Freigaben (`waiting_approval`), abgeschlossenen Runs oder Fehlern.

---

## Architektur

Cortex respektiert Amnesias strikte Sandbox-Vorgaben: Das UI-Iframe hat `connect-src 'none'` und kommuniziert ausschließlich über Amnesias `vault.request()` → stateless `module-runner` (15 s Request-Limit, 1 MB Nutzlast, Netzwerk nur über den `ModuleProxy`) mit dem **Cortex Hub**.

```mermaid
flowchart LR
  subgraph Browser["Amnesia Web UI (Browser)"]
    UI["Cortex Module UI<br/>(sandboxed iframe · connect-src 'none')"]
  end

  subgraph Amnesia["Unmodifizierter Amnesia Server (v2.37+)"]
    Proxy["ModuleProxy (net:&lt;hub-fqdn&gt;)"]
    Runner["Stateless Module-Runner<br/>(packages/module/src/backend)"]
    UI <-->|"vault.request()"| Runner
    Runner <-->|"ctx.fetch() · <= 240 KB / 9.5 s"| Proxy
  end

  subgraph Hub["@cortex/hub (Node 22 + node:sqlite)"]
    HTTP["Cursor Long-Poll &amp; Delta Bus<br/>(250 ms Coalescing)"]
    WS["WSS Node Gateway (/ws/node)"]
    DB[("SQLite State &amp; Event Log")]
    HTTP --- DB
    WS --- DB
  end

  Proxy <-->|"HTTPS · Bearer Token"| HTTP

  subgraph OnPrem["Privater Rechner / Homelab"]
    Node["@cortex/node"]
    CLI["claude · codex · agy · PTY · Git"]
    Node --- CLI
  end

  subgraph Cloud["Optionaler Cloud-Git Runner"]
    CW["@cortex/cloud-worker"]
    Repos["Git Clones &amp; Worktrees"]
    CW --- Repos
  end

  Node <-->|"Ausgehendes WSS"| WS
  CW <-->|"Ausgehendes WSS"| WS
```

---

## Monorepo-Struktur

| Paket | Rolle | Beschreibung |
| :--- | :--- | :--- |
| [`packages/protocol`](packages/protocol) | Shared Types &amp; Budgets | Zentrale Event-, Harness-, Approval- &amp; RPC-Schemas (`zod`), Amnesia-CSP/Manifest-Validator und Long-Poll-Größenbudgets. |
| [`packages/hub`](packages/hub) | Control Plane &amp; Relay | Schlanker HTTP/WSS-Relay auf Basis von `node:sqlite`, Cursor-Event-Bus (`waitMs <= 9500`) und Pairing-Verwaltung. Führt selbst **keine** CLIs aus. |
| [`packages/node`](packages/node) | On-Prem Daemon &amp; CLI | Läuft auf deinen Rechnern (`pair`, `start`, `wrap`, `--direct`), steuert `claude` / `codex` / `agy` / PTY / Git und erzwingt `WorkspaceGuard` (`allowedRoots`). |
| [`packages/cloud-worker`](packages/cloud-worker) | Cloud-Git Runner | Optionaler Worker (`kind: 'cloud'`), der definierte Git-Repos auf Feature-Branches klont und die gleichen Harness-Adapter aus `@cortex/node` nutzt. |
| [`packages/module`](packages/module) | Amnesia-Modul &amp; Packer | Drei-Spalten-UI (`Vanilla TS` + `esbuild`), Start-Widget, Runner-Backend sowie `keygen.ts` &amp; `pack.ts` für ed25519-signierte Install-ZIPs. |
| [`docker`](docker) | Container-Setup | `docker-compose.yml`, `Dockerfile`s für Hub &amp; Cloud-Worker sowie `Caddyfile.example` für automatisches TLS. |

---

## Schnellstart

### Voraussetzungen

- **Node.js >= 22.0.0** (für integriertes `node:sqlite` und TypeScript Workspace)
- Eine **Amnesia-Instanz (v2.37+)** mit Berechtigung zum Modul-Upload
- Mindestens ein lokal installierter Agent CLI auf deinem Zielrechner (`claude`, `codex` oder `agy`) sowie `python3` für das interaktive PTY

### 1. Repository bauen

```bash
git clone https://github.com/mellnDE/amnesia-cortex.git
cd amnesia-cortex
npm install
npm run build
```

### 2. Hub starten (Docker Compose + Caddy TLS)

Der Cortex Hub benötigt für Amnesias `ModuleProxy` (`net:<fqdn>`) eine über HTTPS erreichbare Domain. Im `docker/`-Ordner liegt neben dem Hub-Container direkt ein optionales Caddy-Profil für automatisches TLS:

```bash
cd docker
cp Caddyfile.example Caddyfile   # Domain auf deinen Host anpassen
docker compose --profile tls up -d cortex-hub caddy
docker compose logs cortex-hub   # initial generiertes Amnesia-Modul-Token ablesen
```

Alternativ lokal mit Node 22 (optional mit festem `HUB_BOOTSTRAP_TOKEN` oder automatischer Token-Generierung beim ersten Start):

```bash
npm run hub -- --port 8787 --data ./data
```

### 3. Amnesia-Modul packen, signieren &amp; hochladen

```bash
# Einmalig ed25519-Schlüsselpaar erzeugen
npm run keygen -- --out ./keys

# Modul-ZIP für deinen Hub bauen & signieren (0 CSP-Warnungen garantiert)
npm run pack -- \
  --hub https://cortex.deinedomain.de \
  --sign ./keys/priv.pem \
  --trusted \
  --out ./dist/cortex-v1.0.0.zip
```

1. In Amnesia unter **Administration → Module → Vertraute Schlüssel** den Inhalt von `./keys/pub.pem` hinterlegen (ermöglicht `vault.notify` &amp; `vault.notes.*`).
2. `dist/cortex-v1.0.0.zip` unter **Administration → Module → Modul installieren** hochladen und aktivieren.
3. Im Modul unter **Verbindung &amp; Einstellungen** einmalig dein Hub-Token hinterlegen.

### 4. On-Prem Rechner koppeln

Erstelle in Cortex unter **Rechner &amp; Pairing → Neuen Rechner koppeln** einen Einmal-Pairing-Code (`CTX-XXXX-XXXX`) und führe auf deinem Laptop/Server aus:

```bash
npm run node -- pair \
  --hub https://cortex.deinedomain.de \
  --code CTX-XXXX-XXXX \
  --name "MacBook Pro" \
  --allow ~/Code

npm run node -- start
```

> [!TIP]
> **Einzelrechner ohne Docker-Hub (`--direct`):** Für lokale Tests mit einem eingebetteten Hub auf demselben Host steht `npm run node -- start --direct --port 8787 --allow ~/Code` bereit. Produktiv empfiehlt sich der schlanke Docker-Hub hinter Caddy/Nginx.

> [!NOTE]
> **Laufende Session nachträglich einhängen (`wrap`):** Um eine beliebige interaktive CLI-Session direkt sichtbar zu machen, starte sie über `npm run node -- wrap --name "Fix Auth" -- claude`. Bereits aktive Sessions in `~/.claude/projects`, `~/.codex/sessions`, `~/.gemini/antigravity-cli` oder `tmux` erkennt `@cortex/node` außerdem automatisch.

---

## Sicherheit & Amnesia-Kompatibilität

- **Strikte Iframe- &amp; CSP-Hygiene:** Alle Scripts (`main.js`, `widget.js`) und Stylesheets werden per `esbuild` gebündelt. Der Packer (`pack.ts`) prüft automatisiert auf Inline-Skripte, Inline-Styles, externe URLs, fehlende `.map`-Dateien und korrekte Manifest-Budgets.
- **Kein Bypass des Amnesia `ModuleProxy`:** UI-Requests nutzen `vault.request()`; im Backend wird `globalThis.fetch` niemals direkt aufgerufen, sondern ausschließlich `ctx.fetch` mit expliziter `net:<hub-fqdn>`-Berechtigung.
- **Pfad-Isolation (`WorkspaceGuard`):** Jeder On-Prem Node akkreditiert explizite `--allow`-Verzeichnisse (Canonical Realpath Check gegen Symlink-Traversal). Datei-Reads, Diffs, Git-Kommandos und neue Sessions außerhalb von `allowedRoots` werden blockiert.
- **Secret Hygiene:** Hub-Tokens pro User verbleiben in Amnesias pro-User `vault.storage`; Node-Tokens werden lokal mit `0600`-Dateirechten unter `~/.config/cortex-node/` gespeichert.

---

## Entwicklung & Tests

```bash
# TypeScript Typecheck über alle 5 Workspaces + Modul-UI
npm run typecheck

# Alle Pakete kompilieren & Preview-ZIP bauen
npm run build

# Alle Unit-, Integrations- und End-to-End-Tests (Protocol, Hub, Node, Cloud-Worker, Module, E2E)
npm test
```

Die End-to-End-Suite ([`test/e2e/cortex-flow.test.ts`](test/e2e/cortex-flow.test.ts)) prüft den kompletten Flow vom Node-Pairing über den Cursor-Long-Poll-Relay, Tool-Approval-Bestätigung, PTY-Streaming und Session-Diff bis hin zum Backend-Handler des Amnesia-Moduls.

---

## Dokumentation & Lizenz

| Dokument | Inhalt |
| :--- | :--- |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Event-Protokoll, Adapter-Lifecycle (`ClaudeCode`, `Codex`, `Antigravity`, `PTY`), Cursor-Long-Poll &amp; Delta-Coalescing |
| [docs/SETUP.md](docs/SETUP.md) | Ausführliche Installationsanleitung für Hub, Reverse Proxy, On-Prem Daemon (`systemd`/`launchd`) &amp; Cloud-Worker |
| [docs/SECURITY.md](docs/SECURITY.md) | Bedrohungsmodell, `WorkspaceGuard`, ed25519-Modulsignaturen, Token-Scopes &amp; Proxy-Grenzwerte |

Veröffentlicht unter der **[MIT-Lizenz](LICENSE)** (Copyright © 2026 [mellnDE](https://github.com/mellnDE)).