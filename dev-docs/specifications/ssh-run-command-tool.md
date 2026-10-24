# SSH-Remote-Kommando-Tool (`ssh_run_command`)

**Status:** Implementiert
**Date:** 2026-10-24

## Problem / Motivation

Agenten administrieren Home-Maschinen (z. B. `harotabi`) heute über
`run_terminal_command` mit inline aufgerufenem `ssh.exe`. Zwei Schmerzpunkte:

1. **Wiederholung:** Verbindungsparameter (`-i <key>`, `-o BatchMode=yes`,
   `user@host`) in jedem einzelnen Call.
2. **Quoting-Kaskade:** `runTerminalCommandImpl` startet lokal
   `powershell.exe -Command <command>` — der Remote-Befehl muss als
   PowerShell-Quelltext formuliert werden (verschachtelte Quotes,
   `$`-Expansion, PS-5.1-Native-Arg-Passing). Das erzeugt fehleranfällige
   Calls und Retry-Schleifen, die pro Fehlschlag einen Turn kosten.

Ziel: ein Built-in-Tool, das einen Ziel-Alias und einen **rohen Bash-Befehl**
entgegennimmt und diesen ohne lokale Shell-Ebene remote ausführt. Sichtbarkeit
und Hintergrund-Semantik wie beim Terminal-Tool.

## Scope

- Neues Built-in-Tool `ssh_run_command`: Definition (async Factory),
  Implementation, Registrierung.
- Targets-Datei `ssh-targets.yaml` im globalen Continue-Verzeichnis als
  semantisches Overlay + Allowlist; Verbindungswahrheit bleibt
  `~/.ssh/config`.
- Loader/Validierung für die Targets-Datei inkl. Auflösungs-Check gegen die
  ssh-config.

**Out of Scope:**

- Persistente Verbindungen / Connection-Multiplexing (jeder Call ist eine
  frische Verbindung).
- Datei-Transfer (scp/sftp), interaktive Sessions (PTY, `-t`).
- Änderungen an Policy-Machinerie, GUI oder `run_terminal_command`-Verhalten.
- Automatischer Config-Reload bei Änderung der Targets-Datei (siehe Reload-
  Semantik unten).

## Analysis

**Ist-Zustand `runTerminalCommandImpl`:** lokaler Pfad =
`child_process.spawn(powershell.exe -NoLogo -ExecutionPolicy Bypass -Command
<command>)` — **kein** sichtbares IDE-Terminalfenster; die Sichtbarkeit für
den User entsteht durch Output-Streaming via `extras.onPartialOutput` in die
Tool-Call-Card. Foreground-Timeout: 5 min → SIGTERM → +5 s → SIGKILL.
`waitForCompletion: false`: frühes Resolve mit Hintergrund-Hinweis, Output
läuft weiter über `onPartialOutput`.

**Warum keine Delegation an `runTerminalCommandImpl`:** der Befehl müsste
dann als PowerShell-Quelltext erzeugt werden — genau eine
PowerShell-Quoting-Ebene (inkl. PS-5.1-Native-Arg-Quirks bei eingebetteten
Doppelquotes) wanderte in unseren Code. Das ist dieselbe Komplexitätsklasse,
die das Tool beseitigen soll, nur verlagert.

**Warum direkter `spawn`:** `spawn("ssh.exe", [...args])` mit argv-Array —
Node kodiert argv unter Windows korrekt; der Remote-Befehl ist ein einzelnes
argv-Element → **null manuelles Quoting**. `ssh.exe` reicht Post-Host-Args an
die Remote-Shell durch; es bleibt genau eine gewollte Parse-Ebene (Bash
remote). Sichtbarkeit via `onPartialOutput` ist identisch zum Terminal-Tool.

**Warum Built-in statt MCP-Server:** das Tool gehört in den Fork selbst
(Präzedenz: `compact_conversation`), funktioniert unabhängig von externen
MCP-Prozessen und erbt Registrierung, Policy und GUI-Rendering gratis.

**Config-Entscheid:** `config.yaml` ist die Assistant-Definition — sie wird
iteriert, kopiert und zwischen Setups geteilt. Maschinenlokale
Infrastruktur-Inventur gehört nicht hinein (Trust-Boundary-Geist:
Infrastruktur-Identifier bleiben maschinennah). `~/.ssh/config` bleibt die
kanonische und einzige Quelle für Verbindungsdaten — damit funktioniert
`ssh <alias>` auch interaktiv. Die Targets-Datei ist striktes semantisches
Overlay (Referenz per Name) plus Allowlist; bewusst **kein** Fallback auf
Inline-Verbindungsdaten (Drift-Risiko zwischen zwei Quellen).

**Policy:** `defaultToolPolicy: "allowedWithPermission"`, **keine**
`evaluateToolCallPolicy`-Inhaltsprüfung: `@continuedev/terminal-security`
bewertet lokale PowerShell-Muster, nicht Remote-Bash. Die Approval-Card zeigt
Target und Command vollständig. Per-Tool-Konfiguration und globaler Override
("yolo") laufen unverändert über die bestehende Machinerie.

## Solution

### 1. Targets-Datei

Pfad: `path.join(getContinueGlobalPath(), "ssh-targets.yaml")`. Schema:

```yaml
targets:
  - name: harotabi # = Host-Alias in ~/.ssh/config (Pflicht, [A-Za-z0-9._-])
    description: > # Pflicht — Zweck/Einordnung für das Modell
      Omarchy-Laptop (ThinkPad X13 Gen1 AMD), Experimentier-/Urlaubsgerät,
      Home-Netz
    tags: [home, omarchy] # optional, nur Anzeige in der Description
```

Niemals Verbindungsdaten (host/user/key/port) und niemals Secrets in dieser
Datei — nur Referenz und Semantik.

### 2. Loader (`core/tools/sshTargets.ts`)

- `loadSshTargets(): { targets: SshTarget[]; error?: string }` — liest und
  parst mit `yaml` (bereits Core-Dependency), validiert das Schema. Fehlende
  Datei → `targets: []` (kein Fehler). Defekte Datei/Schema-Verletzung →
  `targets: []` plus `error` mit konkreter Angabe.
- `resolveSshConfigHost(name)`: führt einmal `ssh -G <name>` aus (lokal,
  kein Verbindungsaufbau), best-effort mit hartem Timeout (~3 s) — die
  Factory läuft bei jedem Config-Load; ein fehlender/hängender ssh-Client
  darf den Config-Load nie brechen (Fehler → Markierung „Auflösung
  unbekannt", keine Exception). Heuristik: weicht der effektive `hostname`
  vom Alias ab, existiert ein `Host`-Block mit `HostName`. Einträge ohne
  erkannten Host-Block bleiben gelistet, werden aber markiert („kein
  HostName in ssh-config — Aufruf schlägt fehl, sofern der Name nicht
  DNS-auflösbar ist"; Limitation: ein `Host`-Block ohne
  `HostName`-Direktive bleibt so markiert). Es gibt **keinen** eigenen
  ssh-config-Parser.

### 3. Tool-Definition (`core/tools/definitions/sshRunCommand.ts`)

Async Factory `sshRunCommandTool(): Promise<Tool>` (Präzedenz:
`requestRuleTool(params)` — async Factories sind in
`getConfigDependentToolDefinitions` etabliert). Lädt die Targets beim
Config-Load und baut Namen + Beschreibungen + Auflösungs-Markierungen in
`function.description` ein — das Modell sieht von sich aus, welche Maschinen
existieren und wofür sie da sind.

- Name: `BuiltInToolNames.SshRunCommand = "ssh_run_command"`.
- Parameter: `target` (required, Name aus der Targets-Datei — als `enum`
  im JSON-Schema, Stand des Config-Loads), `command` (required, Bash
  verbatim), `waitForCompletion` (optional, Default `true` — Semantik wie
  `run_terminal_command`).
- `defaultToolPolicy: "allowedWithPermission"`;
  `systemMessageDescription` analog zum Terminal-Tool.
- Die Description lehrt zusätzlich das Betriebsmodell:
  - nicht-interaktive Remote-Shell ohne Login-Profile (PATH-Falle: ggf.
    absolute Pfade),
  - `sudo -n` verwenden (passwordless konfiguriert oder lauter Fehler),
  - lange Läufe (> ~3 min) remote in ein Logfile verlagern
    (`nohup ... >/tmp/x.log 2>&1 &`) und per `tail`-Calls pollen statt
    Vordergrund zu warten,
  - jeder Call ist eine frische Verbindung (kein State zwischen Calls),
  - Cancel killt den lokalen ssh-Client; ohne PTY läuft ein bereits
    gestarteter Remote-Prozess ggf. weiter,
  - Trust Boundary: nur Home-Targets.

### 4. Implementation (`core/tools/implementations/sshRunCommand.ts`)

- **Pro Call frisch laden:** `loadSshTargets()` wird pro Ausführung
  aufgerufen — Target-Änderungen wirken sofort ausführbar, auch ohne
  Config-Reload (die Description aktualisiert sich erst beim nächsten
  Config-Load; bewusster Kompromiss).
- `target` muss in der Allowlist sein; sonst Tool-Result-Fehler mit den
  gültigen Namen (Stil der Did-you-mean-Meldungen aus
  tool-name-did-you-mean.md).
- Ausführung:
  `spawn("ssh.exe", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-T", target, command])`
  — ohne Shell, cwd neutral.
- stdout/stderr-Streaming via `extras.onPartialOutput`; ohne `onPartialOutput`
  (CLI/headless) Sammel-Modus wie beim Terminal-Tool.
- Cancellation: die Implementation hakt in
  `core/util/processTerminalStates.ts` ein (`markProcessAsRunning`/
  `updateProcessOutput`/`removeRunningProcess`/`isProcessBackgrounded`),
  exakt wie `runTerminalCommandImpl` — darüber funktioniert der
  GUI-Cancel-Button (`killTerminalProcess`). Cancel killt den lokalen
  ssh-Client; ohne PTY läuft ein Remote-Prozess ggf. weiter.
- Foreground-Timeout/Signal-Eskalation und Hintergrund-Semantik werden vom
  Terminal-Tool gespiegelt (5 min → SIGTERM → +5 s → SIGKILL;
  `waitForCompletion: false` = frühes Resolve mit Hintergrund-Hinweis).
  Geteilte Helper (`sanitizeTerminalOutput`, Timeout-Konstanten) werden aus
  `runTerminalCommand.ts` **exportiert und wiederverwendet**, nicht
  dupliziert.
- Exit-Code ≠ 0 → Fehler-Context-Item mit dem bereinigten Output.
- Fehlschläge sind laut und unverändert: fehlende/defekte Targets-Datei,
  unbekanntes Target, ssh-Fehler (Resolve, Auth, Timeout) gehen als
  Tool-Result-Fehler ans Modell. Kein Retry- oder Fallback-Zauber.

### 5. Registrierung & Reload-Semantik

- `builtIn.ts`: Enum-Eintrag. `definitions/index.ts`: Export.
  `tools/index.ts`: Aufnahme in `getConfigDependentToolDefinitions` —
  **immer** registriert, auch ohne Targets-Datei; die Description meldet
  dann den Leerstand samt erwartetem Pfad (ehrlicher Degraded-Modus).
  `callTool.ts`: Import + `case` in `callBuiltInTool`.
- GUI: ein `case BuiltInToolNames.SshRunCommand` in
  `gui/src/pages/gui/ToolCallDiv/FunctionSpecificToolCallDiv.tsx` rendert
  die bestehende `RunTerminalCommand`-Card mit dem Display-String
  `ssh <target> <command>` (reine Anzeige) — identische Terminal-Sicht
  wie beim Terminal-Tool. Policy-UI rendert generisch, keine weiteren
  GUI-Änderungen. CLI: erbt das Tool über die Core-Registrierung
  (Sammel-Modus).
- Reload: die Definition wird pro Config-Load gebaut (Description = Stand zu
  diesem Zeitpunkt); die Implementation liest die Datei pro Call neu.
  Geänderte Targets sind sofort aufrufbar, aktualisierte Beschreibungen nach
  dem nächsten Config-Reload.

## Implementation Checklist

- [x] `core/tools/builtIn.ts`: `SshRunCommand = "ssh_run_command"` in
      `BuiltInToolNames` ergänzen.
- [x] Neu `core/tools/sshTargets.ts`: Loader/Validator +
      `resolveSshConfigHost` gemäß §2; Kommentar referenziert diese Spec per
      Dateiname.
- [x] Neu `core/tools/definitions/sshRunCommand.ts`: async Factory gemäß §3;
      Export in `core/tools/definitions/index.ts`.
- [x] `core/tools/implementations/runTerminalCommand.ts`:
      `DEFAULT_TOOL_TIMEOUT_MS` und `getDecodedOutput` exportieren
      (`sanitizeTerminalOutput` ist bereits exportiert).
- [x] Neu `core/tools/implementations/sshRunCommand.ts`: Spawn-Implementation
      gemäß §4 inkl. processTerminalStates-Hook.
- [x] `core/tools/index.ts`: `sshRunCommandTool()` in
      `getConfigDependentToolDefinitions` registrieren.
- [x] `core/tools/callTool.ts`: Import +
      `case BuiltInToolNames.SshRunCommand` in `callBuiltInTool`.
- [x] `gui/src/pages/gui/ToolCallDiv/FunctionSpecificToolCallDiv.tsx`:
      `case BuiltInToolNames.SshRunCommand` gemäß §5.
