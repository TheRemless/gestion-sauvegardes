// Vérification et restauration des fichiers joints sauvegardés dans R2. Ne touche ni à la base ni au stockage Supabase.
//
//   node outils/restaurer-fichiers.mjs                         vérifie le dernier manifeste : chaque fichier est relu dans R2, déchiffré et contrôlé
//   node outils/restaurer-fichiers.mjs --date 2026-12-02       même chose pour le manifeste de ce jour
//   node outils/restaurer-fichiers.mjs --vers dossier          vérifie et écrit les fichiers en clair dans dossier/<bucket>/<chemin> (données personnelles)
//
// Accès R2 : variables R2_COMPTE, R2_CLE_ID, R2_CLE_SECRETE, R2_BUCKET (un jeton en lecture suffit). Phrase : trousseau macOS (service
// « Sauvegardes Gestion ») ou variable GESTION_SAUVEGARDE_PHRASE, comme restaurer.mjs.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { clientR2, lireIndex, lireManifeste, verifierFichiers } from "./fichiers-lib.mjs";

const args = process.argv.slice(2);
const valeur = (nom) => (args.indexOf(nom) >= 0 ? args[args.indexOf(nom) + 1] : null);
const jour = valeur("--date");
const vers = valeur("--vers");
if ((args.includes("--date") && !jour) || (args.includes("--vers") && !vers)) {
  console.error("Usage : node outils/restaurer-fichiers.mjs [--date AAAA-MM-JJ] [--vers dossier]");
  process.exit(2);
}
const phrase =
  process.env.GESTION_SAUVEGARDE_PHRASE || process.env.SAUVEGARDE_PHRASE || execFileSync("/usr/bin/security", ["find-generic-password", "-s", "Sauvegardes Gestion", "-a", "gestion", "-w"], { encoding: "utf8" }).trim();

try {
  const r2 = clientR2();
  const index = await lireIndex(r2);
  const nom = jour ? `gestion-${jour}.gsb` : index.manifestes[index.manifestes.length - 1];
  if (!nom) throw new Error("aucun manifeste dans R2");
  // Un jour sorti de l'index reste lisible : les manifestes ne sont jamais supprimés de R2.
  const manifeste = await lireManifeste(r2, nom, phrase).catch((err) => {
    throw new Error(jour ? `${err.message} (index : ${index.manifestes.join(", ") || "vide"})` : err.message);
  });
  const racine = vers ? path.resolve(vers) : null;
  const ecrire = racine
    ? async (chemin, contenu) => {
        const cible = path.resolve(racine, chemin);
        if (!cible.startsWith(racine + path.sep)) throw new Error("chemin hors du dossier de restauration");
        fs.mkdirSync(path.dirname(cible), { recursive: true });
        fs.writeFileSync(cible, contenu, { mode: 0o600 });
      }
    : null;
  const { ok, problemes } = await verifierFichiers({ r2, manifeste, phrase, ecrire });
  if (problemes.length) {
    console.error(`ÉCHEC : ${problemes.length} fichier(s) sur ${manifeste.total} illisible(s) :\n- ${problemes.slice(0, 20).join("\n- ")}`);
    process.exit(1);
  }
  console.log(`Manifeste ${nom} du ${manifeste.date} : ${ok} fichier(s), ${manifeste.octets} octets. Fichiers vérifiés.${racine ? ` Écrits dans ${racine} (à supprimer après usage).` : ""}`);
  if (manifeste.manques?.length) console.log(`ATTENTION : ${manifeste.manques.length} fichier(s) manquaient déjà lors de ce passage.`);
} catch (err) {
  console.error(`ÉCHEC : ${String(err.message).slice(0, 300)}`);
  process.exit(1);
}
