# Sicherheitsmodell

## 1. Amnesia-Sandbox-Konformität
- Das Frontend (`index.html`, `widget.html`) erfüllt Amnesias `MODULE_FRAME_CSP` vollständig: keine Inline-Skripte, keine Inline-Styles, kein `innerHTML` auf ungetrusteten Daten, kein `connect-src`, kein `eval`.
- Das Modul-Backend (`backend/index.mjs`) führt alle HTTP-Anfragen ausschließlich über `ctx.fetch` (`ModuleProxy`) aus und überschreitet niemals das 15-s-Timeout oder 1-MB-Ergebnislimit.
- Optionale ed25519-Signierung (`module.sig`) erzeugt 1:1 SHA-256-Hashes aller Paketdateien exakt nach Amnesias `module-signing.ts`-Verfahren.

## 2. Mandantentrennung im Cortex Hub
- Auch wenn mehrere Amnesia-Nutzer dasselbe Hub-Bootstrap-Token verwenden, bindet der Hub jeden Nutzer über Amnesias opake `X-Cortex-Amnesia-User`-ID (`sha256(tokenUser:amnesiaOpaqueId)`) an einen eigenen, streng getrennten Mandanten. Nutzer B sieht niemals Nodes, Sessions oder Repos von Nutzer A.
- Alle API- und Node-Tokens werden ausschließlich als SHA-256-Hash gespeichert und zeitkonstant (`crypto.timingSafeEqual`) geprüft.
- Pairing-Codes laufen nach 10 Minuten ab und sind strikt einmalig (`UPDATE ... WHERE used_at IS NULL`).
- Cloud-Git-Repository-Tokens werden in SQLite mit AES-256-GCM verschlüsselt (`HUB_MASTER_KEY` bzw. `data/master.key` mit Modus `0600`) und während `git clone` nur kurzzeitig via `GIT_ASKPASS` übergeben (nie in Remote-URLs oder Logs gespeichert).

## 3. Schutz des privaten Rechners (`cortex-node`)
- **Explizite Ordner-Allowlist (`allowedRoots`):** Jeder Datei-, Git-, PTY- und Agent-Aufruf durchläuft `WorkspaceGuard`, der `..`, Null-Bytes und Symlinks außerhalb von `allowedRoots` via `fs.realpathSync()` blockiert.
- **Ausgehende Verbindung:** `cortex-node` öffnet keinen TCP-Port im lokalen Netz; nur der lokale Wrap-Unix-Socket (`~/.cortex/wrap.sock`, Modus `0600`) lauscht für `cortex-node wrap`.
- **Keine heimliche Auto-Freigabe:** Alle Harnesses behalten ihre nativen Tool-Freigaben; gefährliche Befehle oder Dateiänderungen erfordern explizite Bestätigung durch den Nutzer in Cortex.
