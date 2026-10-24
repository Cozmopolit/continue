# SSH-Remote-Hosts konfigurieren (`ssh_run_command`)

Das Built-in-Tool `ssh_run_command` führt Bash-Befehle auf entfernten
Home-Maschinen aus — Command verbatim an die Remote-Shell, ohne lokale
Shell-Ebene. Design und Mechanik: [ssh-run-command-tool.md](../specifications/ssh-run-command-tool.md).

Hosts werden in **zwei strikt getrennten Dateien** konfiguriert:

## 1. `~/.ssh/config` — Verbindungswahrheit (kanonisch)

Verbindungsdaten leben ausschließlich hier, ein `Host`-Alias pro Ziel:

```
Host harotabi
  HostName 192.168.68.51
  User mint
  IdentityFile ~/.ssh/harotabi_key
```

Nebeneffekt: `ssh harotabi "cmd"` funktioniert damit auch interaktiv.

**Falle:** ein `Host`-Block _ohne_ `HostName`-Direktive (nur User/Key) wird
von der Auflösungs-Heuristik des Tools (`ssh -G`: effektiver hostname ==
Alias) als „kein HostName in ssh-config" markiert — der Block existiert,
wird aber nicht als solcher erkannt.

## 2. `~/.continue/ssh-targets.yaml` — Semantik + Allowlist

Nur Referenz und Beschreibung — **niemals** Verbindungsdaten oder Secrets:

```yaml
targets:
  - name: harotabi # = Host-Alias aus ~/.ssh/config ([A-Za-z0-9._-])
    description: > # Pflicht — landet in der Tool-Description des Modells
      Omarchy-Laptop (ThinkPad X13 Gen1 AMD), Experimentier-/Urlaubsgerät,
      Home-Netz
    tags: [home, omarchy] # optional, nur Anzeige
```

Die Description ist das Discoverability-Feature: das Modell sieht in der
Tool-Description, welche Maschinen existieren und wofür sie da sind.
Einträge ohne auflösbaren ssh-config-Eintrag bleiben gelistet, aber
markiert.

## Reload-Verhalten

- **Ausführung:** die Implementation liest die YAML bei **jedem Call** neu —
  neue/geänderte Targets sind sofort aufrufbar.
- **Description:** wird beim Config-Load gebaut — geänderte Beschreibungen
  sieht das Modell erst nach dem nächsten Config-Reload.
- Fehlende Datei → Tool bleibt registriert, Description meldet den
  Leerstand samt erwartetem Pfad. Defekte Datei → Description meldet den
  Fehler samt Pfad.

## Tool-Policy

Default `allowedWithPermission` — jeder Call wird in der GUI bestätigt; die
Approval-Card zeigt Target und vollständiges Command. Hochschalten auf
`allowedWithoutPermission` per Tool-Policies-UI oder global per Yolo-Mode.

## Betriebsmodell und Fallen

- Ausführung:
  `ssh -o BatchMode=yes -o ConnectTimeout=10 -T <alias> <command>` —
  kein PTY, kein Passwort-Prompt (BatchMode), Verbindungs-Timeout 10 s.
- Nicht-interaktive Remote-Shell **ohne Login-Profile** → PATH-Falle, im
  Zweifel absolute Pfade.
- `sudo -n` verwenden (passwordless sudo vorausgesetzt — sonst lauter
  Fehler statt Hängen).
- Lange Läufe (> ~3 min): remote detached ins Logfile
  (`nohup ... >/tmp/x.log 2>&1 &`) und per `tail` pollen — nicht im
  Vordergrund warten (Foreground-Timeout 5 min, dann SIGTERM → SIGKILL).
- Cancel killt nur den lokalen ssh-Client; ohne PTY läuft ein gestarteter
  Remote-Prozess ggf. weiter.
- Trust Boundary: nur Home-Targets, keine Firmen-Hosts.

## Fehlerbilder

| Fehler                                                         | Ursache                                                                                     |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `Unknown SSH target "<name>". Available targets: ...`          | `name` fehlt in `ssh-targets.yaml` (oder Datei defekt — Fehlermeldung nennt dann den Grund) |
| Markierung „no HostName in ssh config" in der Tool-Description | `Host`-Block ohne `HostName`, oder Name nur DNS-auflösbar                                   |
| `ssh: Could not resolve hostname` zur Laufzeit                 | Alias fehlt in `~/.ssh/config` und ist nicht DNS-auflösbar                                  |
| `Permission denied (publickey)`                                | Key/Agent prüfen — BatchMode verhindert Passwort-Nachfrage, der Fehler kommt sofort         |
