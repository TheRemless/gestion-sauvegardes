// Sauvegarde des fichiers joints de Gestion (buckets du stockage Supabase, dont « whatsapp ») vers un stockage objet Cloudflare R2.
//
// - Liste des objets : lue dans la base par le rôle sauvegarde_gestion (sauvegarde_table('storage', 'objects')), sans droit en plus.
// - Contenu : téléchargé par l'API Storage de Supabase avec la clé SUPABASE_STOCKAGE_CLE.
// - Chaque fichier est chiffré (AES-256-GCM, même phrase que la base) et rangé dans R2 sous fichiers/objets/<sha256 du contenu en clair> :
//   aucun nom de fichier ni de client n'apparaît dans R2, et un fichier identique n'est envoyé qu'une fois.
// - Incrémental : un objet dont l'eTag, la taille et la date de modification n'ont pas changé depuis le manifeste précédent n'est pas retéléchargé.
// - Manifeste daté (fichiers/manifestes/gestion-AAAA-MM-JJ.gsb, chiffré) : chemin d'origine -> objet R2, taille, empreinte. L'index en liste 30 quotidiens
//   + 12 mensuels (même règle que la base) ; les manifestes plus anciens restent dans R2, comme les objets.
// - fichiers/index.json (non chiffré, sans donnée personnelle) : liste des manifestes, dates du dernier essai et du dernier succès, compteurs.
// - Aucun objet n'est jamais supprimé de R2 : un fichier effacé dans Gestion reste restaurable depuis un ancien manifeste.
import crypto from "node:crypto";
import { AwsClient } from "aws4fetch";
import { chiffrer, dechiffrer, serialiser, deserialiser, nomSauvegarde, dateDuNom, retention } from "./sauvegarde-lib.mjs";

export const PREFIXE = "fichiers";
export const sha256 = (octets) => crypto.createHash("sha256").update(octets).digest("hex");
export const jourBangkok = (d = new Date()) => new Date(d.getTime() + 7 * 3600 * 1000).toISOString().slice(0, 10);

// Secrets attendus en plus de ceux de la base. Sans eux, la sauvegarde des fichiers s'arrête proprement (voir manquants()).
export const SECRETS_FICHIERS = ["SUPABASE_STOCKAGE_CLE", "R2_COMPTE", "R2_CLE_ID", "R2_CLE_SECRETE", "R2_BUCKET"];
export function manquants(env = process.env) {
  return [...SECRETS_FICHIERS, "SAUVEGARDE_PHRASE", "SAUVEGARDE_DB_MOT_DE_PASSE"].filter((n) => !env[n] && !(n === "R2_COMPTE" && env.R2_POINT));
}

// ---- R2 (API S3, signature AWS v4) ------------------------------------------------------------------------------------------------------------------
// R2_POINT remplace l'adresse de Cloudflare (essais sur un stockage factice).
export function clientR2(env = process.env) {
  const base = (env.R2_POINT || `https://${env.R2_COMPTE}.r2.cloudflarestorage.com`).replace(/\/$/, "");
  const aws = new AwsClient({ accessKeyId: env.R2_CLE_ID, secretAccessKey: env.R2_CLE_SECRETE, service: "s3", region: "auto" });
  const url = (cle) => `${base}/${encodeURIComponent(env.R2_BUCKET)}/${cle.split("/").map(encodeURIComponent).join("/")}`;
  const appel = async (methode, cle, corps) => {
    const r = await aws.fetch(url(cle), { method: methode, body: corps });
    if (r.status === 404 && methode !== "PUT") return null;
    if (!r.ok) throw new Error(`R2 ${methode} ${cle} : HTTP ${r.status}`);
    return r;
  };
  return {
    async lire(cle) {
      const r = await appel("GET", cle);
      return r ? Buffer.from(await r.arrayBuffer()) : null;
    },
    async existe(cle) {
      return Boolean(await appel("HEAD", cle));
    },
    async ecrire(cle, octets) {
      await appel("PUT", cle, octets);
    },
  };
}

// ---- Stockage Supabase -------------------------------------------------------------------------------------------------------------------------------
// Une clé « sb_secret_… » passe dans l'en-tête apikey seul ; une clé au format JWT (ancienne service_role ou jeton d'un rôle de lecture) aussi en Bearer.
export function clientStockage(env = process.env, projet = "") {
  const base = (env.SUPABASE_STOCKAGE_POINT || `https://${projet}.supabase.co`).replace(/\/$/, "");
  const cle = env.SUPABASE_STOCKAGE_CLE || "";
  const entetes = { apikey: cle, ...(cle.startsWith("eyJ") ? { Authorization: `Bearer ${cle}` } : {}) };
  return {
    async telecharger(bucket, nom) {
      const chemin = nom.split("/").map(encodeURIComponent).join("/");
      const r = await fetch(`${base}/storage/v1/object/authenticated/${encodeURIComponent(bucket)}/${chemin}`, { headers: entetes });
      if (!r.ok) throw new Error(`téléchargement refusé (HTTP ${r.status})`);
      return Buffer.from(await r.arrayBuffer());
    },
  };
}

// ---- Index et manifestes ------------------------------------------------------------------------------------------------------------------------------
export async function lireIndex(r2) {
  const o = await r2.lire(`${PREFIXE}/index.json`);
  return o ? JSON.parse(o.toString("utf8")) : { version: 1, manifestes: [] };
}

export async function lireManifeste(r2, nom, phrase) {
  const o = await r2.lire(`${PREFIXE}/manifestes/${nom}`);
  if (!o) throw new Error(`manifeste ${nom} absent de R2`);
  return deserialiser(dechiffrer(o, phrase));
}

const cleObjet = (empreinte) => `${PREFIXE}/objets/${empreinte}`;

// ---- Passage de sauvegarde ----------------------------------------------------------------------------------------------------------------------------
// `objets` : lignes de storage.objects ({ bucket_id, name, metadata: { size, eTag }, updated_at }).
// Rend { manifeste, nom, nouveaux, repris, octetsEnvoyes, manques } ; écrit le manifeste et l'index dans R2.
export async function sauvegarderFichiers({ objets, stockage, r2, phrase, maintenant = new Date(), journal = () => {} }) {
  const index = await lireIndex(r2);
  // Manifeste précédent : le plus récent lisible. S'il n'y en a aucun, tout est relu (les objets déjà dans R2 ne sont pas renvoyés).
  let precedent = {};
  for (const n of [...index.manifestes].reverse()) {
    try {
      precedent = (await lireManifeste(r2, n, phrase)).objets;
      break;
    } catch (err) {
      journal(`Manifeste ${n} illisible (${err.message}) : on passe au précédent.`);
    }
  }
  const connus = new Set();
  const manifeste = { version: 1, type: "fichiers", date: maintenant.toISOString(), objets: {}, total: 0, octets: 0, manques: [] };
  let nouveaux = 0;
  let repris = 0;
  let octetsEnvoyes = 0;
  for (const o of objets) {
    if (!o.name || o.name.endsWith(".emptyFolderPlaceholder") || o.is_delete_marker === true) continue;
    const chemin = `${o.bucket_id}/${o.name}`;
    const taille = Number(o.metadata?.size ?? -1);
    const etag = String(o.metadata?.eTag ?? "");
    const maj = String(o.updated_at ?? "");
    const avant = precedent[chemin];
    // Un objet inchangé est repris tel quel, après un contrôle de sa présence dans R2 (sinon il est relu et renvoyé).
    if (avant && avant.taille === taille && avant.etag === etag && avant.maj === maj && (connus.has(avant.sha256) || (await r2.existe(avant.cle)))) {
      connus.add(avant.sha256);
      manifeste.objets[chemin] = avant;
      repris++;
    } else {
      try {
        const contenu = await stockage.telecharger(o.bucket_id, o.name);
        if (taille >= 0 && contenu.length !== taille) throw new Error(`taille reçue ${contenu.length} au lieu de ${taille}`);
        const empreinte = sha256(contenu);
        const cle = cleObjet(empreinte);
        if (!connus.has(empreinte) && !(await r2.existe(cle))) {
          const chiffre = chiffrer(contenu, phrase);
          await r2.ecrire(cle, chiffre);
          // Relecture : l'objet rangé se déchiffre et redonne le même contenu.
          const relu = await r2.lire(cle);
          if (!relu || sha256(dechiffrer(relu, phrase)) !== empreinte) throw new Error("relecture de l'objet envoyé en échec");
          octetsEnvoyes += chiffre.length;
        }
        connus.add(empreinte);
        manifeste.objets[chemin] = { cle, taille: contenu.length, sha256: empreinte, etag, maj, type: o.metadata?.mimetype || null };
        nouveaux++;
      } catch (err) {
        // L'objet manque dans ce manifeste : il sera retenté au passage suivant. Le message ne contient jamais le nom du fichier.
        manifeste.manques.push({ bucket: o.bucket_id, erreur: String(err.message).slice(0, 200) });
      }
    }
  }
  manifeste.total = Object.keys(manifeste.objets).length;
  manifeste.octets = Object.values(manifeste.objets).reduce((s, e) => s + e.taille, 0);

  const jour = jourBangkok(maintenant);
  const nom = nomSauvegarde(jour);
  await r2.ecrire(`${PREFIXE}/manifestes/${nom}`, chiffrer(serialiser(manifeste), phrase));
  const relu = await lireManifeste(r2, nom, phrase);
  if (Object.keys(relu.objets).length !== manifeste.total) throw new Error("relecture du manifeste en échec");

  // L'index liste 30 manifestes quotidiens + 12 mensuels ; rien n'est supprimé de R2.
  const noms = [...new Set([...index.manifestes, nom])].filter(dateDuNom).sort((a, b) => dateDuNom(a).localeCompare(dateDuNom(b)));
  const { garder } = retention(noms, jour);
  const etat = {
    version: 1,
    manifestes: garder,
    dernier_essai: maintenant.toISOString(),
    dernier_succes: manifeste.manques.length ? index.dernier_succes || null : maintenant.toISOString(),
    objets: manifeste.total,
    octets: manifeste.octets,
    manques: manifeste.manques.length,
  };
  await r2.ecrire(`${PREFIXE}/index.json`, Buffer.from(JSON.stringify(etat, null, 2)));
  journal(`Manifeste ${nom} : ${manifeste.total} fichier(s), ${manifeste.octets} octets ; ${nouveaux} lu(s) dans le stockage, ${repris} repris tels quels, ${octetsEnvoyes} octets envoyés vers R2${manifeste.manques.length ? `, ${manifeste.manques.length} en échec` : ""}.`);
  return { manifeste, nom, nouveaux, repris, octetsEnvoyes, manques: manifeste.manques };
}

// ---- Vérification et restauration --------------------------------------------------------------------------------------------------------------------
// Relit chaque objet du manifeste dans R2, le déchiffre et contrôle taille et empreinte. `ecrire(chemin, contenu)` reçoit le fichier en clair si on restaure.
export async function verifierFichiers({ r2, manifeste, phrase, ecrire = null }) {
  const problemes = [];
  let ok = 0;
  for (const [chemin, e] of Object.entries(manifeste.objets)) {
    try {
      const o = await r2.lire(e.cle);
      if (!o) throw new Error("objet absent de R2");
      const contenu = dechiffrer(o, phrase);
      if (contenu.length !== e.taille || sha256(contenu) !== e.sha256) throw new Error("contenu différent du manifeste");
      if (ecrire) await ecrire(chemin, contenu);
      ok++;
    } catch (err) {
      problemes.push(`${chemin} : ${err.message}`);
    }
  }
  return { ok, problemes };
}
