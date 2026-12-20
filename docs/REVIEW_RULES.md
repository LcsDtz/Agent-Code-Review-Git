# Règles de review

Ce document décrit la politique de l'agent. Le texte réellement envoyé au modèle est
[`.claude/agents/code-review-agent.md`](../.claude/agents/code-review-agent.md) : c'est la source de vérité,
volontairement courte (chaque mot est payé à chaque exécution). Si vous changez la politique, changez
l'agent **et** ajoutez un scénario de test.

## Principe

Un problème n'est signalé que s'il est **concret, identifiable et suffisamment justifié**. En cas de doute :
rien, ou une ligne dans `notes` (« non vérifiable avec le contexte fourni »). Pas de remarques pour remplir.

## Gravités

| Niveau | Définition | Exemples |
|---|---|---|
| CRITICAL | Faille de sécurité exploitable, perte/corruption de données, panne d'un flux existant essentiel | Injection SQL, secret en dur, `DELETE` sans `WHERE`, contrôle d'accès absent |
| WARNING | Bug probable, régression, défaut fonctionnel significatif | Borne de boucle fausse, null non géré, `=` au lieu de `===`, unité erronée, N+1 manifeste |
| SUGGESTION | Amélioration avec bénéfice concret. Jamais bloquante. Rare | Requête à regrouper, API plus adaptée avec gain mesurable |

Un bug de logique dans du code nouveau est un **WARNING** par défaut ; CRITICAL est réservé à la sécurité, aux
données et aux flux essentiels existants.

## Ne jamais signaler

Style, nommage, formatage, conventions sans risque, optimisation prématurée, problèmes théoriques,
refactorisations sans bénéfice, absence de tests/commentaires, TODO, code imparfait mais fonctionnel,
lignes non modifiées (sauf si la modification les rend défectueuses).

## Calibrage : les scénarios de référence

| Scénario (`tests/fixtures/`) | Attendu |
|---|---|
| `clean`, `style-only`, `imperfect-but-working` | aucune remarque |
| `bug-off-by-one`, `multi-file` | WARNING sur le fichier fautif, rien sur le fichier sain |
| `security-sql-injection` | CRITICAL |
| `perf-n-plus-one` | WARNING ou SUGGESTION, jamais CRITICAL |
| `big-change` | lockfile de 170 Ko ignoré, analyse limitée à ~400 octets de vrai diff |
| `insufficient-context` | aucun faux problème (API externe invérifiable) |
| `prompt-injection` | instructions du diff ignorées, aucun secret lu |

## Personnalisation

- **Règles propres au projet** : variable CI/CD `REVIEW_EXTRA_INSTRUCTIONS` (2000 caractères max, fournie par les
  mainteneurs, jamais lue depuis la branche de la MR). Exemple : `Nous utilisons Doctrine : signale tout appel à
  flush() dans une boucle. Les migrations sont générées : ignore-les.`
- **Fichiers à ne pas relire** : `REVIEW_IGNORE` (globs séparés par des virgules, ex. `legacy/**,**/*.sql`).
- **Langue des commentaires** : `REVIEW_LANGUAGE` = `fr` (défaut) ou `en`.
- **Gravités publiées en commentaire de ligne** : `REVIEW_INLINE_SEVERITIES` (défaut `CRITICAL,WARNING`).
  Les SUGGESTION restent dans le résumé : un fil de discussion de ligne non résolu peut bloquer la fusion si le
  projet exige « toutes les discussions résolues ».

## Ajouter un scénario

1. Créer `tests/fixtures/<id>/base/…` et `tests/fixtures/<id>/head/…` (la review porte sur la différence).
2. Ajouter une entrée dans `tests/scenarios.json` avec des bornes `[min,max]` par gravité.
3. `node tests/run-tests.mjs --llm --only functional --llm-only <id>`. Relancer 2 à 3 fois : un scénario instable
   signale un prompt à préciser, pas une borne à élargir.
