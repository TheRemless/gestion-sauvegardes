// Sauvegarde des fichiers joints vers Cloudflare R2, lancée chaque nuit par .github/workflows/sauvegarde.yml (job « fichiers »). Détail : fichiers-lib.mjs.
//
// Secrets : SAUVEGARDE_DB_MOT_DE_PASSE et SAUVEGARDE_PHRASE (les mêmes que la base), SUPABASE_STOCKAGE_CLE, R2_COMPTE, R2_CLE_ID, R2_CLE_SECRETE, R2_BUCKET.
// Tant qu'un secret manque, le script le dit et s'arrête sans erreur : la sauvegarde de la base, dans son propre job, n'est pas touchée.
// Rien n'est jamais affiché : ni nom de fichier, ni contenu, ni clé. Seuls des compteurs sortent dans le journal.
import { connecter, PROJET } from "./connexion.mjs";
import { manquants, clientR2, clientStockage, sauvegarderFichiers } from "./fichiers-lib.mjs";

const absents = manquants();
if (absents.length) {
  console.log(`Sauvegarde des fichiers joints pas encore configurée : secret(s) manquant(s) : ${absents.join(", ")}. Rien n'est fait, la sauvegarde de la base n'est pas concernée.`);
  if (process.env.GITHUB_ACTIONS) console.log(`::notice title=Sauvegarde des fichiers joints::non configurée (secrets manquants : ${absents.join(", ")})`);
  process.exit(0);
}

try {
  const client = await connecter();
  let objets;
  try {
    objets = (await client.query("select sauvegarde_table('storage', 'objects') as donnees")).rows[0].donnees || [];
  } finally {
    await client.end().catch(() => {});
  }
  console.log(`${objets.length} objet(s) dans le stockage.`);
  const r = await sauvegarderFichiers({ objets, stockage: clientStockage(process.env, PROJET), r2: clientR2(), phrase: process.env.SAUVEGARDE_PHRASE, journal: console.log });
  if (r.manques.length) {
    const parBucket = {};
    for (const m of r.manques) parBucket[`${m.bucket} : ${m.erreur}`] = (parBucket[`${m.bucket} : ${m.erreur}`] || 0) + 1;
    console.error(`ÉCHEC partiel : ${r.manques.length} fichier(s) non sauvegardé(s), retentés au prochain passage :\n- ${Object.entries(parBucket).map(([k, n]) => `${n} × ${k}`).join("\n- ")}`);
    process.exit(1);
  }
  console.log(`OK fichiers ${r.nom}`);
} catch (err) {
  console.error(`ÉCHEC : ${String(err.message).slice(0, 300)}`);
  process.exit(1);
}
