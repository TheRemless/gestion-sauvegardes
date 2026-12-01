// Note dans la base le résultat d'un passage, une fois le fichier rangé dans la branche « sauvegardes » (étape suivante du workflow).
// Gestion n'alerte que sur l'âge de la dernière réussite : la réussite n'est donc notée qu'après le push, sinon un rangement raté passerait inaperçu.
//
//   node outils/noter.mjs succes    lit le résultat écrit par sauvegarder.mjs (variable SAUVEGARDE_RESULTAT)
//   node outils/noter.mjs echec "message"
import fs from "node:fs";
import { connecter } from "./connexion.mjs";

const [etat, message] = process.argv.slice(2);
if (etat !== "succes" && etat !== "echec") {
  console.error("Usage : node outils/noter.mjs succes | echec \"message\"");
  process.exit(2);
}
try {
  const client = await connecter();
  try {
    if (etat === "succes") {
      const r = JSON.parse(fs.readFileSync(process.env.SAUVEGARDE_RESULTAT || "", "utf8"));
      await client.query("select sauvegarde_noter(true, $1, $2, null)", [r.lignes, r.nom]);
      console.log(`Réussite notée : ${r.nom}, ${r.lignes} lignes.`);
    } else {
      await client.query("select sauvegarde_noter(false, null, null, $1)", [String(message || "échec").slice(0, 300)]);
      console.log("Échec noté.");
    }
  } finally {
    await client.end().catch(() => {});
  }
} catch (err) {
  console.error(`ÉCHEC : ${String(err.message).slice(0, 300)}`);
  process.exit(1);
}
