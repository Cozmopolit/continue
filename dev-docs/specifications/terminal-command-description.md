# Terminal Command Description

**Status: Implementiert**

## Problem / Motivation

Die GUI zeigt bei `run_terminal_command`-Calls den rohen Shell-Befehl im
Header. Agenten erzeugen oft verschachtelte, mehrzeilige Befehle
(`cd ... && sed ... && git show ...`), die im Header unlesbar sind.

Claude Code löst das mit einem `description`-Parameter im Tool-Schema, den
das Modell beim Call mitliefert — eine einzeilige Zusammenfassung, die
statt des Commands prominent angezeigt wird.

## Scope

- `core/tools/definitions/runTerminalCommand.ts`: optionales
  `description`-Feld im Parameter-Schema.
- `core/core.ts`: `displayValue` extrahiert `description` (Fallback
  `command`) für den Permission-Dialog.
- `gui/src/pages/gui/ToolCallDiv/FunctionSpecificToolCallDiv.tsx`:
  `description` an `RunTerminalCommand` durchreichen.
- `gui/src/pages/gui/ToolCallDiv/RunTerminalCommand.tsx`: `description`
  an `UnifiedTerminalCommand` durchreichen.
- `gui/src/components/UnifiedTerminal/UnifiedTerminal.tsx`: optionale
  `description`-Prop, als separate Zeile über dem Command gerendert.
- `systemMessageDescription.exampleArgs`: Beispiel um Description
  erweitern (Textmodus-Modelle).

## Nicht-Ziele

- Kein LLM-Pass zur nachträglichen Beschreibungs-Generierung.
- Kein Ersetzen des Commands im Header — die Description ist eine
  zusaetzliche Zeile (KISS), der Command bleibt sichtbar.
- Keine Aenderung an `evaluateToolCallPolicy` — der Security-Evaluator
  arbeitet weiterhin auf `command`, nicht auf der Description.
- Kein eigenes `description`-Feld fuer `ssh_run_command` — das Tool hat
  ein separates Schema und erbt nichts vom Terminal-Tool.

## Analysis

Die `UnifiedTerminalCommand`-Komponente hat bereits eine Toolbar-Zeile
oberhalb des Command-Bereichs. Die Description wird als weitere Zeile
zwischen Toolbar und Command eingefuegt (nur wenn vorhanden). Das
`Tool`-Interface erfordert keine Aenderung — `description` ist nur ein
zusaetzlicher Parameter im JSON-Schema, der als `parsedArgs.description`
durchfliesst.

## Solution

Optionaler Parameter `description` im Tool-Schema. Das Modell liefert
eine einzeilige Zusammenfassung. Die GUI rendert sie ueber dem Command
(zusaetzliche Zeile, nicht ersetzend). Der Permission-Dialog zeigt die
Description als `displayValue`, faellt aber auf `command` zurueck wenn
keine Description vorhanden ist.

## Implementation Checklist

- [x] `core/tools/definitions/runTerminalCommand.ts`: `description`-Feld
      im Schema, `exampleArgs` erweitert.
- [x] `core/core.ts`: `displayValue` extrahiert `description` mit
      Fallback auf `command`.
- [x] `gui/src/pages/gui/ToolCallDiv/FunctionSpecificToolCallDiv.tsx`:
      `description` an `RunTerminalCommand` durchreichen.
- [x] `gui/src/pages/gui/ToolCallDiv/RunTerminalCommand.tsx`:
      `description` an `UnifiedTerminalCommand` durchreichen.
- [x] `gui/src/components/UnifiedTerminal/UnifiedTerminal.tsx`:
      `description`-Prop + Rendering.
