<p align="center"><img src="docs/assets/brand/mirabase-banner-dark.webp" alt="Mirabase" width="600"></p>

<p align="center">
  <a href="https://github.com/mirabase/mirabase/actions/workflows/ci.yml"><img src="https://github.com/mirabase/mirabase/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/mirabase/mirabase/discussions"><img src="https://img.shields.io/github/discussions/mirabase/mirabase" alt="Discussions"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue.svg" alt="License: Apache-2.0"></a>
  <a href="https://discord.gg/6ABG3vbdn5"><img src="https://img.shields.io/badge/chat-Discord-5865F2.svg" alt="Discord"></a>
</p>

<p align="center"><a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.es.md">Español</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.de.md">Deutsch</a> · <a href="README.fr.md">Français</a></p>

**Mirabase est l'Agentic Dropbox open source : un moteur unique qui donne aux agents IA un système de fichiers, une base de connaissances et une mémoire à long terme**, au lieu d'un service de mémoire, d'un stockage de fichiers et d'un pipeline RAG à relier entre eux. Les agents écrivent des fichiers et des conversations via REST ou MCP. Mirabase versionne chaque écriture, l'indexe pour la recherche et en extrait des mémoires ; chacune cite la version du fichier et la phrase dont elle est issue, et suit le fichier quand il change ([comparatif](https://mirabase.io/compare)).

<img alt="Film : launch.md est écrit en version 1 et peut être recherché aussitôt ; des faits et des mémoires en sont extraits, chacun citant la version 1. Remplacer vendredi par lundi fait passer la mémoire inchangée à la version 2 et remplace celle du vendredi, si bien que la date de livraison donnée en réponse est lundi, en citant launch.md en version 2." src="docs/assets/films/05-files-to-memory.gif" width="820">

Dans le film, `launch.md` est écrit en version 1 et peut être recherché aussitôt, et les faits et mémoires qui en sont extraits citent la version 1. Remplacer « Friday » par « Monday » fait passer la mémoire inchangée à la version 2 et remplace celle de « Friday », si bien que la réponse à « When do we ship? » est « Monday », en citant `launch.md` en version 2.

Un seul appel au compilateur de contexte renvoie ce dont une tâche a besoin dans la limite d'un budget de tokens : lors d'un test LoCoMo, 82 % de tokens d'entrée en moins que l'envoi de toute la conversation, pour 96 % de l'exactitude ([Benchmarks](#benchmarks)). Il s'exécute sur votre propre infrastructure ou en version hébergée avec [Mirabase Cloud](https://mirabase.io/?utm_source=github&utm_medium=readme&utm_campaign=oss), et s'adresse aux agents qui conservent des fichiers de travail et se souviennent de décisions d'une session à l'autre.

| Vous voulez | Commencez par |
| --- | --- |
| Donner à Claude Code ou Codex une mémoire d'une session à l'autre | [mirabase/skills](https://github.com/mirabase/skills) : un plugin Claude Code, avec une section `AGENTS.md` pour Codex |
| Créer un agent sur l'API | [Démarrage rapide](#démarrage-rapide), puis [Utiliser depuis le code](#utiliser-depuis-le-code) |
| L'utiliser sans faire tourner de serveur | [Mirabase Cloud](https://mirabase.io/?utm_source=github&utm_medium=readme&utm_campaign=oss), la version hébergée : connectez-vous avec GitHub sur [console.mirabase.io](https://console.mirabase.io) et créez une clé API |
| L'exécuter sur votre propre infrastructure | [Auto-hébergement](docs/self-hosting.md) |
| Migrer depuis Mem0, Zep ou Letta | [@mirabase/migrate](integrations/migrate/) (à un stade précoce), qui importe le JSON que vous en avez exporté ou enregistré |
| Passer de Mirabase Cloud à votre propre serveur, ou l'inverse | Les fichiers passent par un export et un import de Space (transfert pas encore testé de bout en bout entre les deux) ; les mémoires et l'historique des versions, non ([ce qui est transféré](docs/editions.md#moving-data-between-deployments)) |

> [!NOTE]
> Préversion : la 0.11.0 n'est pas encore publiée ; le démarrage rapide construit donc le moteur à partir de ce dépôt cloné (environ 6 à 15 minutes selon la machine, une seule fois) et l'API peut encore changer. La version hébergée, [Mirabase Cloud](#mirabase-cloud), ne demande aucune compilation. Voir [Ce qui manque encore](#ce-qui-manque-encore).

[Démarrage rapide](#démarrage-rapide) · [Connecter un agent](#connecter-un-agent) · [Fonctionnement](#fonctionnement) · [Benchmarks](#benchmarks) · [Documentation](docs/README.md) · [Auto-hébergement](docs/self-hosting.md) · [Mirabase Cloud](#mirabase-cloud) · [Feuille de route](ROADMAP.md)

## Fonctionnement

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/layers-dark.svg">
  <img alt="Les quatre couches d'un Space : un agent écrit des fichiers et des conversations ; ils sont stockés en fichiers versionnés, analysés et indexés en connaissances, puis transformés en mémoires qui citent une version de fichier et une phrase ; le compilateur de contexte puise dans les trois couches et renvoie un pack de contexte sourcé par tâche dans la limite d'un budget de tokens." src="docs/assets/layers-light.svg" width="680">
</picture>

Un Space superpose quatre couches sur les mêmes données, chacune construite sur la précédente. Chaque couche ci-dessous s'accompagne d'un film de 18 secondes (en anglais) ; le film en haut de cette page montre ce qui se passe quand un fichier est modifié.

### 1. Fichiers versionnés

Les agents écrivent les fichiers par chemin. Chaque modification crée une version immuable, et un Space dispose aussi de branches et d'une corbeille. Dans le film, trois agents partagent un Space, chacun avec sa propre clé et son propre rôle. L'agent de code écrit du code directement, la modification du plan par l'agent de recherche attend une approbation, chaque changement arrive dans le flux de changements, et un fichier revient à une version antérieure.

<img alt="Film : trois agents partagent un Space, chacun avec sa propre clé et son propre rôle. L'agent de code écrit du code directement, la modification du plan par l'agent de recherche attend une approbation, chaque changement arrive dans le flux de changements, et un fichier revient à une version antérieure." src="docs/assets/films/01-file-system.gif" width="820">

### 2. Connaissances extraites

Chaque version est analysée, découpée en fragments et indexée pour la recherche plein texte et vectorielle, tableaux compris. Dans le film, la carte des connaissances, optionnelle et désactivée par défaut, regroupe les faits d'un Space par thème, relie les fichiers qui nomment les mêmes personnes et entreprises, signale un fichier en double et un contrat remplacé, et additionne une colonne de tableau sans modèle.

<img alt="Film : la carte des connaissances, optionnelle, regroupe les faits d'un Space par thème, relie les fichiers qui nomment les mêmes personnes et entreprises, signale un doublon et un contrat remplacé, additionne une colonne de tableau sans modèle et renvoie un fait qui cite launch.md en version 2." src="docs/assets/films/02-knowledge-base.gif" width="820">

### 3. Mémoire avec provenance

Les faits issus des fichiers et des conversations deviennent des mémoires, chacune citant une version de fichier et une phrase. Dans le film, des lignes de chat deviennent des mémoires qui citent leur source. Après un déménagement de Berlin à Lisbonne, la mémoire de Berlin reste dans l'historique et les lectures renvoient Lisbonne ; oublier un numéro de téléphone le masque, avec possibilité d'annuler ; une nouvelle session utilise les préférences enregistrées.

<img alt="Film : des lignes de chat deviennent des mémoires qui citent leur source. Après un déménagement de Berlin à Lisbonne, la mémoire de Berlin reste dans l'historique et les lectures renvoient Lisbonne ; une demande d'oublier un numéro de téléphone le masque, avec possibilité d'annuler ; une nouvelle session utilise les préférences enregistrées." src="docs/assets/films/03-memory.gif" width="820">

### 4. Compilateur de contexte

Un seul appel renvoie un pack sourcé pour une tâche, puisé dans les trois couches, revérifié selon les droits de l'appelant et ajusté à un budget de tokens. Dans le film, une tâche a plus de contexte que son budget de 4 000 tokens, et `POST /v2/retrieval/context` compile un pack qui y tient. Sur LoCoMo (réponses par Claude Haiku), l'ensemble du prompt de réponse (instructions, question et pack) a représenté 5 510 tokens d'entrée par question au lieu de 31 299 avec toute la conversation, avec 82,92 % d'exactitude contre 86,10 % ([Benchmarks](#benchmarks)).

<img alt="Film : une tâche a plus de contexte que son budget de 4 000 tokens, et POST /v2/retrieval/context compile un pack de contexte sourcé qui y tient. Sur LoCoMo (réponses par Claude Haiku), 5 510 tokens d'entrée par question au lieu de 31 299 pour toute la conversation, avec 82,92 % d'exactitude contre 86,10 %." src="docs/assets/films/04-context-compiler.gif" width="820">

### Pourquoi tout repose sur les fichiers

Mirabase traite les fichiers sources comme l'unique source de vérité et en dérive les versions, les passages de recherche et les mémoires. Lorsque vous modifiez un fichier de politique pour passer de 14 jours à 30 jours, les mémoires dont la phrase citée n'a pas changé passent immédiatement à la nouvelle version. Celles qui dépendent du texte modifié sont réextraites et remplacées en une seule transaction (ou retirées après un délai de grâce de 6 heures par défaut si aucune mise à jour n'arrive). Supprimer un fichier masque ses mémoires, le restaurer les fait réapparaître, et le purger les supprime sauf si une autre source les étaye encore.

## Pourquoi Mirabase

- **Mémoire, système de fichiers et base de connaissances dans un seul moteur.** Les agents conservent leurs fichiers de travail, des connaissances interrogeables et une mémoire à long terme dans un même stockage, derrière une seule API (REST et MCP), au lieu d'assembler un service de mémoire, un stockage de fichiers et un pipeline RAG.
- **Des fichiers avec historique.** Les agents écrivent les fichiers par chemin ; chaque modification crée une version immuable que vous pouvez lister, comparer et restaurer, avec prise en charge des branches, des snapshots et d'une corbeille. Mirabase analyse le texte, le Markdown, les PDF, les documents Office et les pages web, ainsi que les images et l'audio lorsque vous configurez l'OCR et la transcription.
- **Des mémoires qui citent leur source.** Les mémoires extraites des fichiers et des conversations citent la version du fichier et la phrase justificative ; vous pouvez aussi écrire des mémoires directement. L'extraction et les réponses nécessitent un endpoint de modèle que vous choisissez ; rien n'est choisi à votre place.
- **Une mémoire qui suit les modifications.** Quand un fichier change, les mémoires liées à des phrases inchangées passent immédiatement à la nouvelle version, tandis que des tâches en arrière-plan remplacent celles issues du texte modifié. Quand un fait change (« a déménagé à Berlin » après « vit à Paris »), l'ancienne mémoire reste dans l'historique avec `replaced_by`, et les lectures renvoient d'abord la valeur actuelle.
- **Un compilateur de contexte qui réduit le coût en tokens.** Un seul appel au compilateur de contexte, `POST /v2/retrieval/context`, compile les passages, mémoires et fichiers utiles à une tâche pour respecter votre budget de tokens. Lors d'un test LoCoMo, il a utilisé 82 % de tokens d'entrée en moins que l'envoi de toute la conversation tout en conservant 96 % de l'exactitude ([Benchmarks](#benchmarks)).
- **Des réponses qui s'abstiennent, un oubli réversible.** `POST /v2/retrieval/answer` cite les versions de fichiers et renvoie `status: "abstained"` lorsque rien dans les données stockées ne justifie une réponse. Oublier une mémoire la masque immédiatement, et par défaut vous pouvez la restaurer sous 30 jours ; en effacer une est définitif.
- **Ouvert, modulaire et facile à étendre.** Apache-2.0. Les modèles, les embeddings, le reranker, l'OCR et la transcription sont derrière des ports typés : utilisez n'importe quel endpoint compatible OpenAI ou Ollama, ou ajoutez un plugin. La recherche dense s'exécute dans Qdrant, ou dans PostgreSQL pour les petits déploiements ; les fichiers vont dans un stockage compatible S3 ou sur un disque local ; et les SDK, la CLI et les intégrations de frameworks sont dans ce dépôt. Voir [Étendre Mirabase](docs/architecture.md#extending-mirabase).

## Démarrage rapide

Vous préférez ne pas l'héberger vous-même ? [Mirabase Cloud](https://mirabase.io/?utm_source=github&utm_medium=readme&utm_campaign=oss) fournit le même moteur et la même API sous forme de service hébergé.

Prérequis :

- Git
- Docker Engine 20.10 ou ultérieur avec Compose 2.24 ou ultérieur (Docker Desktop, OrbStack ou Colima sur macOS ; `docker-ce` avec `docker-compose-plugin` sur Linux), avec 6 Gio de mémoire et 12 Go d'espace disque libre
- Un shell compatible Bash (sous Windows, utilisez WSL 2 avec l'intégration Docker Desktop et clonez dans WSL avec son propre `git` : [Ce qu'il vous faut](docs/self-hosting.md#what-you-need) ; non testé). Sans WSL, le starter fonctionne depuis PowerShell, mais les lignes `git clone`, `eval` et `curl` ci-dessous sont en Bash : [Windows sans WSL](docs/configuration.md#windows-without-wsl) indique quoi lancer à la place
- `curl`, ainsi que `jq` pour les commandes de gestion des clés dans [docs/mcp.md](docs/mcp.md)
- Aucune clé API de modèle ni installation locale de Node.js n'est requise pour le lancer : le starter tourne dans Docker avec un petit modèle d'embeddings local, si bien que les fichiers, les versions et la recherche fonctionnent tout de suite. Les réponses et l'extraction de mémoires demandent un modèle de langage que vous choisissez (voir la note ci-dessous ; les exemples de [Utiliser depuis le code](#utiliser-depuis-le-code) demandent Node.js 24 avec pnpm, Python ou Go). La liste complète se trouve dans [Ce qu'il vous faut](docs/self-hosting.md#what-you-need), et `./scripts/self-host.sh doctor --starter` la vérifie

Aucune image du moteur n'est encore publiée : le premier démarrage construit `mirabase-engine:local` à partir de ce dépôt cloné et prend environ 6 à 15 minutes, selon la machine et le réseau (les démarrages suivants la réutilisent ; ajoutez `--build` après une mise à jour du dépôt). Il télécharge aussi une seule fois un petit modèle d'embeddings (610 Mio), si bien que la recherche classe par le sens sans aucune clé. Trois commandes suffisent pour démarrer le moteur et la base de données, et charger l'URL et la clé API dans votre shell :

```bash
git clone https://github.com/mirabase/mirabase.git && cd mirabase
docker compose -f compose.quickstart.yml up -d --wait
eval "$(docker compose -f compose.quickstart.yml exec -T engine node dist/starter/main.js env)"
```

À partir de la première version publiée, [`scripts/install.sh`](scripts/install.sh) remplace le clonage et le démarrage par une seule commande, `curl -fsSL https://raw.githubusercontent.com/mirabase/mirabase/main/scripts/install.sh | sh` : le script télécharge la dernière version dans `./mirabase`, utilise l'image publiée du moteur, démarre le starter, demande quel modèle utiliser lorsqu'il trouve une clé de fournisseur ou Ollama (et n'en choisit aucun sinon) et affiche les lignes `eval` et de démo à exécuter ensuite. Il n'a besoin que de Docker, `curl` et `tar`, et n'utilise pas `sudo`.

> [!IMPORTANT]
> **Aucun modèle de langage n'est choisi à votre place.** Le starter stocke et versionne les fichiers et y recherche par le sens avec son petit modèle d'embeddings local ; les réponses renvoient `503 answer_not_configured` et aucune mémoire n'est extraite tant que vous n'avez pas choisi de modèle. Exportez une clé de fournisseur (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, …) ou lancez Ollama, puis exécutez `./scripts/setup-models.sh` : il affiche ce qu'il a trouvé, demande lequel utiliser, écrit `.env`, redémarre le moteur et vérifie chaque modèle par un appel réel ([Configuration](docs/configuration.md#models)). Pour voir toute la boucle sans modèle, `./scripts/setup-models.sh --provider stand-in` connecte un substitut qui renvoie des phrases citées telles quelles. Ce n'est pas un modèle de langage : utilisez-le pour la démo et les exemples, pas pour vos propres fichiers.

Lancez la démo pour voir une écriture, une modification, le diff et une recherche ; avec un modèle, elle se poursuit avec les mémoires extraites et une réponse sourcée :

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

L'étape 4 trouve la phrase modifiée et cite la nouvelle version (`ver_b1d0…`). Après `./scripts/setup-models.sh`, l'étape 5 liste les mémoires extraites de cette version, chacune avec la phrase dont elle provient, et l'étape 6 répond en citant cette même version.

<img alt="Enregistrement terminal : la démo écrit un fichier, le modifie avec If-Match, affiche les deux versions, liste les mémoires extraites de la version modifiée et répond à une question en citant cette version." src="docs/assets/demo.gif" width="820">

<sub>La démo remplace « Friday » par « Monday » dans un fichier ; les mémoires extraites et la réponse citent toutes la version modifiée. Enregistré avec <code>docs/assets/record-demo.sh</code> à l'aide du starter, avec le substitut choisi comme modèle (<code>./scripts/setup-models.sh --provider stand-in</code>), en vitesse doublée.</sub>

Pour essayer l'API REST directement, écrivez un fichier et recherchez-le :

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

La réponse de recherche renvoie `/notes/plan.md` avec le `version_id` issu de l'écriture. Le dernier appel est le compilateur de contexte : il prend `task` (la recherche prend `query`) et renvoie un paquet pour cette tâche dans la limite de `budget_tokens`, avec `rendered.text` prêt à placer dans un prompt et des `items` qui citent le fichier et la version. Si une commande échoue, `docker compose -f compose.quickstart.yml logs engine` indique pourquoi. Si `up` s'arrête avec `port is already allocated`, un autre programme occupe le port 4010 : ajoutez `MIRABASE_PORT=4020` dans un fichier `.env` à côté de `compose.quickstart.yml` et relancez `up`. Après avoir modifié `MIRABASE_PORT`, relancez la ligne `eval` : elle affiche l'adresse avec le nouveau port.

Les fichiers stockés avant la connexion d'un modèle n'ont pas encore de mémoires (et les fichiers traités par le substitut gardent les phrases qu'il a copiées). Lorsque `./scripts/setup-models.sh` connecte un vrai modèle, il indique combien de fichiers sont concernés et propose d'extraire leurs mémoires (`docker compose -f compose.quickstart.yml exec engine node dist/starter/main.js redistill` : un appel au modèle par fichier, en arrière-plan). Le préréglage DashScope n'appelle que la région de Singapour (internationale), et une clé de la région Chine continentale (Pékin) y reçoit un `401` : la [configuration](docs/configuration.md#dashscope-keys-from-mainland-china) explique comment utiliser une telle clé. Arrêtez le starter avec `docker compose -f compose.quickstart.yml down` (ajoutez `-v` pour supprimer ses données et sa clé).

Le starter sert à essayer Mirabase, pas à héberger de vraies données : les mots de passe de la base sont fixes et il parle HTTP en clair, gardez-le donc sur `127.0.0.1` ; pour de vraies données, utilisez la [pile sur une machine](docs/self-hosting.md#docker-compose-one-machine). `MIRABASE_API_KEY` fourni par la commande `env` est la clé racine : ne lancez pas d'agents de code depuis ce shell et donnez à chaque agent sa propre clé ([docs/mcp.md](docs/mcp.md#give-the-agent-its-own-key)).

## Utiliser depuis le code

En attendant la publication de la version 0.11.0, `npm install @mirabase/sdk` et `pip install mirabase` installent la 0.4.0, plus ancienne que ce code : installez plutôt les SDK depuis ce dépôt cloné ([docs/sdks.md](docs/sdks.md)). Le client lit automatiquement l'URL et la clé du starter chargées par la commande `env` ci-dessus.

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

## Connecter un agent

Le moteur expose un endpoint MCP à l'adresse `$MIRABASE_API_URL/mcp`. Attribuez à chaque agent sa propre clé limitée aux Spaces et dossiers dont il a besoin ([docs/mcp.md](docs/mcp.md#give-the-agent-its-own-key)). Ne mettez jamais la clé racine dans un client persistant : elle dispose de tous les privilèges du locataire, y compris la création de clés. Avec la clé de l'agent dans `AGENT_KEY`, ajoutez le serveur à votre client :

**Claude Code**

```bash
claude mcp add --transport http mirabase "$MIRABASE_API_URL/mcp" \
  --header "Authorization: Bearer $AGENT_KEY"
```

**Codex** enregistre le nom de la variable d'environnement, et non la clé ; exportez donc `AGENT_KEY` dans le shell où vous démarrez Codex :

```bash
codex mcp add mirabase --url "$MIRABASE_API_URL/mcp" --bearer-token-env-var AGENT_KEY
```

`/mcp?toolsets=core,memory` ne liste que les outils core et memory, ce qui réduit d'environ 40 % les définitions d'outils qu'un agent charge à chaque connexion ([Tests de performance](docs/benchmarks.md#mcp-tool-definition-tokens)). [docs/mcp.md](docs/mcp.md#connect-a-client) détaille les étapes pour Cursor, Claude Desktop et les autres clients, ce que chacun nécessite d'avoir installé, ainsi que le plugin Claude Code qui enregistre les conversations (utilisez le plugin à la place de la ligne `claude mcp add` ci-dessus, pas en plus). Ni un moteur auto-hébergé ni Mirabase Cloud ne proposent encore la connexion OAuth pour les clients MCP, donc les clients se connectent avec une clé d'API dans l'en-tête `Authorization` : claude.ai le peut, et un client qui ne propose que la connexion OAuth, comme ChatGPT, ne peut pas encore se connecter ([applications de chat hébergées](docs/mcp.md#hosted-chat-apps)).

<details><summary>Laisser Claude Code ou Codex faire l'installation</summary>

Ouvrez Claude Code ou Codex dans un dossier vide et collez ce prompt :

```text
Clonez https://github.com/mirabase/mirabase, placez-vous dans le nouveau dossier mirabase et
lisez AGENTS.md. Installez Mirabase sur cette machine comme décrit dans sa section
"If you were asked to set Mirabase up for someone" : vérifiez les prérequis, démarrez la pile
starter avec Docker Compose, chargez l'URL et la clé API, puis lancez la démo.
Demandez-moi ensuite quel client MCP j'utilise et si l'agent doit uniquement pouvoir lire ou
aussi écrire. En suivant docs/mcp.md, créez une clé API dédiée avec cet accès et connectez le
client au serveur MCP local avec cette clé, puis vérifiez que le client liste le serveur. Ne
mettez jamais la clé racine dans une configuration de client et n'affichez pas les clés en
entier. Expliquez chaque étape ; si une commande échoue, arrêtez-vous et expliquez pourquoi.
```

</details>

## Sous le capot

- **Un seul processus moteur avec des rôles.** Un unique moteur Node.js (`apps/mirabase-engine`) sert `/v2`, `/mcp` et les tâches en arrière-plan. `MIRABASE_ROLE` sélectionne `ingest`, `retriever`, `worker`, ou les trois s'il n'est pas défini.
- **PostgreSQL pour l'état et la file de tâches.** PostgreSQL stocke les fichiers, les versions, les fragments, les mémoires et la file de tâches, avec une sécurité au niveau des lignes entre locataires et sans broker de messages séparé.
- **Originaux et vecteurs.** Les fichiers originaux résident dans un stockage objet ou un dossier local. Les vecteurs denses résident dans un index vectoriel ou, dans le starter, dans PostgreSQL.
- **Des modèles en endpoints HTTP.** Les modèles d'embedding, de reranking et de chat sont des endpoints HTTP optionnels.
- **Vérification avant renvoi.** Les candidats de recherche sont revérifiés dans PostgreSQL pour contrôler les droits de l'appelant et la version courante avant de renvoyer les résultats.

Pour le cycle de vie d'une mémoire de l'écriture à l'oubli, le chemin de requête, l'organisation du dépôt et les guides d'extension, voir [docs/architecture.md](docs/architecture.md) (ou [AGENTS.md](AGENTS.md) pour les agents de code).

## Benchmarks

LoCoMo, 1 540 questions :

| Système | Exactitude |
| --- | --- |
| Mirabase (ancienne API v1, exécuté par nos soins) | 82,21 % |
| MemOS | 80,76 % |
| Mem0 | 64,20 % |

Les trois systèmes ont été exécutés dans le même framework d'évaluation (EverOS) avec le même modèle de réponse, gpt-4.1-mini, et ont été jugés par gpt-4o-mini (pour MemOS et Mem0, en faisant la moyenne avec deux autres modèles juges). Paramètres et réserves : [docs/benchmarks.md](docs/benchmarks.md).

### Tokens d'entrée

Par rapport à l'envoi de toute la conversation au modèle, Mirabase utilise 82 % de tokens d'entrée en moins et conserve 96 % de l'exactitude (LoCoMo, réponses par Claude Haiku).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/token-chart-dark.svg">
  <img alt="Graphique à barres des tokens d'entrée par question sur LoCoMo, réponses par Claude Haiku : toute la conversation dans le prompt, 31 299 tokens avec 86,10 % d'exactitude ; contexte Mirabase (niveau approfondi, budget de 4 000 tokens), 5 510 tokens avec 82,92 % d'exactitude." src="docs/assets/token-chart-light.svg" width="820">
</picture>

| Configuration (LoCoMo, réponses par Claude Haiku) | Exactitude | Tokens d'entrée par question |
| --- | --- | --- |
| Toute la conversation dans le prompt | 86,10 % | 31 299 |
| Contexte Mirabase (niveau approfondi, budget de 4 000 tokens) | 82,92 % | 5 510 |

Les tokens d'entrée comptabilisent l'ensemble du prompt de réponse : instructions, question et contexte. La comparaison des tokens a été exécutée sur l'API `/v2` de ce dépôt (2026-12-02) ; le premier tableau (1 540 questions), sur l'ancienne API v1. LoCoMo ne comporte pas de jeu réservé, et le harnais ainsi que les sorties par question ne sont pas encore dans ce dépôt ([paramètres et réserves](docs/benchmarks.md)).

## Déploiement

Les quatre options utilisent la même image et les mêmes migrations ; elles diffèrent par les pilotes et le nombre de réplicas. Sur une seule machine, `./scripts/self-host.sh up` configure et démarre la pile Docker Compose complète en une commande. Tant que la version 0.11.0 n'est pas publiée, il n'existe pas d'image préconstruite : Kubernetes et AWS nécessitent donc de [construire l'image depuis ce dépôt cloné](docs/self-hosting.md#build-the-image) et de la pousser vers un registre qu'ils peuvent joindre.

| | Starter | Une machine | Kubernetes | AWS |
|---|---|---|---|---|
| Pour | Essai et développement ; pas pour des données réelles | Petite équipe, outil interne | Entreprise dotée d'une équipe plateforme | Équipe souhaitant son propre compte cloud |
| Exécute | Moteur, base de données et un petit modèle d'embeddings ; originaux sur un volume local ; recherche dans la base | Moteur, base de données, index vectoriel, stockage objet, proxy TLS optionnel | Réplicas API et workers ; votre base et votre stockage managés | Services Fargate, base de données managée, stockage objet, répartiteur de charge |
| Démarrage | [Trois commandes](#démarrage-rapide) | [`./scripts/self-host.sh up`](docs/self-hosting.md#docker-compose-one-machine) (ou étape par étape : `init`, `docker compose up -d --wait`, puis `docker compose run --rm -T bootstrap`) | [Deux Secrets, puis `helm install`](docs/self-hosting.md#kubernetes) | [Déployer la pile, puis trois tâches ponctuelles](docs/self-hosting.md#aws) |
| Modèles | Un petit modèle d'embeddings local ; le modèle de réponse que vous choisissez avec `./scripts/setup-models.sh` | Un petit modèle d'embeddings local ; un modèle de chat que vous ajoutez avec `./scripts/self-host.sh models` | Les endpoints que vous indiquez dans `config` ; recherche par mots communs en attendant | Les endpoints que vous indiquez en paramètres du stack ; recherche par mots communs en attendant |
| Limites | Un processus ; recherche dense jusqu'à environ 50 000 fragments par périmètre de recherche, recherche textuelle uniquement au-delà | Une machine ; ajoutez des processus workers | L'API et les workers passent à l'échelle indépendamment | Identique à Kubernetes avec `VectorIndexUrl` ; sans cela, la limite de recherche dense du starter s'applique (environ 50 000 fragments par périmètre) |
| Guide | [Starter](docs/self-hosting.md#starter) | [Docker Compose](docs/self-hosting.md#docker-compose-one-machine) | [Kubernetes](docs/self-hosting.md#kubernetes) | [AWS](docs/self-hosting.md#aws) |

<details><summary>Plateformes prises en charge</summary>

| Plateforme | Starter et Compose | État |
|---|---|---|
| macOS, Apple Silicon, Docker Desktop | Oui | Exécuté par les mainteneurs (starter et Compose) |
| Linux x86-64 | Oui | Exécuté par le job CI quickstart à chaque modification |
| Linux arm64 | Oui | Image construite pour arm64 ; non testée de bout en bout |
| Windows 11 avec WSL 2 et Docker Desktop | Devrait fonctionner | Non testé. La CLI tourne dans WSL 2 ; elle n'a pas encore de build Windows natif ([docs/sdks.md](docs/sdks.md#cli)) |
| Windows 11 avec PowerShell et Docker Desktop (starter uniquement) | Devrait fonctionner | Un rapport externe pour le starter ; ni exécuté par les mainteneurs ni en CI |
| Kubernetes 1.28 ou ultérieur | Chart Helm | Généré et validé en CI ; la CI l'installe sur un cluster kind avec `values-minimal.yaml` uniquement |

</details>

## Mirabase Cloud

Mirabase Cloud exécute le même moteur et la même API en tant que service hébergé sur [mirabase.io](https://mirabase.io). Pour commencer, connectez-vous avec GitHub sur [console.mirabase.io](https://console.mirabase.io) et créez une clé API : les SDK, la CLI et l'installateur MCP se connectent à `https://api.mirabase.io` sauf si vous indiquez une autre adresse, et les clients MCP à `https://api.mirabase.io/mcp`. Le moteur n'envoie aucune télémétrie d'utilisation. Le document [docs/editions.md](docs/editions.md) détaille les différences entre l'auto-hébergement et le service hébergé. Un déploiement auto-hébergé n'est pas une version d'essai : il n'a aucun quota de stockage ni d'écritures mensuelles, sauf si vous en fixez un. Le code passe de l'un à l'autre sans changement ; les données ne passent que sous forme de fichiers, par un export et un import de Space, un transfert pas encore testé de bout en bout entre Mirabase Cloud et un moteur auto-hébergé ([ce qui est transféré](docs/editions.md#moving-data-between-deployments)).

## Intégrations

| Catégorie | Inclus |
|---|---|
| Clients d'agents | Serveur MCP sur `/mcp` ; configurations et installateur pour Claude Code, Codex, Cursor, Windsurf, VS Code et Claude Desktop ([integrations/mcp](integrations/mcp/)) ; plugin d'agent avec skills et hooks ([mirabase/skills](https://github.com/mirabase/skills)) |
| SDK | TypeScript (`@mirabase/sdk`), Python (`mirabase`), Go et une CLI Go qui monte et synchronise un Space ([docs/sdks.md](docs/sdks.md#cli)) |
| Frameworks TypeScript | Vercel AI SDK, LangChain.js, LangGraph.js, OpenAI Agents SDK, Mastra |
| Frameworks Python | LangChain, LangGraph, LlamaIndex, OpenAI Agents SDK, CrewAI |
| Exemples | Discussion avec vos fichiers, revue de branche, mémoire par utilisateur, assistant de recherche, mémoire pour un agent de code ([exemples](examples/README.md)) |

Voir [docs/sdks.md](docs/sdks.md) pour compiler les SDK et la CLI depuis ce dépôt cloné, et [integrations/README.md](integrations/README.md) pour les adaptateurs de frameworks.

## Étendre Mirabase

Mirabase peut être étendu par l'API HTTP (`/v2`, décrite par `GET /v2/openapi.yaml` et, pour les agents, par `GET /llms.txt`), le serveur MCP (`/mcp`, avec des jeux d'outils et une surface réduite sur `/mcp/lean`), des skills stockées dans un Space, le plugin Claude Code ([mirabase/skills](https://github.com/mirabase/skills), configuration dans [docs/mcp.md](docs/mcp.md#claude-code)), le flux de changements et les webhooks, ainsi que des plugins de fournisseurs de modèles ([docs/providers.md](docs/providers.md)). [docs/architecture.md](docs/architecture.md#extending-mirabase) donne les recettes et indique ce qui n'est pas encore extensible.

## Ce qui manque encore

Il s'agit d'une préversion : aucune version finale n'a encore été publiée depuis ce dépôt, la console des déploiements auto-hébergés est récente et l'API peut changer. La liste complète :

<details><summary>Ce qui manque aujourd'hui</summary>

- **Aucune version finale pour le moment.** La première sera la 0.11.0. D'ici là :
  - `@mirabase/sdk` 0.4.0 sur npm et `mirabase` 0.4.0 sur PyPI ont été publiés avant l'ouverture de ce dépôt et sont plus anciens que ce code. Compilez les SDK à partir de ce dépôt cloné ([docs/sdks.md](docs/sdks.md)).
  - La CLI et l'installateur MCP ont une version candidate sur npm : `npm install -g @mirabase/cli`, `npx @mirabase/mcp install`.
  - Les intégrations de frameworks et `@mirabase/migrate` ont des versions candidates 0.11.0 sur npm et PyPI. Ces paquets nécessitent un SDK 0.11 (une version candidate suffit), mais npm et PyPI n'ont que le SDK 0.4.0 : ils ne peuvent donc pas encore être installés depuis ces registres. `mirabase-openai-agents` n'est pas encore sur PyPI. Pour l'instant, compilez-les à partir de ce dépôt cloné ([integrations/README.md](integrations/README.md)).
  - Aucune image finale du moteur n'est encore publiée : les fichiers Compose la construisent depuis ce dépôt cloné.
- **La console des déploiements auto-hébergés est récente.** `mirabase web` sert sur votre machine la console de Mirabase Cloud, sans comptes, équipes ni facturation ([la console](docs/sdks.md#the-console)). Aucune CLI publiée ne la contient encore : d'ici la prochaine version, compilez la CLI depuis ce dépôt. Un binaire compilé sans le paquet de la console sert à la place un tableau de bord plus réduit.
- **Pas de commande de sauvegarde pour Kubernetes et AWS.** `./scripts/self-host.sh backup`, `restore` et `doctor` couvrent le starter et la pile sur une machine ; sur Kubernetes et AWS, sauvegardez avec les instantanés de votre fournisseur ([auto-hébergement](docs/self-hosting.md#backups)).
- **Cibles de déploiement non testées.** La CI installe le chart Helm sur un cluster kind avec `values-minimal.yaml` uniquement ; les autres valeurs, comme la configuration par défaut avec stockage objet et index vectoriel, n'ont pas encore été exécutées sur un cluster. Pour Windows, il n'existe qu'un rapport externe sur le starter ; ni les mainteneurs ni la CI ne l'exécutent.
- **Les benchmarks publiés sont des mesures antérieures.** Les chiffres figurant dans [docs/benchmarks.md](docs/benchmarks.md) ne respectent pas encore toutes les règles de [docs/measuring.md](docs/measuring.md) : les exécutions LoCoMo ne comportent pas de jeu réservé, et le harnais d'évaluation ainsi que les sorties par question ne sont pas encore dans ce dépôt. De nouvelles exécutions suivant la méthode les remplaceront.
- **Entre déploiements, seuls les fichiers sont transférés.** L'export d'un Space contient chaque fichier à son chemin, dans sa dernière version ; les mémoires, les textes et conversations ajoutés par `ingest` et l'historique des versions restent sur place, entre Mirabase Cloud et un moteur auto-hébergé comme entre deux déploiements auto-hébergés. Un transfert entre Mirabase Cloud et un moteur auto-hébergé n'a pas encore été testé de bout en bout ([docs/editions.md](docs/editions.md#moving-data-between-deployments)).
- **L'API est en pré-1.0** et peut changer entre versions mineures ([docs/versioning.md](docs/versioning.md)).

</details>

## Feuille de route et demandes de fonctionnalités

Dites-nous ce que nous devrions construire ensuite. La feuille de route publique sur [mirabase.io/roadmap](https://mirabase.io/roadmap) montre ce qui est en cours et ce qui est prévu ; le vote y ouvrira bientôt. D'ici là, soutenez une idée ou proposez-en une dans [Discussions > Ideas](https://github.com/mirabase/mirabase/discussions/categories/ideas). Les orientations déjà décidées sont dans [docs/roadmap.md](docs/roadmap.md).

- **Demander une fonctionnalité :** ouvrez une [feature request](https://github.com/mirabase/mirabase/issues/new?template=feature_request.yml). Décrivez d'abord le problème que vous cherchez à résoudre, puis ce que vous aimeriez que Mirabase fasse.
- **Encore une question ouverte ?** Lancez une discussion dans [Ideas](https://github.com/mirabase/mirabase/discussions/categories/ideas).
- Les changements de l'API publique ou du modèle de données passent par le processus `rfc` décrit dans [GOVERNANCE.md](GOVERNANCE.md).

## Contribuer

Les pull requests sont les bienvenues. Pour l'instant, une pull request approuvée est appliquée par un mainteneur puis fermée avec le label `landed`, et vous êtes crédité comme co-auteur ([pourquoi](CONTRIBUTING.md#how-approved-pull-requests-reach-main-for-now)). Consultez [CONTRIBUTING.md](CONTRIBUTING.md) pour savoir [où l'aide est la plus utile](CONTRIBUTING.md#where-help-is-most-wanted), ce que nous n'acceptons pas, la configuration, les tests à exécuter et le processus de revue ; [triage.md](docs/community/triage.md) indique sous quel délai les issues et les pull requests reçoivent une réponse. Si vous utilisez Claude Code ou Codex, il lit [AGENTS.md](AGENTS.md) : indiquez-lui ce que vous voulez développer, et il partira de l'architecture, des commandes et des règles de ce dépôt.

## Communauté

- Questions, idées et retours d'expérience : [Discussions](https://github.com/mirabase/mirabase/discussions)
- Bugs et demandes de fonctionnalités : [Issues](https://github.com/mirabase/mirabase/issues)
- Signalements de sécurité : [SECURITY.md](SECURITY.md), jamais dans une issue publique ; ce que le contenu stocké peut faire à un agent : [docs/security-model.md](docs/security-model.md)
- Discuter avec les utilisateurs et les mainteneurs : [Discord](https://discord.gg/6ABG3vbdn5)
- Jetons de design, composants et guide de style de mirabase.io et de la console : [mirabase/design-system](https://github.com/mirabase/design-system)
- Contribuer : [CONTRIBUTING.md](CONTRIBUTING.md) · [Code de conduite](CODE_OF_CONDUCT.md) · [Gouvernance](GOVERNANCE.md)
- Si Mirabase vous est utile, ajoutez une étoile au dépôt : cela aide d'autres personnes à le trouver

## Licence

[Apache License 2.0](LICENSE). Voir aussi [NOTICE](NOTICE). La licence ne couvre pas le nom ni le logo Mirabase : voir [TRADEMARKS.md](TRADEMARKS.md).
