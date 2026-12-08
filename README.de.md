<p align="center"><img src="docs/assets/brand/mirabase-banner-dark.webp" alt="Mirabase" width="600"></p>

<p align="center">
  <a href="https://github.com/mirabase/mirabase/actions/workflows/ci.yml"><img src="https://github.com/mirabase/mirabase/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/mirabase/mirabase/discussions"><img src="https://img.shields.io/github/discussions/mirabase/mirabase" alt="Discussions"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue.svg" alt="License: Apache-2.0"></a>
  <a href="https://discord.gg/6ABG3vbdn5"><img src="https://img.shields.io/badge/chat-Discord-5865F2.svg" alt="Discord"></a>
</p>

<p align="center"><a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.es.md">Español</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.de.md">Deutsch</a> · <a href="README.fr.md">Français</a></p>

**Mirabase ist die quelloffene Agentic Dropbox: eine einzige Engine, die KI-Agenten ein Dateisystem, eine Wissensbasis und ein Langzeitgedächtnis gibt** – statt eines Erinnerungsdienstes, eines Dateispeichers und einer RAG-Pipeline, die man selbst verdrahten muss. Agenten schreiben Dateien und Gespräche über REST oder MCP. Mirabase versioniert jeden Schreibvorgang, indiziert ihn für die Suche und extrahiert Erinnerungen; jede verweist auf die Dateiversion und den Satz, aus dem sie stammt, und folgt der Datei, wenn sie sich ändert ([Vergleich](https://mirabase.io/compare)).

<img alt="Film: launch.md wird in Version 1 geschrieben und ist sofort durchsuchbar; Fakten und Erinnerungen werden extrahiert, jeweils mit Verweis auf Version 1. Wird Freitag in Montag geändert, wandert die unveränderte Erinnerung auf Version 2 und die zum Freitag wird ersetzt, sodass die Antwort auf die Frage, wann wir ausliefern, Montag lautet, mit Verweis auf launch.md in Version 2." src="docs/assets/films/05-files-to-memory.gif" width="820">

Im Film wird `launch.md` in Version 1 geschrieben und ist sofort durchsuchbar, und die daraus extrahierten Fakten und Erinnerungen verweisen auf Version 1. Wird "Friday" in "Monday" geändert, wandert die unveränderte Erinnerung auf Version 2 und die Erinnerung mit "Friday" wird ersetzt. Die Antwort auf "When do we ship?" lautet daher "Monday", mit Verweis auf `launch.md` in Version 2.

Ein Aufruf des Kontext-Compilers liefert innerhalb eines Token-Budgets, was eine Aufgabe braucht: in einem LoCoMo-Test 82% weniger Eingabe-Tokens als bei der Übergabe der gesamten Konversation, bei 96% der Genauigkeit ([Benchmarks](#benchmarks)). Mirabase läuft auf deiner eigenen Infrastruktur oder gehostet als [Mirabase Cloud](https://mirabase.io/?utm_source=github&utm_medium=readme&utm_campaign=oss) und ist für Agenten gedacht, die Arbeitsdateien behalten und sich über Sitzungen hinweg an Entscheidungen erinnern.

| Du willst | Starte mit |
| --- | --- |
| Claude Code oder Codex ein Gedächtnis über Sitzungen hinweg geben | [mirabase/skills](https://github.com/mirabase/skills): ein Claude-Code-Plugin, mit einem `AGENTS.md`-Abschnitt für Codex |
| Einen Agenten auf der API aufbauen | [Schnellstart](#schnellstart), dann [Im Code verwenden](#im-code-verwenden) |
| Mirabase nutzen, ohne einen Server zu betreiben | [Mirabase Cloud](https://mirabase.io/?utm_source=github&utm_medium=readme&utm_campaign=oss), die gehostete Version: mit GitHub auf [console.mirabase.io](https://console.mirabase.io) anmelden und einen API-Schlüssel erstellen |
| Mirabase auf eigener Infrastruktur betreiben | [Self-Hosting](docs/self-hosting.md) |
| Von Mem0, Zep oder Letta umziehen | [@mirabase/migrate](integrations/migrate/) (frühes Stadium), das JSON importiert, das du aus diesen Diensten exportiert oder gespeichert hast |
| Zwischen Mirabase Cloud und dem eigenen Server umziehen | Dateien ziehen mit Export und Import eines Space um (zwischen beiden noch nicht Ende-zu-Ende getestet), Erinnerungen und Versionsverlauf nicht ([was umzieht](docs/editions.md#moving-data-between-deployments)) |

> [!NOTE]
> Vorabversion: 0.11.0 ist noch nicht veröffentlicht, deshalb baut der Schnellstart die Engine aus diesem Checkout (einmalig etwa 6 bis 15 Minuten, je nach Rechner), und die API kann sich noch ändern. Die gehostete Version, [Mirabase Cloud](#mirabase-cloud), braucht keinen Build. Siehe [Was noch fehlt](#was-noch-fehlt).

[Schnellstart](#schnellstart) · [Agent verbinden](#agent-verbinden) · [Funktionsweise](#funktionsweise) · [Benchmarks](#benchmarks) · [Dokumentation](docs/README.md) · [Self-Hosting](docs/self-hosting.md) · [Mirabase Cloud](#mirabase-cloud) · [Roadmap](ROADMAP.md)

## Funktionsweise

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/layers-dark.svg">
  <img alt="Die vier Schichten eines Space: Ein Agent schreibt Dateien und Gespräche; sie werden als versionierte Dateien gespeichert, zu Wissen geparst und indiziert und in Erinnerungen überführt, die auf eine Dateiversion und einen Satz verweisen; der Kontext-Compiler greift auf alle drei zurück und liefert pro Aufgabe ein belegtes Kontextpaket innerhalb eines Token-Budgets." src="docs/assets/layers-light.svg" width="680">
</picture>

Ein Space enthält vier Schichten über denselben Daten, die jeweils aufeinander aufbauen. Zu jeder der folgenden Schichten gibt es einen 18 Sekunden langen Film (auf Englisch); der Film am Anfang dieser Seite zeigt, was passiert, wenn eine Datei bearbeitet wird.

### 1. Versionierte Dateien

Agenten schreiben Dateien über den Pfad. Jede Änderung erzeugt eine unveränderliche Version, und ein Space hat außerdem Branches und einen Papierkorb. Im Film teilen sich drei Agenten einen Space, jeder mit eigenem Schlüssel und eigener Rolle. Der Coding-Agent schreibt Code direkt, die Planänderung des Recherche-Agenten wartet auf Freigabe, jede Änderung landet im Change Feed, und eine Datei kehrt zu einer früheren Version zurück.

<img alt="Film: Drei Agenten teilen sich einen Space, jeder mit eigenem Schlüssel und eigener Rolle. Der Coding-Agent schreibt Code direkt, die Planänderung des Recherche-Agenten wartet auf Freigabe, jede Änderung landet im Change Feed, und eine Datei wird auf eine frühere Version zurückgesetzt." src="docs/assets/films/01-file-system.gif" width="820">

### 2. Extrahiertes Wissen

Jede Version wird geparst, in Chunks zerlegt und für Volltext- und Vektorsuche indiziert, einschließlich Tabellen. Im Film ordnet die optionale Wissenskarte (standardmäßig ausgeschaltet) die Fakten eines Space nach Themen, verknüpft Dateien, die dieselben Personen und Unternehmen nennen, markiert eine doppelte Datei und einen abgelösten Vertrag und summiert eine Tabellenspalte ohne Modell.

<img alt="Film: Die optionale Wissenskarte ordnet die Fakten eines Space nach Themen, verknüpft Dateien, die dieselben Personen und Unternehmen nennen, markiert ein Duplikat und einen abgelösten Vertrag, summiert eine Tabellenspalte ohne Modell und liefert einen Fakt, der launch.md in Version 2 zitiert." src="docs/assets/films/02-knowledge-base.gif" width="820">

### 3. Erinnerungen mit Herkunft

Fakten aus Dateien und Gesprächen werden zu Erinnerungen, jeweils mit Verweis auf eine Dateiversion und einen Satz. Im Film werden Chatzeilen zu Erinnerungen, die ihre Quelle zitieren. Nach einem Umzug von Berlin nach Lissabon bleibt die Berlin-Erinnerung in der Historie, und Lesezugriffe liefern Lissabon; das Vergessen einer Telefonnummer blendet sie widerrufbar aus; eine neue Sitzung nutzt die gespeicherten Vorlieben.

<img alt="Film: Chatzeilen werden zu Erinnerungen, die ihre Quelle zitieren. Nach einem Umzug von Berlin nach Lissabon bleibt die Berlin-Erinnerung in der Historie, und Lesezugriffe liefern Lissabon; die Bitte, eine Telefonnummer zu vergessen, blendet sie widerrufbar aus; eine neue Sitzung nutzt die gespeicherten Vorlieben." src="docs/assets/films/03-memory.gif" width="820">

### 4. Kontext-Compiler

Ein einziger Aufruf liefert für eine Aufgabe ein belegtes Paket aus allen drei Schichten, erneut gegen die Zugriffsrechte des Aufrufers geprüft und auf ein Token-Budget zugeschnitten. Im Film hat eine Aufgabe mehr Kontext als ihr Budget von 4.000 Tokens, und `POST /v2/retrieval/context` stellt innerhalb dieses Budgets ein Paket zusammen. Bei LoCoMo, mit Claude Haiku als antwortendem Modell, umfasste der vollständige Antwort-Prompt (Anweisungen, Frage und Paket) 5.510 Eingabe-Tokens pro Frage statt 31.299 mit der gesamten Konversation, bei 82,92% Genauigkeit gegenüber 86,10% ([Benchmarks](#benchmarks)).

<img alt="Film: Eine Aufgabe hat mehr Kontext als ihr Budget von 4.000 Tokens, und POST /v2/retrieval/context stellt innerhalb dieses Budgets ein belegtes Kontextpaket zusammen. Bei LoCoMo, mit Claude Haiku als antwortendem Modell: 5.510 Eingabe-Tokens pro Frage statt 31.299 für die gesamte Konversation, bei 82,92% Genauigkeit gegenüber 86,10%." src="docs/assets/films/04-context-compiler.gif" width="820">

### Warum Dateien den Kern bilden

Mirabase behandelt die Quelldateien als einzige verbindliche Grundlage und leitet daraus Versionen, Suchpassagen und Erinnerungen ab. Änderst du in einer Richtliniendatei 14 Tage auf 30 Tage, wandern Erinnerungen mit unverändertem Quellensatz sofort auf die neue Version. Erinnerungen zu geändertem Text werden neu extrahiert und in einer einzigen Transaktion ersetzt (oder standardmäßig nach einer Übergangsfrist von 6 Stunden ausgemustert, falls keine Aktualisierung eintrifft). Das Löschen einer Datei blendet ihre Erinnerungen aus, das Wiederherstellen bringt sie zurück, und das endgültige Löschen entfernt sie, sofern keine andere Quelle sie noch belegt.

## Warum Mirabase

- **Gedächtnis, Dateisystem und Wissensbasis in einer Engine.** Agenten legen Arbeitsdateien, durchsuchbares Wissen und Langzeitgedächtnis in einem Speicher hinter einer API (REST und MCP) ab, statt einen Memory-Dienst, einen Dateispeicher und eine RAG-Pipeline zusammenzustecken.
- **Dateien mit Historie.** Agenten schreiben Dateien über den Pfad; jede Änderung erzeugt eine unveränderliche Version, die sich auflisten, vergleichen und zurücksetzen lässt – zusammen mit Branches, Snapshots und einem Papierkorb. Mirabase parst Text, Markdown, PDF, Office-Dokumente und Webseiten sowie Bilder und Audio, wenn du OCR und Transkription konfigurierst.
- **Erinnerungen mit Quellenangabe.** Aus Dateien und Gesprächen extrahierte Erinnerungen verweisen auf die belegende Dateiversion und den zugehörigen Satz; Erinnerungen lassen sich auch direkt speichern. Für Extraktion und Antworten wird ein Modell-Endpunkt benötigt, den du selbst wählst; es wird nichts für dich ausgewählt.
- **Erinnerungen, die Bearbeitungen folgen.** Ändert sich eine Datei, wandern Erinnerungen, die an unveränderte Sätze gebunden sind, sofort auf die neue Version, während Hintergrundjobs jene aus geändertem Text ersetzen. Ändert sich ein Fakt ("nach Berlin gezogen" nach "lebt in Paris"), bleibt die alte Erinnerung mit `replaced_by` in der Historie erhalten, und Lesezugriffe liefern zuerst den aktuellen Wert.
- **Ein Kontext-Compiler, der Token-Kosten senkt.** Ein Aufruf des Kontext-Compilers, `POST /v2/retrieval/context`, stellt Passagen, Erinnerungen und Dateien für eine Aufgabe passend zu deinem Token-Budget zusammen. In einem LoCoMo-Test wurden damit 82% weniger Eingabe-Tokens benötigt als bei der Übergabe der gesamten Konversation, während 96% der Genauigkeit erhalten blieben ([Benchmarks](#benchmarks)).
- **Antworten mit Enthaltung, widerrufbares Vergessen.** `POST /v2/retrieval/answer` verweist auf Dateiversionen und liefert `status: "abstained"`, wenn keine gespeicherten Inhalte eine Antwort belegen. Das Vergessen einer Erinnerung blendet sie sofort aus, und sie lässt sich standardmäßig innerhalb von 30 Tagen wiederherstellen; das Löschen ist endgültig.
- **Offen, modular und leicht erweiterbar.** Apache-2.0. Modelle, Embeddings, Reranker, OCR und Transkription liegen hinter typisierten Ports: Nutze einen beliebigen OpenAI-kompatiblen Endpunkt oder Ollama, oder ergänze ein Plugin. Die Dense-Suche läuft in Qdrant oder bei kleinen Deployments in PostgreSQL; Dateien liegen in S3-kompatiblem Speicher oder auf einer lokalen Platte; und SDKs, CLI und Framework-Integrationen sind in diesem Repository. Siehe [Mirabase erweitern](docs/architecture.md#extending-mirabase).

## Schnellstart

Du möchtest es nicht selbst betreiben? [Mirabase Cloud](https://mirabase.io/?utm_source=github&utm_medium=readme&utm_campaign=oss) stellt dieselbe Engine und API als gehosteten Dienst bereit.

Voraussetzungen:

- Git
- Docker Engine 20.10 oder neuer mit Compose 2.24 oder neuer (Docker Desktop, OrbStack oder Colima unter macOS; `docker-ce` mit `docker-compose-plugin` unter Linux), mit 6 GiB Arbeitsspeicher und 12 GB freiem Speicherplatz
- Eine Bash-kompatible Shell (unter Windows WSL 2 mit Integration von Docker Desktop; das Repository innerhalb von WSL mit dessen eigenem `git` klonen: [Was du brauchst](docs/self-hosting.md#what-you-need); ungetestet). Ohne WSL läuft der Starter aus PowerShell, aber die Zeilen mit `git clone`, `eval` und `curl` unten sind Bash: [Windows ohne WSL](docs/configuration.md#windows-without-wsl) sagt, was du stattdessen ausführst
- `curl` sowie `jq` für die Schlüsselbefehle in [docs/mcp.md](docs/mcp.md)
- Zum Ausführen sind kein Modell-API-Schlüssel und keine lokale Node.js-Installation nötig: Der Starter läuft in Docker mit einem kleinen lokalen Embedding-Modell, sodass Dateien, Versionen und Suche sofort funktionieren. Antworten und das Extrahieren von Erinnerungen brauchen ein Sprachmodell, das du selbst wählst (siehe den Hinweis unten; die Beispiele unter [Im Code verwenden](#im-code-verwenden) brauchen Node.js 24 mit pnpm, Python oder Go). Die vollständige Liste steht unter [Was du brauchst](docs/self-hosting.md#what-you-need); `./scripts/self-host.sh doctor --starter` prüft sie

Da noch kein Engine-Image veröffentlicht ist, baut der erste Start `mirabase-engine:local` aus diesem Checkout. Das dauert etwa 6 bis 15 Minuten, je nach Rechner und Netzwerk (spätere Starts verwenden das Image weiter; nach einem Update des Checkouts `--build` anhängen). Dabei wird einmalig auch ein kleines Embedding-Modell geladen (610 MiB), sodass die Suche ohne Schlüssel nach Bedeutung sortiert. Drei Befehle starten Engine und Datenbank und laden API-URL und Schlüssel in deine Shell:

```bash
git clone https://github.com/mirabase/mirabase.git && cd mirabase
docker compose -f compose.quickstart.yml up -d --wait
eval "$(docker compose -f compose.quickstart.yml exec -T engine node dist/starter/main.js env)"
```

Ab dem ersten Release ersetzt [`scripts/install.sh`](scripts/install.sh) Klonen und Start durch einen einzigen Befehl, `curl -fsSL https://raw.githubusercontent.com/mirabase/mirabase/main/scripts/install.sh | sh`: Das Skript lädt das neueste Release nach `./mirabase` herunter, verwendet das veröffentlichte Engine-Image, startet den Starter, fragt, welches Modell verwendet werden soll, wenn es einen Anbieter-Schlüssel oder Ollama findet (und wählt sonst keines), und gibt die `eval`- und Demo-Zeilen für die nächsten Schritte aus. Es braucht Docker, `curl` und `tar` und verwendet kein `sudo`.

> [!IMPORTANT]
> **Es wird kein Sprachmodell für dich ausgewählt.** Der Starter speichert und versioniert Dateien und durchsucht sie mit seinem kleinen lokalen Embedding-Modell nach Bedeutung; Antworten liefern `503 answer_not_configured`, und es werden keine Erinnerungen extrahiert, bis du ein Modell wählst. Exportiere einen Anbieter-Schlüssel (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, …) oder starte Ollama und führe dann `./scripts/setup-models.sh` aus: Es listet auf, was es gefunden hat, fragt, welches Modell verwendet werden soll, schreibt `.env`, startet die Engine neu und prüft jedes Modell mit einem echten Aufruf ([Konfiguration](docs/configuration.md#models)). Um den gesamten Ablauf ohne Modell zu sehen, bindet `./scripts/setup-models.sh --provider stand-in` einen Platzhalter an, der Sätze als Zitat zurückgibt. Er ist kein Sprachmodell: Verwende ihn für die Demo und die Beispiele, nicht für deine eigenen Dateien.

Starte die Demo, um Schreibvorgang, Bearbeitung, Diff und eine Suche zu sehen; mit einem Modell folgen extrahierte Erinnerungen und eine belegte Antwort:

```bash
docker compose -f compose.quickstart.yml exec engine node dist/starter/main.js demo
```

```text
1. Write /demo/launch.md
   version ver_9b70…
2. Edit "on Friday" to "on Monday" with If-Match: "ver_9b70…"
   version ver_b1d0…
3. History of /demo/launch.md: 2 versions in total, newest first: ver_b1d0…, ver_9b70…
   -We ship the Quokka release on Friday.
   +We ship the Quokka release on Monday.
4. Search: When do we ship the Quokka release?
   /demo/launch.md @ ver_b1d0… (the edited version)
   "We ship the Quokka release on Monday."
5. Memories extracted from the file
   skipped: no language model is connected, so nothing extracts memories. Connect one (a provider key in your
   shell, or Ollama on this machine): ./scripts/setup-models.sh
6. Answer: When do we ship the Quokka release?
   skipped: no language model is connected (the API answers 503 answer_not_configured). The same command
   connects one.
```

Schritt 4 findet den bearbeiteten Satz und verweist auf die neue Version (`ver_b1d0…`). Nach `./scripts/setup-models.sh` listet Schritt 5 die aus dieser Version extrahierten Erinnerungen auf, jede mit dem Satz, aus dem sie stammt, und Schritt 6 verweist in seiner Antwort auf dieselbe Version.

<img alt="Terminal-Aufzeichnung: Die Demo schreibt eine Datei, bearbeitet sie mit If-Match, zeigt beide Versionen, listet die aus der bearbeiteten Version extrahierten Erinnerungen auf und beantwortet eine Frage mit Verweis auf diese Version." src="docs/assets/demo.gif" width="820">

<sub>Die Demo ändert in einer Datei "Friday" zu "Monday"; die extrahierten Erinnerungen und die Antwort verweisen alle auf die bearbeitete Version. Aufgezeichnet mit <code>docs/assets/record-demo.sh</code> auf dem Starter mit dem Platzhalter als gewähltem Modell (<code>./scripts/setup-models.sh --provider stand-in</code>), in doppelter Geschwindigkeit.</sub>

Um die REST-API direkt auszuprobieren, schreibe eine Datei und suche danach:

```bash
curl -fsS -X PUT "$MIRABASE_API_URL/v2/spaces/default/files?path=/notes/plan.md" \
  -H "Authorization: Bearer $MIRABASE_API_KEY" -H "Content-Type: text/markdown" \
  --data-binary 'We ship on Friday. Tina owns the launch.'

curl -fsS -X POST "$MIRABASE_API_URL/v2/retrieval/search" \
  -H "Authorization: Bearer $MIRABASE_API_KEY" -H "Content-Type: application/json" \
  -d '{"query": "who owns the launch"}'

curl -fsS -X POST "$MIRABASE_API_URL/v2/retrieval/context" \
  -H "Authorization: Bearer $MIRABASE_API_KEY" -H "Content-Type: application/json" \
  -d '{"task": "when do we ship, and who owns the launch?", "budget_tokens": 2000}'
```

Die Suchantwort liefert `/notes/plan.md` zusammen mit der `version_id` des Schreibvorgangs. Der letzte Aufruf ist der Context-Compiler: Er nimmt `task` (die Suche nimmt `query`) und liefert ein Paket für diese Aufgabe innerhalb von `budget_tokens`, mit `rendered.text` zum direkten Einfügen in einen Prompt und `items`, die Datei und Version zitieren. Schlägt ein Befehl fehl, zeigt `docker compose -f compose.quickstart.yml logs engine` die Ursache. Bricht `up` mit `port is already allocated` ab, belegt ein anderes Programm Port 4010: Trage `MIRABASE_PORT=4020` in eine `.env`-Datei neben `compose.quickstart.yml` ein und führe `up` erneut aus. Nach einer Änderung von `MIRABASE_PORT` führe die `eval`-Zeile erneut aus: Sie gibt die Adresse mit dem neuen Port aus.

Dateien, die gespeichert wurden, bevor ein Modell angebunden war, haben noch keine Erinnerungen (und Dateien, die der Platzhalter verarbeitet hat, behalten dessen kopierte Sätze). Wenn `./scripts/setup-models.sh` ein echtes Modell anbindet, nennt es die Zahl dieser Dateien und bietet an, ihre Erinnerungen zu extrahieren (`docker compose -f compose.quickstart.yml exec engine node dist/starter/main.js redistill`: ein Modellaufruf pro Datei, im Hintergrund). Das DashScope-Preset ruft nur die Region Singapur (international) auf, und ein Schlüssel aus der Region Festlandchina (Peking) bekommt dort `401`: Die Einrichtung für einen solchen Schlüssel steht in der [Konfiguration](docs/configuration.md#dashscope-keys-from-mainland-china). Mit `docker compose -f compose.quickstart.yml down` stoppst du den Starter (mit `-v` werden auch Daten und Schlüssel gelöscht).

Der Starter ist zum Ausprobieren gedacht, nicht für echte Daten: Die Datenbankpasswörter sind fest vorgegeben und er spricht unverschlüsseltes HTTP, lass ihn also auf `127.0.0.1`; für echte Daten nimm den [Stack für einen Rechner](docs/self-hosting.md#docker-compose-one-machine). `MIRABASE_API_KEY` aus dem `env`-Befehl ist der Root-Schlüssel: Starte aus dieser Shell keine Coding-Agenten und gib jedem Agenten einen eigenen Schlüssel ([docs/mcp.md](docs/mcp.md#give-the-agent-its-own-key)).

## Im Code verwenden

Bis zur Veröffentlichung von 0.11.0 installieren `npm install @mirabase/sdk` und `pip install mirabase` die Version 0.4.0, die älter als dieser Code ist; installiere die SDKs stattdessen aus diesem Checkout ([docs/sdks.md](docs/sdks.md)). Der Client liest URL und Schlüssel des Starters, die der `env`-Befehl oben geladen hat, automatisch.

**TypeScript**

```ts
import { Mirabase } from "@mirabase/sdk";

const mb = new Mirabase(); // reads MIRABASE_API_URL and MIRABASE_API_KEY

await mb.files.write(
  "/notes/plan.md",
  "# Plan\n\nWe ship on Friday. Tina owns the launch.\n",
  { waitSeconds: 10 },
);
const pack = await mb.context("when do we ship, and who owns it?", {
  budget_tokens: 2000,
  render: "compact",
});
console.log(pack.rendered?.text); // passages and memories, within 2,000 tokens
```

**Python**

```python
from mirabase import Mirabase

mb = Mirabase()  # reads MIRABASE_API_URL and MIRABASE_API_KEY

mb.files.write(
    "/notes/plan.md",
    "# Plan\n\nWe ship on Friday. Tina owns the launch.\n",
    wait_seconds=10,
)
pack = mb.context(
    "when do we ship, and who owns it?",
    budget_tokens=2000,
    render="compact",
)
print(pack["rendered"]["text"])  # passages and memories, within 2,000 tokens
```

## Agent verbinden

Die Engine stellt unter `$MIRABASE_API_URL/mcp` einen MCP-Endpunkt bereit. Gib jedem Agenten einen eigenen Schlüssel, der auf die benötigten Spaces und Ordner beschränkt ist ([docs/mcp.md](docs/mcp.md#give-the-agent-its-own-key)). Hinterlege niemals den Root-Schlüssel in einem dauerhaft laufenden Client; er besitzt volle Mandantenrechte, einschließlich der Ausstellung neuer Schlüssel. Mit dem Schlüssel des Agenten in `AGENT_KEY` fügst du den Server zu deinem Client hinzu:

**Claude Code**

```bash
claude mcp add --transport http mirabase "$MIRABASE_API_URL/mcp" \
  --header "Authorization: Bearer $AGENT_KEY"
```

**Codex** speichert den Namen der Umgebungsvariablen, nicht den Schlüssel; exportiere `AGENT_KEY` daher in der Shell, in der du Codex startest:

```bash
codex mcp add mirabase --url "$MIRABASE_API_URL/mcp" --bearer-token-env-var AGENT_KEY
```

`/mcp?toolsets=core,memory` listet nur die Core- und Memory-Tools auf und reduziert damit die Tool-Definitionen, die ein Agent pro Verbindung lädt, um etwa 40% ([Benchmarks](docs/benchmarks.md#mcp-tool-definition-tokens)). [docs/mcp.md](docs/mcp.md#connect-a-client) beschreibt die Schritte für Cursor, Claude Desktop und weitere Clients, was für jeden Client installiert sein muss, und das Plugin für Claude Code, das Gespräche speichert (verwende das Plugin anstelle der obigen Zeile mit `claude mcp add`, nicht zusätzlich dazu). Weder eine selbst gehostete Engine noch Mirabase Cloud bietet bisher die Anmeldung per OAuth für MCP-Clients an, daher verbinden sich Clients mit einem API-Schlüssel im `Authorization`-Header: claude.ai kann das, ein Client, der nur die Anmeldung per OAuth anbietet, etwa ChatGPT, kann sich noch nicht verbinden ([gehostete Chat-Apps](docs/mcp.md#hosted-chat-apps)).

<details><summary>Von Claude Code oder Codex einrichten lassen</summary>

Öffne Claude Code oder Codex in einem leeren Verzeichnis und füge diesen Prompt ein:

```text
Klone https://github.com/mirabase/mirabase, wechsle in das neue Verzeichnis mirabase und
lies AGENTS.md. Richte Mirabase auf diesem Rechner so ein, wie im Abschnitt
"If you were asked to set Mirabase up for someone" beschrieben: Prüfe die Voraussetzungen,
starte den Starter-Stack mit Docker Compose, lade API-URL und Schlüssel und führe die Demo
aus.
Frage mich danach, welchen MCP-Client ich verwende und ob der Agent nur lesen oder auch
schreiben darf. Erstelle gemäß docs/mcp.md einen eigenen API-Schlüssel mit diesem Zugriff,
verbinde den Client damit mit dem lokalen MCP-Server und prüfe anschließend, ob der Client
den Server auflistet. Schreibe niemals den Root-Schlüssel in eine Client-Konfiguration und
gib Schlüssel nicht vollständig aus.
Erkläre jeden Schritt; wenn ein Befehl fehlschlägt, halte an und erkläre, warum.
```

</details>

## Unter der Haube

- **Ein Engine-Prozess mit Rollen.** Eine einzige Node.js-Engine (`apps/mirabase-engine`) bedient `/v2`, `/mcp` und Hintergrundjobs. `MIRABASE_ROLE` wählt `ingest`, `retriever`, `worker` oder alle drei, wenn nichts gesetzt ist.
- **PostgreSQL für Zustand und Jobs.** PostgreSQL speichert Dateien, Versionen, Chunks, Erinnerungen und die Job-Warteschlange, mit Row-Level Security zwischen Mandanten und ohne separaten Message-Broker.
- **Originale und Vektoren.** Originaldateien liegen in einem Objektspeicher oder einem lokalen Verzeichnis. Dense-Vektoren liegen in einem Vektorindex oder, im Starter, in PostgreSQL.
- **Modelle als HTTP-Endpunkte.** Embedding-, Reranking- und Chat-Modelle sind optionale HTTP-Endpunkte.
- **Prüfung vor der Rückgabe.** Vor der Ausgabe werden Suchkandidaten in PostgreSQL erneut auf Zugriffsrechte des Aufrufers und die aktuelle Version geprüft.

Informationen zum Lebenszyklus einer Erinnerung vom Schreiben bis zum Vergessen, zum Anfragepfad, zur Repository-Struktur und zu Erweiterungen findest du in [docs/architecture.md](docs/architecture.md) (oder in [AGENTS.md](AGENTS.md) für Coding-Agenten).

## Benchmarks

LoCoMo, 1.540 Fragen:

| System | Genauigkeit |
| --- | --- |
| Mirabase (ältere v1-API, selbst ausgeführt) | 82,21% |
| MemOS | 80,76% |
| Mem0 | 64,20% |

Alle drei Systeme liefen im selben Evaluations-Framework (EverOS) mit demselben Antwortmodell, gpt-4.1-mini, und wurden von gpt-4o-mini bewertet (bei MemOS und Mem0 gemittelt mit zwei weiteren Bewertungsmodellen). Einstellungen und Einschränkungen: [docs/benchmarks.md](docs/benchmarks.md).

### Eingabe-Tokens

Im Vergleich zur Übergabe der gesamten Konversation an das Modell verwendet Mirabase 82% weniger Eingabe-Tokens und behält 96% der Genauigkeit bei (LoCoMo, Claude Haiku antwortet).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/token-chart-dark.svg">
  <img alt="Balkendiagramm der Eingabe-Tokens pro Frage bei LoCoMo, Claude Haiku antwortet: gesamte Konversation im Prompt, 31.299 Tokens bei 86,10% Genauigkeit; Mirabase-Kontext (Deep-Stufe, 4.000-Token-Budget), 5.510 Tokens bei 82,92% Genauigkeit." src="docs/assets/token-chart-light.svg" width="820">
</picture>

| Konfiguration (LoCoMo, Claude Haiku antwortet) | Genauigkeit | Eingabe-Tokens pro Frage |
| --- | --- | --- |
| Gesamte Konversation im Prompt | 86,10% | 31.299 |
| Mirabase-Kontext (Deep-Stufe, 4.000-Token-Budget) | 82,92% | 5.510 |

Die Eingabe-Tokens umfassen den vollständigen Antwort-Prompt: Anweisungen, Frage und Kontext. Der Token-Vergleich lief auf der `/v2`-API dieses Repositorys (2026-12-02); die erste Tabelle (1.540 Fragen) lief auf der älteren v1-API. LoCoMo hat keinen Held-out-Split, und der Harness sowie die Ausgaben pro Frage befinden sich noch nicht in diesem Repository ([Einstellungen und Einschränkungen](docs/benchmarks.md)).

## Deployment

Alle vier Varianten nutzen dasselbe Image und dieselben Migrationen; sie unterscheiden sich bei Treibern und Replikatzahlen. Auf einem einzelnen Rechner richtet `./scripts/self-host.sh up` den vollständigen Stack mit Docker Compose in einem Befehl ein und startet ihn. Bis zur Veröffentlichung von 0.11.0 gibt es kein fertiges Image. Für Kubernetes und AWS muss das Image daher [aus diesem Checkout gebaut](docs/self-hosting.md#build-the-image) und in eine erreichbare Registry gepusht werden.

| | Starter | Ein Rechner | Kubernetes | AWS |
|---|---|---|---|---|
| Geeignet für | Ausprobieren und Entwicklung; nicht für echte Daten | Kleines Team, internes Tool | Unternehmen mit Plattform-Team | Team mit eigenem Cloud-Konto |
| Betrieb | Engine, Datenbank und ein kleines Embedding-Modell; Originale auf lokalem Volume; Suche in der Datenbank | Engine, Datenbank, Vektorindex, Objektspeicher, optionaler TLS-Proxy | API- und Worker-Replikate; eigene verwaltete Datenbank und eigener Speicher | Fargate-Dienste, verwaltete Datenbank, Objektspeicher, Load Balancer |
| Start | [Drei Befehle](#schnellstart) | [`./scripts/self-host.sh up`](docs/self-hosting.md#docker-compose-one-machine) (oder schrittweise: `init`, `docker compose up -d --wait`, dann `docker compose run --rm -T bootstrap`) | [Zwei Secrets, dann `helm install`](docs/self-hosting.md#kubernetes) | [Stack bereitstellen, dann drei einmalige Schritte](docs/self-hosting.md#aws) |
| Modelle | Ein kleines lokales Embedding-Modell; das Antwortmodell wählen Sie mit `./scripts/setup-models.sh` | Ein kleines lokales Embedding-Modell; ein Chat-Modell fügen Sie mit `./scripts/self-host.sh models` hinzu | Endpunkte, die Sie in `config` angeben; bis dahin Suche nach gemeinsamen Wörtern | Endpunkte, die Sie als Stack-Parameter angeben; bis dahin Suche nach gemeinsamen Wörtern |
| Grenzen | Ein Prozess; Dense-Suche bis zu rund 50.000 Chunks pro Suchbereich, darüber hinaus reine Textsuche | Ein Rechner; weitere Worker-Prozesse zuschaltbar | API und Worker skalieren getrennt | Wie Kubernetes mit `VectorIndexUrl`; ohne gilt das Dense-Suchlimit des Starters (rund 50.000 Chunks pro Bereich) |
| Anleitung | [Starter](docs/self-hosting.md#starter) | [Docker Compose](docs/self-hosting.md#docker-compose-one-machine) | [Kubernetes](docs/self-hosting.md#kubernetes) | [AWS](docs/self-hosting.md#aws) |

<details><summary>Plattformunterstützung</summary>

| Plattform | Starter und Compose | Status |
|---|---|---|
| macOS, Apple Silicon, Docker Desktop | Ja | Von Maintainern genutzt (Starter und Compose) |
| Linux x86-64 | Ja | Läuft bei jeder Änderung im CI-Quickstart-Job |
| Linux arm64 | Ja | Image wird für arm64 gebaut; nicht Ende-zu-Ende getestet |
| Windows 11 mit WSL 2 und Docker Desktop | Sollte funktionieren | Nicht getestet. Die CLI läuft in WSL 2; einen nativen Windows-Build hat sie noch nicht ([docs/sdks.md](docs/sdks.md#cli)) |
| Windows 11 mit PowerShell und Docker Desktop (nur der Starter) | Sollte funktionieren | Ein externer Bericht zum Starter; weder von den Maintainern noch in der CI ausgeführt |
| Kubernetes 1.28 oder neuer | Helm-Chart | In der CI gerendert und validiert; die CI installiert es nur mit `values-minimal.yaml` auf einem kind-Cluster |

</details>

## Mirabase Cloud

Mirabase Cloud betreibt dieselbe Engine und API als gehosteten Dienst unter [mirabase.io](https://mirabase.io). Zum Einstieg meldest du dich mit GitHub auf [console.mirabase.io](https://console.mirabase.io) an und erstellst einen API-Schlüssel: Die SDKs, die CLI und der MCP-Installer verbinden sich mit `https://api.mirabase.io`, solange du keine andere Adresse angibst, und MCP-Clients mit `https://api.mirabase.io/mcp`. Die Engine sendet keine Nutzungstelemetrie. Die Unterschiede zwischen Self-Hosting und dem gehosteten Dienst beschreibt [docs/editions.md](docs/editions.md). Ein selbst gehostetes Deployment ist keine Testversion: Es hat kein Speicher- und kein monatliches Schreibkontingent, solange du keines festlegst. Code zieht unverändert zwischen beiden um; Daten ziehen nur als Dateien um, per Export und Import eines Space, was zwischen Mirabase Cloud und einer selbst gehosteten Engine noch nicht Ende-zu-Ende getestet ist ([was umzieht](docs/editions.md#moving-data-between-deployments)).

## Integrationen

| Kategorie | Enthalten |
|---|---|
| Agenten-Clients | MCP-Server unter `/mcp`; Konfigurationen und Installer für Claude Code, Codex, Cursor, Windsurf, VS Code und Claude Desktop ([integrations/mcp](integrations/mcp/)); ein Agenten-Plugin mit Skills und Hooks ([mirabase/skills](https://github.com/mirabase/skills)) |
| SDKs | TypeScript (`@mirabase/sdk`), Python (`mirabase`), Go sowie eine Go-CLI, die einen Space einbindet und synchronisiert ([docs/sdks.md](docs/sdks.md#cli)) |
| TypeScript-Frameworks | Vercel AI SDK, LangChain.js, LangGraph.js, OpenAI Agents SDK, Mastra |
| Python-Frameworks | LangChain, LangGraph, LlamaIndex, OpenAI Agents SDK, CrewAI |
| Beispiele | Chat mit eigenen Dateien, Branch-Review, nutzerbezogene Erinnerungen, Recherche-Assistent, Erinnerungen für einen Coding-Agenten ([examples](examples/README.md)) |

Wie du SDKs und CLI aus diesem Checkout baust, steht in [docs/sdks.md](docs/sdks.md). Framework-Adapter findest du in [integrations/README.md](integrations/README.md).

## Mirabase erweitern

Mirabase lässt sich erweitern über die HTTP-API (`/v2`, beschrieben durch `GET /v2/openapi.yaml` und für Agenten durch `GET /llms.txt`), den MCP-Server (`/mcp`, mit Toolsets und einer kleineren Oberfläche unter `/mcp/lean`), in einem Space abgelegte Skills, das Claude-Code-Plugin ([mirabase/skills](https://github.com/mirabase/skills), Einrichtung in [docs/mcp.md](docs/mcp.md#claude-code)), den Change Feed und Webhooks sowie Plugins für Modellanbieter ([docs/providers.md](docs/providers.md)). [docs/architecture.md](docs/architecture.md#extending-mirabase) enthält die Anleitungen und nennt, was noch nicht erweiterbar ist.

## Was noch fehlt

Dies ist eine Vorabversion: Aus diesem Repository gibt es noch kein endgültiges Release, die Konsole für selbst gehostete Installationen ist neu, und die API kann sich ändern. Die vollständige Liste:

<details><summary>Was heute noch fehlt</summary>

- **Noch kein endgültiges Release.** Das erste wird 0.11.0 sein. Bis dahin:
  - `@mirabase/sdk` 0.4.0 auf npm und `mirabase` 0.4.0 auf PyPI wurden veröffentlicht, bevor dieses Repository geöffnet wurde, und sind älter als dieser Code. Baue die SDKs aus diesem Checkout ([docs/sdks.md](docs/sdks.md)).
  - Für die CLI und den MCP-Installer gibt es einen Release Candidate auf npm: `npm install -g @mirabase/cli`, `npx @mirabase/mcp install`.
  - Für die Framework-Integrationen und `@mirabase/migrate` gibt es Release Candidates von 0.11.0 auf npm und PyPI. Sie benötigen ein SDK 0.11 (ein Release Candidate genügt), npm und PyPI haben aber nur das SDK 0.4.0, daher lassen sie sich von dort noch nicht installieren. `mirabase-openai-agents` ist noch nicht auf PyPI. Baue sie vorerst aus diesem Checkout ([integrations/README.md](integrations/README.md)).
  - Ein endgültiges Engine-Image ist noch nicht veröffentlicht: Die Compose-Dateien bauen es aus diesem Checkout.
- **Die Konsole für selbst gehostete Installationen ist neu.** `mirabase web` stellt die Konsole von Mirabase Cloud auf Ihrem Rechner bereit, ohne Konten, Teams und Abrechnung ([die Konsole](docs/sdks.md#the-console)). Noch enthält sie keine veröffentlichte CLI: Bis zum nächsten Release bauen Sie die CLI aus diesem Repository. Eine ohne das Konsolenpaket gebaute Binärdatei stellt stattdessen ein kleineres Dashboard bereit.
- **Kein Backup-Befehl für Kubernetes und AWS.** `./scripts/self-host.sh backup`, `restore` und `doctor` decken den Starter und den Stack für einen Rechner ab; unter Kubernetes und AWS sicherst du mit den Snapshots deines Anbieters ([Self-Hosting](docs/self-hosting.md#backups)).
- **Ungetestete Deployment-Ziele.** Die CI installiert das Helm-Chart nur mit `values-minimal.yaml` auf einem kind-Cluster; andere Werte, etwa die Standardkonfiguration mit Objektspeicher und Vektorindex, liefen noch nicht auf einem Cluster. Zu Windows gibt es einen externen Bericht zum Starter; weder Maintainer noch die CI führen es aus.
- **Veröffentlichte Benchmarks sind frühere Messungen.** Die Zahlen in [docs/benchmarks.md](docs/benchmarks.md) erfüllen noch nicht jede Regel in [docs/measuring.md](docs/measuring.md): Die LoCoMo-Läufe haben keinen Held-out-Split, und der Evaluations-Harness sowie die Ausgaben pro Frage befinden sich noch nicht in diesem Repository. Wiederholungsläufe nach der Methodik werden sie ersetzen.
- **Zwischen Deployments ziehen nur Dateien um.** Der Export eines Space enthält jede Datei unter ihrem Pfad in der neuesten Version; Erinnerungen, über `ingest` hinzugefügte Texte und Unterhaltungen sowie der Versionsverlauf bleiben zurück, zwischen Mirabase Cloud und einer selbst gehosteten Engine ebenso wie zwischen zwei selbst gehosteten. Ein Umzug zwischen Mirabase Cloud und einer selbst gehosteten Engine ist noch nicht Ende-zu-Ende getestet ([docs/editions.md](docs/editions.md#moving-data-between-deployments)).
- **Die API liegt vor Version 1.0** und kann sich zwischen Minor-Versionen ändern ([docs/versioning.md](docs/versioning.md)).

</details>

## Roadmap und Funktionswünsche

Sag uns, was als Nächstes kommen soll. Die öffentliche Roadmap unter [mirabase.io/roadmap](https://mirabase.io/roadmap) zeigt, woran gearbeitet wird und was geplant ist; die Abstimmung dort startet bald. Bis dahin kannst du Ideen in [Discussions > Ideas](https://github.com/mirabase/mirabase/discussions/categories/ideas) unterstützen oder eine neue Idee einbringen. Bereits beschlossene Richtungen stehen in [docs/roadmap.md](docs/roadmap.md).

- **Funktion vorschlagen:** Eröffne einen [Feature Request](https://github.com/mirabase/mirabase/issues/new?template=feature_request.yml). Beschreibe zuerst das Problem, das du lösen möchtest, und dann, was Mirabase tun sollte.
- **Noch eine offene Frage?** Starte eine Diskussion unter [Ideas](https://github.com/mirabase/mirabase/discussions/categories/ideas).
- Änderungen an der öffentlichen API oder am Datenmodell laufen über den `rfc`-Prozess in [GOVERNANCE.md](GOVERNANCE.md).

## Mitwirken

Pull Requests sind willkommen. Vorerst übernimmt ein Maintainer einen genehmigten Pull Request und schließt ihn mit dem Label `landed`; du wirst als Co-Autor genannt ([warum](CONTRIBUTING.md#how-approved-pull-requests-reach-main-for-now)). In [CONTRIBUTING.md](CONTRIBUTING.md) findest du, [wo Hilfe am meisten gebraucht wird](CONTRIBUTING.md#where-help-is-most-wanted), was wir nicht annehmen, die Einrichtung, relevante Tests und den Review-Ablauf; [triage.md](docs/community/triage.md) sagt, wie schnell Issues und Pull Requests eine Antwort bekommen. Wenn du Claude Code oder Codex nutzt, liest das Tool [AGENTS.md](AGENTS.md): Beschreibe, was du umsetzen möchtest, und es arbeitet auf Basis von Struktur, Befehlen und Regeln dieses Repositorys.

## Community

- Fragen, Ideen und Projekte aus der Community: [Discussions](https://github.com/mirabase/mirabase/discussions)
- Fehlerberichte und Funktionswünsche: [Issues](https://github.com/mirabase/mirabase/issues)
- Sicherheitsmeldungen: [SECURITY.md](SECURITY.md), niemals als öffentliches Issue; was gespeicherte Inhalte bei einem Agenten bewirken können: [docs/security-model.md](docs/security-model.md)
- Austausch mit Nutzern und Maintainern: [Discord](https://discord.gg/6ABG3vbdn5)
- Design-Tokens, Komponenten und Styleguide von mirabase.io und der Konsole: [mirabase/design-system](https://github.com/mirabase/design-system)
- Mitwirken: [CONTRIBUTING.md](CONTRIBUTING.md) · [Verhaltenskodex](CODE_OF_CONDUCT.md) · [Governance](GOVERNANCE.md)
- Wenn Mirabase für dich nützlich ist, gib dem Repository einen Stern: So finden es auch andere

## Lizenz

[Apache License 2.0](LICENSE). Siehe auch [NOTICE](NOTICE). Name und Logo von Mirabase sind von der Lizenz nicht abgedeckt: siehe [TRADEMARKS.md](TRADEMARKS.md).
