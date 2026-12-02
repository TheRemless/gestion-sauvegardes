# Sauvegardes de la base Gestion

Chaque nuit à 2 h (heure de Bangkok), une GitHub Action sauvegarde toute la base de Gestion (gestion.zwaldtravelplanner.com) et range le fichier chiffré sur la branche **`sauvegardes`** de ce dépôt (le code reste sur `main`). On garde les 30 dernières sauvegardes quotidiennes, plus une par mois sur les 12 derniers mois.

- **Historique.** À chaque passage, la branche `sauvegardes` est remplacée par un seul commit qui ne contient que les sauvegardes en cours : le dépôt ne grossit plus. Jusqu'au 2.12.2026, les sauvegardes étaient sur `main` ; ces anciennes versions restent dans l'historique de `main`. La copie complète du dépôt à cette date (52 commits) est sur le Mac de Jérémy, dans `~/Documents/Sauvegardes Gestion/depot-gestion-sauvegardes-2026-12-02.git`.

- **Chiffrement.** Chaque fichier `gestion-AAAA-MM-JJ.gsb` est chiffré en AES-256-GCM avec la phrase de chiffrement. Sans cette phrase, il est illisible, y compris pour quelqu'un qui accède à ce dépôt.
- **Contenu.** Toutes les tables de Gestion, les comptes de connexion et la liste des fichiers joints. Les fichiers eux-mêmes (photos, PDF, vocaux WhatsApp) sont sauvegardés à part, dans Cloudflare R2 (voir plus bas).
- **Accès à la base.** Le rôle `sauvegarde_gestion` (migration 66 de Gestion) n'a aucun droit sur les tables. Il ne peut qu'appeler les fonctions de sauvegarde et noter son résultat.
- **Alerte.** La réussite n'est notée dans Gestion qu'une fois le fichier rangé sur la branche. Si aucune sauvegarde n'a réussi depuis plus de 30 heures, Gestion affiche un bandeau rouge aux administrateurs. GitHub envoie aussi un e-mail à chaque passage en échec.

## La phrase de chiffrement

Elle est gardée à trois endroits :
1. dans le gestionnaire de mots de passe de Jérémy (entrée « Sauvegardes Gestion ») ;
2. sur papier, chez Jérémy ;
3. dans le secret `SAUVEGARDE_PHRASE` de ce dépôt. GitHub s'en sert pour chiffrer, mais personne ne peut la relire.

**Sans la phrase, aucune restauration n'est possible.** Si elle doit changer un jour, gardez l'ancienne aussi : les anciennes sauvegardes restent chiffrées avec elle.

## Lancer une sauvegarde à la main

Onglet **Actions**, « Sauvegarde Gestion », bouton **Run workflow**. Le journal donne le nombre de lignes et le nom du fichier, jamais une donnée.

## Restaurer

Il faut un ordinateur avec Node 20 ou plus et la phrase de chiffrement.

1. **Récupérer le dépôt.**
   ```bash
   git clone https://github.com/TheRemless/gestion-sauvegardes.git && cd gestion-sauvegardes
   git clone -b sauvegardes --depth 1 https://github.com/TheRemless/gestion-sauvegardes.git sauvegardes
   ```
2. **Vérifier le fichier.** La commande déchiffre la sauvegarde, contrôle son contenu et affiche le nombre de lignes par table. Elle ne touche à aucune base. Sur un Mac où la phrase est dans le trousseau (« Sauvegardes Gestion »), elle la lit toute seule. Sinon, tapez-la sans qu'elle s'affiche :
   ```bash
   read -rs "GESTION_SAUVEGARDE_PHRASE?Phrase : " && export GESTION_SAUVEGARDE_PHRASE && echo
   node outils/restaurer.mjs sauvegardes/gestion-2026-11-22.gsb
   ```
3. **Écrire le script de rechargement.** Ce fichier contient des données personnelles en clair : supprimez-le après usage.
   ```bash
   node outils/restaurer.mjs sauvegardes/gestion-2026-11-22.gsb --sql restauration.sql
   ```
4. **Recharger la base.** Le schéma doit exister avant les données : sur une base neuve, appliquez d'abord le schéma et les migrations de Gestion (dépôt Site_Anais, `docs/gestion/`). Exécutez ensuite `restauration.sql` sur la base à reconstruire. **Il vide les tables avant de les recharger** : ne l'exécutez jamais sur une base en service dont vous voulez garder le contenu.
5. Supprimez `restauration.sql` et effacez la phrase de la session : `unset GESTION_SAUVEGARDE_PHRASE`.

Le détail de l'étape 4 (ordre du schéma, comptes, séquences) est dans `docs/gestion/sauvegarde/README.md` du dépôt Site_Anais.

## Fichiers joints (Cloudflare R2)

Chaque nuit, le job « fichiers » du même workflow copie les fichiers joints de Gestion (tous les buckets du stockage Supabase, dont `whatsapp`) dans un bucket Cloudflare R2. Il ne passe pas par ce dépôt.

- **Incrémental.** Seuls les fichiers nouveaux ou modifiés depuis la veille sont téléchargés. Un même contenu n'est envoyé qu'une fois.
- **Chiffré.** Chaque fichier est chiffré avec la même phrase que la base et rangé sous `fichiers/objets/<empreinte>` : aucun nom de fichier ni de client n'apparaît dans R2.
- **Manifeste.** Chaque passage écrit `fichiers/manifestes/gestion-AAAA-MM-JJ.gsb` (chiffré), qui relie chaque chemin d'origine à son objet. `fichiers/index.json` en liste 30 quotidiens + 12 mensuels, comme la base. Rien n'est jamais supprimé de R2, ni manifeste ni objet : un fichier effacé dans Gestion reste restaurable depuis un ancien manifeste. Chaque nuit, la présence dans R2 des fichiers repris est contrôlée, et un fichier manquant est renvoyé.
- **Suivi.** `fichiers/index.json` donne la date du dernier succès et les compteurs, sans aucune donnée personnelle. Un passage en échec fait échouer le job et GitHub envoie un e-mail. Le bandeau de Gestion ne couvre pas encore les fichiers (il demanderait une migration).
- **Pas encore configuré ?** Tant qu'un des secrets ci-dessous manque, le job l'écrit dans son journal et s'arrête sans erreur.

Secrets du dépôt, en plus de `SAUVEGARDE_DB_MOT_DE_PASSE` et `SAUVEGARDE_PHRASE` :

| Secret | Contenu |
|---|---|
| `SUPABASE_STOCKAGE_CLE` | clé Supabase qui peut lire le stockage du projet |
| `R2_COMPTE` | identifiant du compte Cloudflare |
| `R2_CLE_ID` | identifiant de la clé d'accès du jeton R2 |
| `R2_CLE_SECRETE` | clé secrète du jeton R2 |
| `R2_BUCKET` | nom du bucket R2 |

### Vérifier ou restaurer les fichiers

Chaque dimanche, le workflow « Vérification des fichiers joints » relit et contrôle tous les fichiers du dernier manifeste (lançable aussi à la main depuis l'onglet Actions). Sur un ordinateur :

Avec les variables `R2_COMPTE`, `R2_CLE_ID`, `R2_CLE_SECRETE` et `R2_BUCKET` dans la session (un jeton R2 en lecture suffit) et la phrase dans le trousseau ou dans `GESTION_SAUVEGARDE_PHRASE` :

```bash
node outils/restaurer-fichiers.mjs                       # relit, déchiffre et contrôle chaque fichier du dernier manifeste
node outils/restaurer-fichiers.mjs --date 2026-12-02     # même chose pour un autre jour
node outils/restaurer-fichiers.mjs --vers restauration   # écrit aussi les fichiers en clair dans restauration/<bucket>/<chemin>
```

Les fichiers écrits contiennent des données personnelles : supprimez-les après usage. Pour les remettre dans Supabase, envoyez-les dans les buckets du même nom, au même chemin (le chemin est celui que la base connaît).

Les essais (`npm test`) tournent sur un stockage factice : faux Storage Supabase et faux R2 en local, aucune donnée réelle.
