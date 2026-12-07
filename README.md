# Cortex — Remote Shell & GUI für [Amnesia](https://github.com/mellnDE/amnesia)

**Cortex** ist ein installierbares Modul für **Amnesia** (v2.37+), mit dem du **Claude Code**, **OpenAI Codex** und **Google Antigravity** (sowie interaktive **Remote-Shells**) zentral aus Amnesia heraus überwachen und steuern kannst — inspiriert von Amnesias eigenem Design-System (*Ask AI*, Theme-Tokens für alle 6 Themes, Hell/Dunkel, DE/EN, Startseiten-Widget, Command Palette, Vault-Integration und Benachrichtigungen).

> **English summary:** Cortex is an installable module for `mellnDE/amnesia` (v2.37+) that turns Amnesia into a unified Remote GUI & PTY Shell for Claude Code, Codex, and Antigravity agents running either on your private machines (`cortex-node` outbound WSS) or in isolated Cloud-Git workspaces (`cortex-cloud-worker`).

## Wie es zusammenspielt (3 Bausteine)

1. **`@cortex/module` in Amnesia (Frontend + isoliertes Backend)**
   - Läuft unverändert in Amnesias Sandbox-`ModuleFrame` (`connect-src 'none'`) und `module-runner`.
   - Startseiten-Widget, Command-Palette-Befehle, Amnesia-Benachrichtigungen und Vault-Export (`notes.create` / `notes.read`).
2. **`@cortex/hub` (Schlanker Relay & Control Plane)**
   - Führt **keine** KI-CLIs aus — vermittelt nur zwischen Amnesias `ModuleProxy` (HTTPS Long-Poll ≤ 9,5 s) und deinen verbundenen Rechnern (WSS).
   - Alternativ eingebettet im Einzelrechner-Betrieb über `cortex-node start --direct`.
3. **`@cortex/node` auf deinen privaten Rechnern (On-Prem)**
   - Greift auf deine **bereits dort installierten** Harnesses (`claude`, `codex`, `agy`), Abos, MCP-Server, Skills und Projektordner zu.
   - Erkennt bereits laufende/gespeicherte Sessions (`~/.claude/projects`, `~/.codex/sessions`, `~/.gemini/antigravity-cli`, `tmux`) mit Live-Tail und 1-Klick-Übernahme, unterstützt `cortex-node wrap` und eine echte interaktive PTY-Remote-Shell.
4. **Optional: `@cortex/cloud-worker`**
   - Klont konfigurierte Git-Repos in isolierte Worktrees, legt Feature-Branches an, startet Agenten und unterstützt Diffs, Commit, Push und PR-Erstellung.

## Schnellstart

```bash
npm install
npm run build
npm test
```

### 1. Cortex Hub starten (mit HTTPS-Domain)

```bash
cp docker/Caddyfile.example docker/Caddyfile
# Domain in docker/Caddyfile anpassen (z. B. cortex.deinedomain.de)
docker compose -f docker/docker-compose.yml --profile tls up -d
docker compose -f docker/docker-compose.yml logs cortex-hub   # initiales Token kopieren
```

### 2. Modul für Amnesia bauen, signieren & installieren

```bash
npm run keygen -- --out ./keys
npm run pack -- --hub cortex.deinedomain.de --sign ./keys/priv.pem --trusted
```

- In Amnesia unter **Administration → Module → Vertraute Schlüssel** optional `keys/pub.pem` hinterlegen.
- `dist/cortex-1.0.0.zip` hochladen, Rechte inkl. `net:cortex.deinedomain.de` bestätigen und aktivieren.
- Modul **Cortex** öffnen → **Verbindung & Einstellungen** → Hub-Token eintragen.

### 3. Privaten Rechner koppeln (`cortex-node`)

In Cortex unter **Rechner & Pairing → Neuen Rechner koppeln** einen Code erzeugen und auf dem privaten Rechner ausführen:

```bash
npx @cortex/node pair --hub https://cortex.deinedomain.de --code CTX-... --allow ~/projects
npx @cortex/node start
```

Laufende lokale Terminal-Session live in Cortex spiegeln:

```bash
npx @cortex/node wrap -- claude
```

## Erweiterbarkeit (z. B. für `mellnDE/jinxed`)

Die Adapter-Schicht in `@cortex/node` basiert auf der `HarnessAdapter`-Schnittstelle und einer zentralen `HarnessRegistry` (`HarnessKind` unterstützt `'custom'`, `NodeKind` unterstützt `'bridge'`). Künftige Orchestrierungs-Backends wie [`mellnDE/jinxed`](https://github.com/mellnDE/jinxed) lassen sich dadurch nahtlos anbinden.

## Weitere Dokumentation

- [Architektur & Protokolle](docs/ARCHITECTURE.md)
- [Einrichtung & Betrieb](docs/SETUP.md)
- [Sicherheitsmodell](docs/SECURITY.md)