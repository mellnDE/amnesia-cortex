# Cortex Architektur

## Überblick

Cortex trennt UI-Host (Amnesia), Relay/Control-Plane (Cortex Hub) und Ausführung (On-Prem Node bzw. optionaler Cloud-Git-Worker) strikt voneinander:

```text
Amnesia Browser (ModuleFrame iframe, connect-src 'none')
  │ MessageChannel (vault.backend.call, ≤ 60/min, 320 KB Frame-Limit)
  ▼
Amnesia module-runner (backend/index.mjs, zustandslos, 15 s Timeout, 1 MB Limit)
  │ ctx.fetch() über Unix-Socket ModuleProxy (Allowlist: net:<hub-fqdn>)
  ▼
Cortex Hub (@cortex/hub — HTTP Long-Poll + SQLite + WSS-Gateway)
  ▲ ausgehendes WSS (/ws/node, kein Router-Port-Forwarding)
  ├── @cortex/node (Privater Rechner: claude, codex, agy, PTY, wrap, tmux, Git)
  └── @cortex/cloud-worker (Optional: isolierte Git-Worktrees + PR-Workflow)
```

## Warum dieser Aufbau für unverändertes Amnesia v2.37?

1. **Keine Netzverbindungen im Browser-Frame (`connect-src 'none'`):** Alle UI-Daten laufen über `vault.backend.call()` an `backend/index.mjs`.
2. **Kein direktes LAN im `ModuleProxy`:** Amnesia blockiert `localhost`, private IPs und `.local`. Durch `--hub <public-fqdn>` beim Packen erhält `module.json` genau die benötigte `net:<fqdn>`-Berechtigung.
3. **60 Calls/Min. & 15 s Runner-Limit:**
   - Der Hub bündelt Status, Sessions, Pending Approvals, Events und Notifications in einem `POST /api/v1/sync`-Call.
   - `waitMs` ist server- und backendseitig auf **9,5 s** begrenzt (sicher unter 15 s Timeout).
   - `EventBus` weckt Polls bei dringenden Events (`approval_request`, `user_question`, `error`, `status_change`) sofort auf und bündelt Streaming-Deltas über 250 ms.
   - `CortexTransport` hält Polls per Sliding-Window unter **38 Calls/Min.**, sodass jederzeit ≥ 22 Calls/Min. für interaktive Nutzeraktionen frei bleiben.
   - `trimSyncResponseToBudget()` hält jede Sync-Antwort unter **240 KB** (sicher unter Amnesias 320-KB-Frame-Limit).

## Harness-Protokolle

| Harness | Protokoll | Features in Cortex |
|---|---|---|
| **Claude Code** | `claude -p --input-format stream-json --output-format stream-json --permission-prompt-tool stdio` | Token-/Thinking-Streaming, `can_use_tool`-Approvals, `AskUserQuestion`, `--resume`, `--fork-session`, Slash-Commands, MCP-/Skill-Metadaten, Kosten & Context-Window, `~/.claude/projects` Discovery |
| **OpenAI Codex** | `codex app-server` (JSON-RPC 2.0 über stdio) | `thread/start|resume|fork`, `turn/start|steer|interrupt`, Command-/Diff-Deltas, bidirektionale Approvals (`commandExecution`, `fileChange`, `permissions`), `requestUserInput`, `~/.codex/sessions` Discovery |
| **Antigravity** | `agy acp` (JSON-RPC 2.0 über stdio) | `session/new|load|prompt|cancel`, `session/set_model`, `thought_level`, `session/update`, `session/request_permission` mit dynamischen Options-Karten, `~/.gemini/antigravity-cli` Discovery |
| **Remote Shell / tmux / wrap** | Python3 `pty` Bridge + `tmux` CLI + Unix Socket (`~/.cortex/wrap.sock`) | ANSI/VT-Terminal mit Resize, `SIGINT`/`EOF`/`SIGTSTP`, Scrollback-Replay, lokale Session-Spiegelung |

## Erweiterbarkeit für `mellnDE/jinxed`

Neue Adapter implementieren `HarnessAdapter` (`packages/node/src/adapters/base.ts`) und werden in `HarnessRegistry` registriert (`HarnessKind = 'custom'`, `NodeKind = 'bridge'`).
