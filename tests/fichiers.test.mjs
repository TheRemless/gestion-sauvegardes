// Essais de la sauvegarde des fichiers joints sur un stockage factice : faux Storage Supabase et faux R2 (serveurs HTTP locaux), aucune donnée réelle.
//   node --test tests/
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { chiffrer, serialiser } from "../outils/sauvegarde-lib.mjs";
import { clientR2, clientStockage, sauvegarderFichiers, verifierFichiers, lireIndex, lireManifeste, manquants, sha256 } from "../outils/fichiers-lib.mjs";

const PHRASE = "phrase-d-essai-assez-longue-pour-les-tests";
const ici = path.dirname(new URL(import.meta.url).pathname);

function serveur(gestion) {
  return new Promise((ok) => {
    const s = http.createServer(async (req, res) => {
      const morceaux = [];
      for await (const m of req) morceaux.push(m);
      gestion(req, res, Buffer.concat(morceaux));
    });
    s.listen(0, "127.0.0.1", () => ok({ s, url: `http://127.0.0.1:${s.address().port}` }));
  });
}

// Faux R2 : objets en mémoire, refuse toute requête non signée en AWS v4.
async function fauxR2() {
  const objets = new Map();
  const appels = { PUT: 0, GET: 0, HEAD: 0 };
  const { s, url } = await serveur((req, res, corps) => {
    if (!String(req.headers.authorization || "").startsWith("AWS4-HMAC-SHA256 ")) return res.writeHead(403).end();
    const cle = decodeURIComponent(new URL(req.url, url).pathname);
    appels[req.method] = (appels[req.method] || 0) + 1;
    if (req.method === "PUT") return objets.set(cle, corps), res.writeHead(200).end();
    if (!objets.has(cle)) return res.writeHead(404).end();
    res.writeHead(200);
    res.end(req.method === "HEAD" ? undefined : objets.get(cle));
  });
  return { s, url, objets, appels };
}

// Faux Storage Supabase : refuse sans la bonne clé ; `pannes` fait échouer un chemin.
async function fauxStockage(fichiers, cle = "sb_secret_essai") {
  const lus = [];
  const pannes = new Set();
  const { s, url } = await serveur((req, res) => {
    if (req.headers.apikey !== cle) return res.writeHead(401).end();
    const m = /^\/storage\/v1\/object\/authenticated\/([^/]+)\/(.+)$/.exec(new URL(req.url, "http://x").pathname);
    const chemin = m && `${decodeURIComponent(m[1])}/${m[2].split("/").map(decodeURIComponent).join("/")}`;
    if (!chemin || !fichiers[chemin]) return res.writeHead(404).end();
    if (pannes.has(chemin)) return res.writeHead(500).end();
    lus.push(chemin);
    res.writeHead(200).end(fichiers[chemin].contenu);
  });
  return { s, url, lus, pannes };
}

const ligne = (chemin, f) => {
  const [bucket, ...reste] = chemin.split("/");
  return { bucket_id: bucket, name: reste.join("/"), metadata: { size: f.contenu.length, eTag: `"${f.etag}"`, mimetype: "image/jpeg" }, updated_at: f.maj };
};

async function banc() {
  const fichiers = {
    "whatsapp/2026/12/photo client.jpg": { contenu: Buffer.from("photo-1".repeat(1000)), etag: "e1", maj: "2026-12-01T10:00:00Z" },
    "whatsapp/2026/12/vocal#2 é.ogg": { contenu: Buffer.from("vocal-2".repeat(500)), etag: "e2", maj: "2026-12-01T11:00:00Z" },
    "whatsapp/copie.jpg": { contenu: Buffer.from("photo-1".repeat(1000)), etag: "e3", maj: "2026-12-01T12:00:00Z" },
    "images-entreprises/logo.png": { contenu: Buffer.from("logo"), etag: "e4", maj: "2026-11-01T00:00:00Z" },
  };
  const r2 = await fauxR2();
  const st = await fauxStockage(fichiers);
  const env = { R2_POINT: r2.url, R2_BUCKET: "gestion-fichiers", R2_CLE_ID: "id", R2_CLE_SECRETE: "secret", SUPABASE_STOCKAGE_POINT: st.url, SUPABASE_STOCKAGE_CLE: "sb_secret_essai" };
  const objets = () => Object.entries(fichiers).map(([c, f]) => ligne(c, f));
  const passer = (jour) => sauvegarderFichiers({ objets: objets(), stockage: clientStockage(env), r2: clientR2(env), phrase: PHRASE, maintenant: new Date(`${jour}T19:00:00Z`) });
  const fermer = () => (r2.s.close(), st.s.close());
  return { fichiers, r2, st, env, objets, passer, fermer };
}

test("premier passage : tout est lu, chiffré, dédoublonné, relu ; rien de lisible dans R2", async () => {
  const b = await banc();
  try {
    const r = await b.passer("2026-12-02");
    assert.equal(r.manifeste.total, 4);
    assert.equal(r.nouveaux, 4);
    assert.equal(r.manques.length, 0);
    const objetsR2 = [...b.r2.objets.keys()].filter((k) => k.includes("/fichiers/objets/"));
    assert.equal(objetsR2.length, 3, "le même contenu n'est envoyé qu'une fois");
    for (const [cle, octets] of b.r2.objets) {
      assert.ok(!cle.includes("photo") && !cle.includes("whatsapp"), "aucun nom d'origine dans les clés R2");
      if (!cle.endsWith("index.json")) assert.ok(!octets.includes(Buffer.from("photo-1")), "contenu chiffré");
    }
    const index = await lireIndex(clientR2(b.env));
    assert.deepEqual(index.manifestes, ["gestion-2026-12-03.gsb"]);
    assert.equal(index.objets, 4);
    assert.ok(index.dernier_succes);
    const m = await lireManifeste(clientR2(b.env), "gestion-2026-12-03.gsb", PHRASE);
    const v = await verifierFichiers({ r2: clientR2(b.env), manifeste: m, phrase: PHRASE });
    assert.equal(v.ok, 4);
    assert.deepEqual(v.problemes, []);
  } finally {
    b.fermer();
  }
});

test("passage suivant sans changement : rien n'est retéléchargé ni renvoyé", async () => {
  const b = await banc();
  try {
    await b.passer("2026-12-02");
    const lus = b.st.lus.length;
    const puts = b.r2.appels.PUT;
    const r = await b.passer("2026-12-03");
    assert.equal(b.st.lus.length, lus);
    assert.equal(r.repris, 4);
    assert.equal(r.nouveaux, 0);
    assert.equal(b.r2.appels.PUT, puts + 2, "seuls le manifeste et l'index sont écrits");
    // Un objet effacé de R2 est renvoyé au passage suivant ; un manifeste récent abîmé n'empêche pas le passage.
    const k = [...b.r2.objets.keys()].find((x) => x.includes("/fichiers/objets/"));
    b.r2.objets.delete(k);
    const km = [...b.r2.objets.keys()].find((x) => x.endsWith("gestion-2026-12-04.gsb"));
    b.r2.objets.set(km, Buffer.from("abime"));
    const r3 = await b.passer("2026-12-04");
    assert.equal(r3.manques.length, 0);
    assert.ok(b.r2.objets.has(k), "objet manquant renvoyé");
    const m = await lireManifeste(clientR2(b.env), "gestion-2026-12-05.gsb", PHRASE);
    assert.deepEqual((await verifierFichiers({ r2: clientR2(b.env), manifeste: m, phrase: PHRASE })).problemes, []);
  } finally {
    b.fermer();
  }
});

test("fichier modifié, ajouté, en panne : seul le nécessaire est lu, la panne est signalée puis rattrapée", async () => {
  const b = await banc();
  try {
    await b.passer("2026-12-02");
    b.fichiers["whatsapp/2026/12/photo client.jpg"] = { contenu: Buffer.from("photo-1-retouchee"), etag: "e1b", maj: "2026-12-03T08:00:00Z" };
    b.fichiers["whatsapp/nouveau.pdf"] = { contenu: Buffer.from("pdf"), etag: "e5", maj: "2026-12-03T09:00:00Z" };
    b.st.pannes.add("whatsapp/nouveau.pdf");
    const avant = b.st.lus.length;
    const r = await b.passer("2026-12-03");
    assert.deepEqual(b.st.lus.slice(avant), ["whatsapp/2026/12/photo client.jpg"]);
    assert.equal(r.manques.length, 1);
    assert.equal(r.manques[0].bucket, "whatsapp");
    assert.ok(!JSON.stringify(r.manques).includes("nouveau.pdf"), "le nom du fichier ne sort pas");
    const i1 = await lireIndex(clientR2(b.env));
    assert.equal(i1.manques, 1);
    b.st.pannes.clear();
    const r2 = await b.passer("2026-12-04");
    assert.equal(r2.manques.length, 0);
    assert.equal(r2.manifeste.total, 5);
    // L'ancien manifeste pointe toujours vers l'ancienne version de la photo : rien n'est supprimé de R2.
    const ancien = await lireManifeste(clientR2(b.env), "gestion-2026-12-03.gsb", PHRASE);
    const v = await verifierFichiers({ r2: clientR2(b.env), manifeste: ancien, phrase: PHRASE });
    assert.equal(v.problemes.length, 0);
    assert.equal(ancien.objets["whatsapp/2026/12/photo client.jpg"].sha256, sha256(Buffer.from("photo-1".repeat(1000))));
  } finally {
    b.fermer();
  }
});

test("un objet abîmé dans R2 est détecté par la vérification", async () => {
  const b = await banc();
  try {
    const r = await b.passer("2026-12-02");
    const cle = r.manifeste.objets["images-entreprises/logo.png"].cle;
    const k = [...b.r2.objets.keys()].find((x) => x.endsWith(cle));
    const o = Buffer.from(b.r2.objets.get(k));
    o[o.length - 1] ^= 1;
    b.r2.objets.set(k, o);
    const v = await verifierFichiers({ r2: clientR2(b.env), manifeste: r.manifeste, phrase: PHRASE });
    assert.equal(v.ok, 3);
    assert.equal(v.problemes.length, 1);
  } finally {
    b.fermer();
  }
});

test("rotation des manifestes : 30 quotidiens + mensuels, les objets ne sont jamais supprimés", async () => {
  const b = await banc();
  try {
    const debut = Date.parse("2026-10-01T19:00:00Z");
    for (let j = 0; j < 75; j++) await sauvegarderFichiers({ objets: b.objets(), stockage: clientStockage(b.env), r2: clientR2(b.env), phrase: PHRASE, maintenant: new Date(debut + j * 86400000) });
    const index = await lireIndex(clientR2(b.env));
    assert.ok(index.manifestes.length <= 32 && index.manifestes.length >= 30, `manifestes gardés : ${index.manifestes.length}`);
    assert.ok(index.manifestes.includes("gestion-2026-10-02.gsb"), "premier manifeste d'octobre gardé comme mensuel");
    assert.equal([...b.r2.objets.keys()].filter((k) => k.includes("/fichiers/objets/")).length, 3);
  } finally {
    b.fermer();
  }
});

test("le faux R2 refuse une requête non signée, le faux stockage une mauvaise clé", async () => {
  const b = await banc();
  try {
    assert.equal((await fetch(`${b.r2.url}/gestion-fichiers/fichiers/index.json`)).status, 403);
    await assert.rejects(clientStockage({ ...b.env, SUPABASE_STOCKAGE_CLE: "sb_secret_faux" }).telecharger("images-entreprises", "logo.png"), /HTTP 401/);
  } finally {
    b.fermer();
  }
});

test("secrets manquants : arrêt propre, code 0, rien d'affiché d'autre que leurs noms", async () => {
  assert.deepEqual(manquants({ SAUVEGARDE_PHRASE: "x", SAUVEGARDE_DB_MOT_DE_PASSE: "y" }), ["SUPABASE_STOCKAGE_CLE", "R2_COMPTE", "R2_CLE_ID", "R2_CLE_SECRETE", "R2_BUCKET"]);
  const { stdout } = await promisify(execFile)(process.execPath, [path.join(ici, "../outils/sauvegarder-fichiers.mjs")], { env: { PATH: process.env.PATH, SAUVEGARDE_PHRASE: "x", SAUVEGARDE_DB_MOT_DE_PASSE: "y" } });
  assert.match(stdout, /pas encore configurée : secret\(s\) manquant\(s\) : SUPABASE_STOCKAGE_CLE, R2_COMPTE, R2_CLE_ID, R2_CLE_SECRETE, R2_BUCKET\./);
});

test("outil de restauration : vérifie, écrit les fichiers identiques, refuse un chemin qui sort du dossier", async () => {
  const b = await banc();
  const dossier = fs.mkdtempSync(path.join(os.tmpdir(), "restauration-"));
  try {
    const r = await b.passer("2026-12-02");
    const env = { PATH: process.env.PATH, GESTION_SAUVEGARDE_PHRASE: PHRASE, R2_POINT: b.r2.url, R2_BUCKET: "gestion-fichiers", R2_CLE_ID: "id", R2_CLE_SECRETE: "secret" };
    const outil = path.join(ici, "../outils/restaurer-fichiers.mjs");
    const run = promisify(execFile);
    const { stdout } = await run(process.execPath, [outil], { env });
    assert.match(stdout, /4 fichier\(s\), .* Fichiers vérifiés\./);
    await run(process.execPath, [outil, "--vers", dossier], { env });
    for (const [chemin, f] of Object.entries(b.fichiers)) assert.deepEqual(fs.readFileSync(path.join(dossier, chemin)), f.contenu);
    // Manifeste piégé : un chemin qui remonte hors du dossier est refusé, rien n'est écrit dehors.
    const m = r.manifeste;
    m.objets["whatsapp/../../evasion.txt"] = m.objets["images-entreprises/logo.png"];
    await clientR2(b.env).ecrire("fichiers/manifestes/gestion-2026-12-03.gsb", chiffrer(serialiser(m), PHRASE));
    const dossier2 = fs.mkdtempSync(path.join(os.tmpdir(), "restauration-"));
    await assert.rejects(run(process.execPath, [outil, "--vers", path.join(dossier2, "a")], { env }), (e) => /hors du dossier de restauration/.test(e.stderr));
    assert.ok(!fs.existsSync(path.join(dossier2, "evasion.txt")) && !fs.existsSync(path.join(path.dirname(dossier2), "evasion.txt")));
    fs.rmSync(dossier2, { recursive: true, force: true });
  } finally {
    b.fermer();
    fs.rmSync(dossier, { recursive: true, force: true });
  }
});
