// Connexion à la base Gestion avec le rôle « sauvegarde_gestion » (migration 66) : il n'a aucun droit sur les tables, il ne peut qu'appeler
// sauvegarde_tables(), sauvegarde_table(), sauvegarde_schema() et sauvegarde_noter(). Partagée par sauvegarder.mjs et noter.mjs.
import pg from "pg";

export const PROJET = process.env.SAUVEGARDE_PROJET || "lkxqcmzeidlyssoqmqkh";
const HOTES = (process.env.SAUVEGARDE_HOTES || "aws-0-eu-west-1.pooler.supabase.com,aws-1-eu-west-1.pooler.supabase.com").split(",").map((x) => x.trim()).filter(Boolean);

export async function connecter(motDePasse = process.env.SAUVEGARDE_DB_MOT_DE_PASSE || "") {
  if (!motDePasse) throw new Error("secret manquant : SAUVEGARDE_DB_MOT_DE_PASSE");
  let derniere = null;
  for (const host of HOTES) {
    const client = new pg.Client({ host, port: 5432, database: "postgres", user: `sauvegarde_gestion.${PROJET}`, password: motDePasse, ssl: { rejectUnauthorized: false }, connectionTimeoutMillis: 20000, statement_timeout: 120000 });
    try {
      await client.connect();
      console.log(`Connecté par ${host}.`);
      return client;
    } catch (err) {
      derniere = err;
      console.log(`Connexion refusée par ${host} : ${String(err.message).slice(0, 120)}`);
      await client.end().catch(() => {});
    }
  }
  throw new Error(`connexion impossible (${String(derniere && derniere.message).slice(0, 150)})`);
}
