# Agent Code Review Git

> 🎯 **Pourquoi cet agent ?** Une relecture de Merge Request attend souvent un collègue disponible, et les bugs évidents passent parfois entre les mailles. Cet agent donne à la demande un premier avis limité aux problèmes concrets.
>
> Présenté sur mon [portfolio](https://lucas-dentz-portfolio.vercel.app).

Agent de code review pour Merge Requests **GitLab**, basé sur Claude Code. **Il ne s'exécute que lorsqu'un
développeur clique sur Play** dans le pipeline de la MR. Il lit le diff, signale uniquement les problèmes
concrets (bugs, régressions, failles, performance manifeste), publie le résultat dans la MR, et ne modifie
jamais le code.

> Ce dépôt GitHub héberge le code de l'agent ; il est conçu pour être utilisé **depuis GitLab CI** (il y est
> copié ou miroité, puis son image Docker est référencée par le job). Rien ici ne s'exécute sur GitHub.

**Sommaire** : [Fonctionnement](#fonctionnement) · [Installation](#installation) · [Lancer une analyse](#lancer-une-analyse) ·
[Garanties de non-blocage](#garanties-de-non-blocage) · [Prérequis GitLab](#prérequis-gitlab-à-connaître) ·
[Forks](#merge-requests-de-forks-limitation-volontaire) · [Confidentialité](#confidentialité--ce-qui-est-transmis-à-anthropic) ·
[Image et permissions](#image-et-permissions) · [Coûts et limites](#coûts-et-limites) · [Tests](#tests) · [Personnalisation](#personnalisation)

**État de validation** : 68 tests PASS (dont 10 scénarios et 7 tests de protection des secrets avec un vrai Claude),
0 FAIL. **Non validé sur une instance GitLab réelle ni via Docker** : voir « Validation sur GitLab » et « Tests ».

## Démarrage rapide

```powershell
node tests/run-tests.mjs                              # tests hors-ligne, aucun coût
node scripts/review.mjs --local --base main --head HEAD   # essai local (REVIEW_BARE=0 si connexion claude.ai)
```

Prérequis : Node ≥ 20, git, Claude Code (`npm i -g @anthropic-ai/claude-code`). Aucune dépendance npm.

## Fonctionnement

```
Clic sur Play ─▶ job `code-review` (image figée, hors code de la MR)
   1. API GitLab : version ACTUELLE de la MR (diff_refs) ─ pas celle du pipeline s'il est ancien
   2. liste des fichiers modifiés (sans contenu), filtrage (lockfiles, binaires, minifiés, vendor, fichiers
      sensibles…), puis lecture du diff fichier par fichier jusqu'au budget de taille (le reste n'est pas chargé)
   2b. détection de secrets : valeurs masquées avant envoi, remarque CRITICAL générée localement
   3. claude -p --bare : agent en lecture seule (Read/Grep/Glob), sans aucun secret GitLab,
      avec refus d'accès aux fichiers sensibles (.env, clés, config/secrets…)
   4. Publication : commentaires de ligne (CRITICAL/WARNING) + un résumé unique, mis à jour à chaque relance
   5. Artefacts : review-output/review-report.{md,json}, review-metrics.json
```

| Fichier | Rôle |
|---|---|
| `.claude/agents/code-review-agent.md` | Prompt de l'agent (`model: inherit`, outils en lecture seule) |
| `gitlab/code-review-job.yml` | Job GitLab CI manuel |
| `scripts/review.mjs` + `scripts/lib/*` | Orchestration (Node ≥ 20, **aucune dépendance npm**) |
| `Dockerfile` | Image du job : Node + Claude Code + scripts |
| `docs/REVIEW_RULES.md` | Politique de review, calibrage, personnalisation |
| `tests/` | Runner PASS/FAIL/ERROR/SKIPPED, fixtures, scénarios |

Choix de conception : pas de Skill, pas de hook, pas de serveur MCP. Le diff est fourni dans le prompt (l'agent
n'a pas besoin de `git` ni de Bash) ; il ne lit le dépôt (Read/Grep/Glob) que pour lever un doute précis.

## Installation

### 1. Construire l'image du job

```powershell
docker build --build-arg CLAUDE_CODE_VERSION=<version> -t registry.example.com/groupe/code-review-agent:1.0.0 .
docker push registry.example.com/groupe/code-review-agent:1.0.0
```

Les scripts viennent de l'image, **jamais de la branche de la MR** : une MR ne peut donc pas modifier le code
qui détient vos secrets. Épinglez `CLAUDE_CODE_VERSION`.

### 2. Inclure le job dans le projet à relire

```yaml
include:
  - project: 'groupe/code-review-agent'
    ref: 'v1.0.0'                      # tag figé
    file: '/gitlab/code-review-job.yml'
```

### 3. Variables CI/CD (Settings ▸ CI/CD ▸ Variables, cocher « Masquer la variable »)

| Variable | Obligatoire | Contenu |
|---|---|---|
| `REVIEW_IMAGE` | oui | Image construite à l'étape 1 |
| `ANTHROPIC_API_KEY` | oui | Clé API **dédiée** à ce job, avec plafond de dépense. (Bedrock/Vertex : `CLAUDE_CODE_USE_BEDROCK` / `CLAUDE_CODE_USE_VERTEX` et leurs identifiants) |
| `GITLAB_REVIEW_TOKEN` | oui | **Project Access Token**, rôle **Reporter**, scope **`api`** |

Permissions GitLab minimales : GitLab n'offre pas de scope « commenter seulement » ; `api` est le plus petit
scope qui permet de publier des notes. Le rôle Reporter limite le reste : pas de push, pas de merge, pas de
changement de réglages. Le script n'appelle que 4 endpoints sur la MR (lire la MR, lire ses discussions, créer une
note/discussion, modifier sa propre note de résumé) : c'est vérifié par un test, mais c'est la limite du code, pas du
token (un token `api` Reporter peut techniquement faire plus). Le token n'est **jamais** transmis au processus Claude (liste blanche d'environnement,
vérifiée par un test) et n'est utilisé que pour l'API GitLab. `CI_JOB_TOKEN` n'est pas utilisé (à ma connaissance
il n'autorise pas l'écriture de notes de MR ; non vérifié sur une instance réelle).

> ⚠ Limite réelle : une variable CI/CD non protégée est lisible par quiconque peut pousser une branche avec un
> `.gitlab-ci.yml` modifié. D'où : clé API dédiée et plafonnée, token Reporter sur ce seul projet, expiration
> courte, rotation régulière.

### Réglages optionnels

| Variable | Défaut | Rôle |
|---|---|---|
| `REVIEW_MAX_DIFF_BYTES` | 150000 | Taille max du diff envoyé (≈ 40 k tokens) |
| `REVIEW_MAX_FILE_BYTES` | 40000 | Taille max par fichier ; au-delà, analyse partielle signalée |
| `REVIEW_MAX_FILES` | 200 | Nombre max de fichiers analysés ; les autres sont listés comme non analysés |
| `REVIEW_MAX_BUDGET_USD` | 1.0 | Plafond de dépense d'une exécution (`--max-budget-usd`) |
| `REVIEW_TIMEOUT_SEC` | 600 | Délai max de l'appel Claude |
| `REVIEW_MAX_FINDINGS` | 20 | Nombre max de remarques publiées |
| `REVIEW_CONTEXT_LINES` | 4 | Lignes de contexte autour des modifications |
| `REVIEW_MODEL` | *(vide)* | Vide = modèle par défaut de Claude Code (`inherit`). À définir seulement pour en imposer un |
| `REVIEW_LANGUAGE` | `fr` | `fr` ou `en` |
| `REVIEW_IGNORE` | | Globs supplémentaires à ignorer |
| `REVIEW_EXTRA_INSTRUCTIONS` | | Règles propres au projet |
| `REVIEW_INLINE_SEVERITIES` | `CRITICAL,WARNING` | Gravités publiées en commentaire de ligne. **Absente** : défaut. **Définie** : exactement ces niveaux. **Vide ou `none`** : aucun commentaire de ligne (tout dans le résumé). Un nom inconnu est ignoré |
| `REVIEW_DRY_RUN` | | `1` : analyse sans rien publier (logs + artefacts seulement) |
| `REVIEW_CLAUDE_ENV_PASSTHROUGH` | | Noms de variables supplémentaires à transmettre à Claude (proxy…) |

## Lancer une analyse

1. Ouvrez la Merge Request ▸ onglet **Pipelines** (ou le pipeline depuis l'en-tête de la MR).
2. Dans le pipeline, le job **`code-review`** apparaît en attente (icône ⏵ « manual »). Cliquez sur **Play**.
3. Le résumé apparaît dans la discussion de la MR ; les remarques CRITICAL/WARNING sont rattachées aux lignes
   (onglet **Changes**). Le rapport complet reste dans les logs du job et l'artefact `review-output/`.

**Après de nouveaux commits** : un nouveau pipeline de MR est créé à chaque push, avec un nouveau job
`code-review` en attente. Cliquez sur Play dans le dernier pipeline (ou **Retry** sur un ancien job : c'est la
version *actuelle* de la MR qui est analysée, pas celle du pipeline, et un avertissement l'indique dans les logs).
Le résumé existant est mis à jour ; un commentaire de ligne identique (même fichier, ligne et gravité) n'est pas
republié.

Ce qui ne déclenche **jamais** la review : ouverture de la MR, nouveau commit, merge, planification.

## Garanties de non-blocage

- `when: manual` + `allow_failure: true` : un job non lancé ne bloque ni le pipeline ni la fusion ; un job en
  échec s'affiche en orange sans bloquer.
- `needs: []` : indépendant des jobs de build et de test.
- L'agent n'a pas Bash ni Edit/Write, et le token n'a ni push ni merge.
- ⚠ Si le projet exige **« Toutes les discussions doivent être résolues »**, un commentaire de ligne non résolu
  bloque la fusion tant qu'il n'est pas résolu : c'est pourquoi les SUGGESTION n'ouvrent jamais de fil. Un faux
  positif WARNING se résout d'un clic. Pour ne rien ouvrir de résoluble : `REVIEW_INLINE_SEVERITIES: ""` dans la
  section `variables:` du `.gitlab-ci.yml` (l'interface GitLab peut refuser une valeur vide : utilisez alors
  `none`). Tout va alors dans le résumé.

## Prérequis GitLab à connaître

- Le job n'existe que dans les **pipelines de Merge Request**. Si vos autres jobs n'ont pas de règle
  `merge_request_event`, GitLab peut créer, à côté du pipeline de branche, un pipeline de MR qui ne contient que ce
  job. Pour éviter les doublons, ajoutez un `workflow:rules` (modèle « Branch pipelines + MR pipelines » de la
  documentation GitLab) ou migrez vos jobs vers les pipelines de MR.
- Clone superficiel : le job récupère lui-même les commits `base`/`head` de la MR (`GIT_DEPTH: 50` suffit).

## Merge Requests de forks (limitation volontaire)

GitLab exécute en général le pipeline d'une MR de fork **dans le projet source** (le fork), où les variables
CI/CD du projet cible — dont `ANTHROPIC_API_KEY` et `GITLAB_REVIEW_TOKEN` — ne sont pas disponibles, et où
`CI_PROJECT_ID` désigne le fork. Le job détecte ce cas (`CI_MERGE_REQUEST_PROJECT_ID` ≠ `CI_PROJECT_ID`) et
**s'arrête avec un message explicite, sans appel API ni secret**. Il ne contourne pas la protection de GitLab :
n'exposez pas ces variables aux forks, et ne passez pas les variables en « disponibles pour les forks ».

Si votre instance exécute le pipeline dans le projet cible (fonction « pipelines parents pour les MR de forks »,
déclenchée par un membre autorisé), le job fonctionne : le code du fork n'est **jamais exécuté** (lecture du diff
par `git`, agent en lecture seule, sans Bash), mais son contenu est envoyé à Anthropic (voir ci-dessous).
Comportement des forks non vérifié sur une instance réelle : à confirmer avant d'ouvrir la review aux contributeurs externes.

## Confidentialité : ce qui est transmis à Anthropic

- **Le diff analysé et le contexte lu par l'agent sont envoyés à l'API Anthropic** : lignes modifiées (avec quelques
  lignes de contexte), noms de fichiers, titre et branches de la MR, et les extraits de fichiers que l'agent choisit
  de lire (Read/Grep/Glob) pour lever un doute. Le code n'est pas traité localement.
- **Ne sont pas transmis** : les fichiers ignorés (lockfiles, binaires, `vendor/`, `node_modules/`, `REVIEW_IGNORE`…),
  le contenu des fichiers sensibles (voir ci-dessous), les variables CI/CD, les tokens GitLab, le reste du dépôt
  non lu par l'agent, ainsi que la partie d'un diff au-delà des limites de taille.
- **Secrets** : l'agent ne peut pas ouvrir les fichiers sensibles et les secrets détectés dans le diff sont masqués
  avant envoi (voir ci-dessous). Cette protection est **heuristique** : un secret au format inhabituel, dans un
  fichier ordinaire, peut passer. Elle ne remplace ni un scanner de secrets dédié, ni la revue humaine.
- **Conservation et usage des données** : ils dépendent de votre configuration de l'API (organisation, rétention,
  options zéro-rétention, fournisseur Bedrock/Vertex) et des conditions applicables à votre compte Anthropic. Ce
  projet ne fournit aucune garantie à ce sujet : consultez les conditions et la politique de confidentialité
  d'Anthropic (ou de votre fournisseur cloud) qui s'appliquent à votre compte.
- **À faire avant activation** : vérifier que l'envoi du code de ce projet à un prestataire d'IA est autorisé par les
  règles de votre entreprise, vos contrats clients et la réglementation applicable (RGPD, secret des affaires,
  export). En cas de doute, ne pas activer le job sur les projets sensibles.

### Fichiers sensibles et secrets (comportement prudent)

1. **Lecture interdite à l'agent** : règles de refus Claude Code appliquées à Read, Grep et Glob pour `.env` et ses
   variantes d'environnement (`.env.local`, `.env.local.php`, `.env.prod`, `.env.production`, `.env.*.local`…),
   `config/secrets/`, `secrets/`, `credentials.json`, `secrets.json`, `id_rsa`, `id_ed25519`, `*.pem`, `*.key`,
   `*.p12`, `*.pfx`, `*.jks`, `*.crt`, `.npmrc`, `.netrc`, `.aws/`, `*.tfvars`… (liste : `scripts/lib/sensitive.mjs`).
   Les modèles `.env.example` / `.env.dist` et les fichiers ordinaires (`credentials.service.ts`) restent lisibles.
   C'est vérifié avec un vrai Claude (tests `security`), avec un témoin sans règles qui, lui, laisse fuiter.
2. **Contenu jamais envoyé** : si un fichier sensible apparaît dans le diff (ex. `.env` modifié), son contenu n'est
   pas transmis ; il est listé « non analysé : fichier sensible ».
3. **Masquage** : clés privées, tokens (GitLab, GitHub, Slack, Anthropic…), clés AWS/Google, JWT, identifiants dans
   les URL et affectations `password/secret/token/api_key = "valeur"` (≥ 12 caractères, hors espaces réservés) sont
   remplacés par `[SECRET MASQUÉ]` avant envoi.
4. **Signalement** : chaque secret détecté dans une ligne **ajoutée** devient une remarque CRITICAL générée
   localement (type, fichier, ligne). **La valeur n'apparaît jamais** dans les logs, commentaires ni artefacts (un
   second masquage s'applique à toute sortie). Une fois committé, un secret est à révoquer, même retiré ensuite.

## Image et permissions

L'image s'exécute en utilisateur **non-root** (`USER node`). Le dépôt cloné par le runner appartient souvent à un
autre uid : l'image déclare donc `safe.directory` pour git (le job ne modifie jamais le dépôt). Le rapport est écrit
dans `review-output/` du dossier de build : si le runner ne donne pas à l'uid 1000 le droit d'y écrire, le job le
dit explicitement (« artefacts non écrits… »), imprime le rapport dans les logs, publie quand même la review et
termine en erreur non bloquante (job orange). Solutions : régler le runner pour que le dossier de build soit
inscriptible, ou construire l'image avec l'uid du runner. Aucune de ces situations ne bloque la MR.

Non vérifié ici : le comportement réel du runner (propriétaire du dossier de build) et la construction de l'image,
le daemon Docker de cette machine n'étant pas démarré (test `--docker` SKIPPED).

## Coûts et limites

Mesures réelles (10 scénarios, `tests/cost-report.md`, Claude Code 2.1.353, modèle par défaut, MR de 400 octets à
1 200 octets de diff) : **0,004 à 0,011 $ et 1 à 4 s par review**, 0,05 $ au total pour les 10 (coût « liste » rapporté par le CLI ; connecté en abonnement, rien n'est facturé à l'unité). Ces MR sont minuscules :
le coût croît avec le diff (≈ 150 ko plafonnés ≈ 40 k tokens d'entrée) et avec le nombre de lectures de contexte.
Plafonds : `REVIEW_MAX_DIFF_BYTES`, `REVIEW_MAX_BUDGET_USD`, `REVIEW_TIMEOUT_SEC`. Un diff entièrement ignoré
(lockfiles seuls) n'appelle pas Claude du tout.

Limites assumées :
- Une MR trop grosse est analysée **partiellement** ; chaque fichier non analysé ou tronqué est listé dans le
  commentaire (jamais de fausse couverture). Les fichiers supprimés ne sont pas relus ligne à ligne.
- Une seule passe, pas de recoupement multi-agents : un défaut subtil peut échapper. L'agent privilégie le
  silence au faux positif.
- Pas d'exécution de code ni de tests : la review est statique.
- Les commentaires de ligne ne sont posés que sur des **lignes ajoutées** ; sinon la remarque passe dans le résumé.
- Déduplication des commentaires de ligne (signature cachée dans chaque commentaire, aucun stockage externe) :
  gravité + fichier + **texte de la ligne commentée** + mots-clés du problème. Même problème, même ligne, même
  texte (même si le modèle le reformule ou si la ligne a seulement changé de numéro) : pas de republication.
  Problème différent sur la même ligne : nouveau commentaire. Ligne modifiée : nouveau commentaire (l'ancien fil
  devient « obsolète » dans GitLab). Heuristique : une reformulation très éloignée peut produire un doublon.
- Le modèle n'est pas imposé : en CI, `inherit` revient au modèle par défaut de la version installée de Claude
  Code. Pour une exécution reproductible, définissez `REVIEW_MODEL`.
- `--json-schema` est transmis, mais la version testée (2.1.353) ne renvoyait pas de `structured_output` : le
  format JSON est donc imposé par le prompt, lu de façon tolérante, et toute remarque incomplète est écartée
  (et comptée dans le résumé).

## Tests

```powershell
node tests/run-tests.mjs          # hors-ligne : routage, publication, sécurité (aucun coût)
node tests/run-tests.mjs --llm    # + 10 scénarios et 7 tests de protection des secrets avec un vrai Claude (génère tests/cost-report.md)
node tests/run-tests.mjs --docker # + construction de l'image et exécution en non-root (exige un daemon Docker)
```

Statuts : **PASS**, **FAIL** (comportement incorrect), **ERROR** (erreur technique), **SKIPPED** (non exécuté, avec
la raison ; jamais compté comme réussi). Les tests de publication utilisent un faux serveur GitLab HTTP et un
faux `claude` : ils exécutent le vrai `review.mjs` de bout en bout. Sans `ANTHROPIC_API_KEY` (connexion claude.ai
locale), les scénarios fonctionnels passent en `REVIEW_BARE=0` ; fixez `CLAUDE_BIN` si `claude` n'est pas dans le PATH
(sous Windows : le `claude.exe` du paquet npm).

### Validation sur GitLab (non automatisée)

Aucune instance GitLab n'était disponible lors du développement : ces points sont **SKIPPED** dans le runner et à
vérifier une fois sur un projet réel. Avec `GITLAB_E2E_URL`, `GITLAB_E2E_TOKEN` et `GITLAB_E2E_PROJECT`, le test
« CI Lint » valide la syntaxe du job auprès de GitLab.

1. Ouvrir une MR : le pipeline de MR contient `code-review` à l'état *manual*, sans démarrer.
2. Pousser un commit : le nouveau pipeline contient un nouveau job manuel, non démarré.
3. Cliquer Play : le log indique le bon intervalle `base..head`, le résumé apparaît, les commentaires sont dans *Changes*.
4. Pousser un commit, relancer : le résumé est mis à jour, pas de doublon de commentaire identique.
5. Forcer une erreur (clé API invalide) : le job est orange, la MR reste fusionnable.

## Personnalisation

Voir [`docs/REVIEW_RULES.md`](docs/REVIEW_RULES.md) : règles du projet (`REVIEW_EXTRA_INSTRUCTIONS`), fichiers
ignorés, langue, gravités publiées, ajout de scénarios. Pour modifier le comportement de fond, éditez
`.claude/agents/code-review-agent.md` puis relancez `node tests/run-tests.mjs --llm` (2 à 3 fois : le modèle n'est
pas déterministe).

L'agent est aussi utilisable en local : `node scripts/review.mjs --local --base main --head HEAD`
(`REVIEW_BARE=0` si vous êtes connecté via claude.ai plutôt qu'avec une clé API).
