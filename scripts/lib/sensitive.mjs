// Fichiers susceptibles de contenir des secrets. Liste unique, utilisée à deux endroits :
//  1. règles de refus passées à Claude Code (outils Read/Grep/Glob) : l'agent ne peut pas les ouvrir ;
//  2. filtre du diff : le contenu de ces fichiers n'est jamais envoyé au modèle.
//
// Volontairement précis : .env.example / .env.dist / .env.sample (modèles sans valeur) et les fichiers
// ordinaires (credentials.service.ts, secrets.md…) restent lisibles.

export const SENSITIVE_GLOBS = [
  // Variables d'environnement (Symfony, Laravel, Node…)
  '**/.env', '**/.env.local', '**/.env.local.php', '**/.env.*.local', '**/.env.prod', '**/.env.prod.*',
  '**/.env.production', '**/.env.staging', '**/.env.stage', '**/.env.dev', '**/.env.development', '**/.env.test',
  '**/.env.secrets', '**/.envrc',
  // Secrets applicatifs
  '**/config/secrets/**', '**/secrets/**', '**/secrets.json', '**/secrets.yml', '**/secrets.yaml',
  '**/credentials.json', '**/credentials.yml', '**/credentials.yaml', '**/credentials', '**/service-account*.json',
  '**/*.tfvars', '**/*.tfstate', '**/wp-config.php', '**/.htpasswd',
  // Clés, certificats, magasins de clés
  '**/id_rsa*', '**/id_ed25519*', '**/id_ecdsa*', '**/id_dsa*',
  '**/*.pem', '**/*.key', '**/*.p12', '**/*.pfx', '**/*.jks', '**/*.keystore', '**/*.ppk', '**/*.crt', '**/*.cer',
  // Identifiants d'outils
  '**/.npmrc', '**/.pypirc', '**/.netrc', '**/.pgpass', '**/.git-credentials', '**/.git/config',
  '**/.aws/**', '**/.docker/config.json', '**/.kube/config', '**/kubeconfig',
];

// Règles `Read(...)` : GitLab/Claude Code appliquent ces refus aussi à Grep et Glob.
export const READ_DENY_RULES = SENSITIVE_GLOBS.map((g) => `Read(${g})`);
