// Cœur du calcul des pages « annonces » (annonces.html) et « prix » (skingap.html, mode « Annonces ») : lots
// d'annonces, revente visée, offres trade-protect, patterns. Sans DOM ; testé par annonces-test.js (node).
// Navigateur : window.AnnoncesCore ; node : module.exports.
(function (root) {
"use strict";
// =====================================================================================
// Cœur du calcul (sans DOM : testé par annonces-test.js)
// =====================================================================================

// Commission Skinport prélevée au vendeur : 8 % sous 1000 €, 6 % au-delà (comme la page des prix).
function taxRate(p) { return p < 1000 ? 0.08 : 0.06; }
function net(p) { return p * (1 - taxRate(p)); }
function floorCents(x) { return Math.floor(x * 100 + 1e-6) / 100; }

// Modèle « Très rapide » (FastSellModel de SkinGap.java) : l'annonce TRADABLE la moins chère au prix P part
// au taux λ^LEXP · A(P / prix typique) par jour. Constantes identiques à SkinGap.java / page des prix.
const FS = { H: 2.0, TARGET: 0.80, LEXP: 0.80,
  SKINS: { aMax: 0.40, rLo: 0.94, b: 3.25 }, STACK: { aMax: 0.21, rLo: 0.85, b: 1.5 } };
const TP = { D0: 0.964, SLOPE: 0.006, KAPPA: 0.60 };
const PRIOR_H = 72;          // poids du λ de l'API, en heures de flux équivalentes
const SIGMA_DEFAULT = 0.06;  // volatilité journalière par défaut (6 %/jour) quand on ne peut pas l'estimer
// Plancher de σ : les prix typiques sont lissés, l'estimation sous-estime σ. Mesuré du 20 au 27/11 sur les photos
// horaires de l'API (min tradable à midi des skins à ≥ 10 annonces, ≥ 1 €, ≥ 10 ventes en 7 j) : avec z = 1, le prix
// devrait passer sous la marge ~16 % du temps ; avec un plancher de 1,5 %/j il y passait 28 à 48 % du temps (2 à 6
// jours d'exposition), avec 5 %/j 14 à 16 %. La plupart des skins sont alors au plancher.
const SIGMA_MIN = 0.05;
// Prix pas revu depuis plus de 24 h (dernière mise en vente vue dans le flux) : le flux ne signale pas les baisses de
// prix. Mesuré du 19 au 27/11 sur les annonces vues puis vendues : après 1 à 3 jours en vente, ~45 % sont parties à un
// autre prix que celui vu (après 3 jours : 64 à 70 %), presque toujours plus bas (−5 à −13 % en médiane). Le carnet
// (book.py) compte aussi ces annonces par niveau de prix (5e champ de levels_t), avec le même seuil.
const STALE_MS = 24 * 3600e3;
const STALE_TITLE = "Prix vu il y a plus de 24 h : le vendeur a pu le baisser, le flux ne signale pas les baisses de prix. "
  + "Mesuré du 19 au 27/11 : ~45 % des annonces vendues après 1 à 3 jours en vente l'ont été à un autre prix que celui vu "
  + "(64 à 70 % après 3 jours), presque toujours plus bas (−5 à −13 % en médiane).";

// Catégorie Skinport d'un item (Rifle, Knife, Sticker, Container…), d'après son lien marché « p » : ancien format
// « …/market?…&cat=Rifle », format actuel (depuis le 26/11/2026) « https://skinport.com/market/rifle/ak-47?item=… ».
// Avant ce correctif, le format actuel donnait « Autre » partout : filtre catégorie vide, et les caisses et stickers
// prenaient le modèle de vente des skins (famOf) au lieu de celui des exemplaires identiques.
const CAT_BY_SEG = { sticker: "Sticker", rifle: "Rifle", pistol: "Pistol", smg: "SMG", knife: "Knife", heavy: "Heavy",
  graffiti: "Graffiti", charm: "Charm", container: "Container", gloves: "Gloves", "music-kit": "Music Kit", patch: "Patch",
  agent: "Agent", equipment: "Equipment", collectible: "Collectible", pass: "Pass", key: "Key", gift: "Gift", tag: "Tag", tool: "Tool" };
const CAT_CACHE = typeof WeakMap !== "undefined" ? new WeakMap() : null;
function catOf(it) {
  if (CAT_CACHE && it && typeof it === "object") {
    let c = CAT_CACHE.get(it);
    if (c === undefined) { c = catOfLink(it.p); CAT_CACHE.set(it, c); }
    return c;
  }
  return catOfLink(it && it.p);
}
function catOfLink(link) {
  const p = link || "";
  try {
    const c = new URLSearchParams(p.split("?")[1] || "").get("cat");
    if (c) return c;
  } catch (e) { /* lien illisible : on regarde le chemin */ }
  const i = p.indexOf("/market/");
  if (i < 0) return "Autre";
  const seg = p.slice(i + 8).split(/[/?#&]/)[0].toLowerCase();
  return CAT_BY_SEG[seg] || (seg ? seg.charAt(0).toUpperCase() + seg.slice(1) : "Autre");
}
function itemType(name) {
  const l = name.toLowerCase();
  if (l.includes("stattrak")) return "st";
  if (l.startsWith("souvenir")) return "souvenir";
  return "normal";
}
function famOf(it) { const c = catOf(it).toLowerCase(); return (c === "sticker" || c === "container") ? FS.STACK : FS.SKINS; }
function accept(r, pr) { return r <= pr.rLo ? pr.aMax : pr.aMax * Math.pow(r / pr.rLo, -pr.b); }

// Ventes par jour : λ de l'API (« xl ») combiné aux ventes vues dans le flux (toutes, comme xl).
function lambdaOf(it, b, hoursCovered) {
  const xl = it && it.xl > 0 ? it.xl : 0;
  const h = hoursCovered > 0 ? hoursCovered : 0;
  const s = b && h > 0 ? (b.sales_7d || 0) : 0;
  return (xl * PRIOR_H / 24 + s) / ((PRIOR_H + h) / 24);
}
// Skin qui se vend trop rarement pour entrer dans la sélection d'achat : moins de 3 ventes en 30 jours (« v30 » du catalogue ;
// catalogue d'avant le 26/12/2026 : rythme moyen × 30), sauf si le flux en a vu autant en 7 jours.
const MIN_SALES_30 = 3;
function rareSale(it, b) { return Math.max(it.v30 ?? (it.xl || 0) * 30, (b && b.sales_7d) || 0) < MIN_SALES_30; }
// Prix typique des dernières ventes (brut) : « xs » de skins.json, sinon médiane des ventes du flux.
function medianOf(it, b) {
  if (it && it.xs > 0) return it.xs;
  const q = b && b.sale_p10_p50_p90_7d;
  return q && q[1] > 0 ? q[1] / 100 : 0;
}
// Plafond de revente = haut de la fourchette des ventes récentes : 90e centile des ventes tradables vues dans
// le flux (au moins 5), sinon le prix « Très rapide » sans concurrent (~80 % de chances sous 48 h).
function capOf(it, b, lam, m, pr) {
  const q = b && b.sale_p10_p50_p90_7d;
  if (b && b.sales_t_7d >= 5 && q && q[2] > 0) {
    return { c: q[2] / 100, src: "90e centile des " + b.sales_t_7d + " ventes tradables vues dans le flux" };
  }
  if (!(m > 0) || !(lam > 0)) return null;
  const xMax = FS.H * Math.pow(lam, FS.LEXP) * pr.aMax, xStar = -Math.log(1 - FS.TARGET);
  const r = xMax >= xStar ? pr.rLo * Math.pow(xMax / xStar, 1 / pr.b) : pr.rLo;
  return { c: floorCents(m * r), src: "prix « Très rapide » sans concurrent (prix typique " + m.toFixed(2).replace(".", ",") + " €)" };
}
// Rythme (ventes/jour) de l'annonce en tête de file au prix R.
function rhoOf(R, lam, m, pr) { return Math.pow(lam, FS.LEXP) * accept(R / m, pr); }
// Part des nouvelles annonces tradables moins chères que x (q = prix min, 10e, …, 90e centile, max).
function fracBelow(q, x) {
  if (!q || !q.length || x <= q[0]) return 0;
  const n = q.length - 1;
  if (x > q[n]) return 1;
  for (let i = 0; i < n; i++) {
    if (x <= q[i + 1]) {
      const span = q[i + 1] - q[i];
      return (i + (span > 0 ? (x - q[i]) / span : 1)) / n;
    }
  }
  return 1;
}
// Nouvelles annonces tradables moins chères que R attendues par jour (elles passent devant les nôtres).
function nuOf(R, b, hoursCovered) {
  if (!b || !b.arr_t_q || !(b.arr_t_7d > 0) || !(hoursCovered > 0)) return 0;
  return b.arr_t_7d * fracBelow(b.arr_t_q.map(x => x / 100), R) / (hoursCovered / 24);
}

// Horloge d'activité : cumul, par pas de 15 min sur 14 jours à partir de maintenant, de l'activité relative
// (1 = moyenne) de chaque heure UTC. Sert à convertir un nombre de ventes attendu en heures réelles.
function buildClock(profile, nowMs) {
  const prof = (profile && profile.length === 24) ? profile.slice() : new Array(24).fill(1);
  const mean = prof.reduce((a, x) => a + x, 0) / 24 || 1;
  const step = 0.25, n = 14 * 24 / step;
  const cum = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) {
    const h = new Date(nowMs + i * step * 3600e3).getUTCHours();
    cum[i + 1] = cum[i] + (prof[h] / mean) * step;
  }
  return { step, cum };
}
// Heures avant la j-ième vente « pour nous » au rythme moyen r (ventes/jour) ; Infinity au-delà de 14 jours.
function hoursFor(j, r, clock) {
  if (!(r > 0)) return Infinity;
  const target = j * 24 / r, c = clock.cum;
  if (target > c[c.length - 1]) return Infinity;
  let lo = 0, hi = c.length - 1;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (c[mid] < target) lo = mid; else hi = mid; }
  const seg = c[hi] - c[lo];
  return (lo + (seg > 0 ? (target - c[lo]) / seg : 0)) * clock.step;
}
// Nombre moyen de ventes « pour nous » dans les H prochaines heures.
function salesWithin(H, r, clock) {
  if (!(r > 0)) return 0;
  const c = clock.cum, x = Math.min(c.length - 1, H / clock.step), lo = Math.floor(x);
  const v = c[lo] + (lo + 1 < c.length ? (c[lo + 1] - c[lo]) * (x - lo) : 0);
  return r * v / 24;
}
// P(Poisson(M) >= k) : probabilité que les k exemplaires partent.
function probAtLeast(k, M) {
  if (k <= 0) return 1;
  if (!(M > 0)) return 0;
  let term = Math.exp(-M), cdf = term;
  for (let i = 1; i < k; i++) { term *= M / i; cdf += term; }
  return Math.min(1, Math.max(0, 1 - cdf));
}

// Niveaux de prix tradables connus, du moins cher au plus cher : [{ p, n, age, unknown }]. book.json récent :
// « levels_t » = [prix_c, nombre, âge de la plus ancienne, dernière mise en vente (ms), nombre au prix pas revu depuis
// 24 h (STALE_MS ; absent d'un ancien book.json)] (un lot de 65 caisses au même prix tenait avant les 40
// places de « tradable » et cachait le prix suivant) ; ancien format : « tradable » regroupé par prix. L'annonce
// inconnue au min de l'API (« api_floor_t ») est un niveau d'un exemplaire.
function levelsOf(b) {
  let L;
  if (b.levels_t) L = b.levels_t.map(x => ({ p: x[0] / 100, n: x[1], age: x[2], t: x[3] || null, old: x[4] ?? null, unknown: false }));
  else {
    const m = new Map();
    for (const x of b.tradable || []) {
      const p = x[0] / 100, e = m.get(p);
      if (e) { e.n++; e.age = Math.max(e.age, x[1]); e.t = Math.max(e.t || 0, x[3] || 0) || null; }
      else m.set(p, { p, n: 1, age: x[1], t: x[3] || null, unknown: false });
    }
    L = [...m.values()];
  }
  if (b.api_floor_t) L.push({ p: b.api_floor_t / 100, n: 1, age: null, t: null, when: b.api_floor_t_when || null, unknown: true });
  return L.sort((x, y) => x.p - y.p);
}
// Plancher des annonces tradables que le carnet ne connaît pas (« ufloor_t », relevé sur les photos de l'API) :
// quand un lot d'annonces connues pas chères fait le min de l'API, c'est le vrai « mur » au-dessus de lui. Ignoré
// s'il a plus de 12 h (des annonces inconnues passent sous l'ancien plancher au fil des heures, mesuré le 24/11).
const UFLOOR_MAX_AGE_MIN = 12 * 60;
function ufloorOf(b) {
  return b && b.ufloor_t > 0 && (b.ufloor_age_min ?? 0) <= UFLOOR_MAX_AGE_MIN ? b.ufloor_t / 100 : null;
}
// =====================================================================================
// Délai de revente (modèle du 16/12/2026) : le même pour tous les items, avec ou sans float
// =====================================================================================
// Appris sur le flux du 26/11 au 15/12/2026 : 15 829 annonces tradables mises en vente moins cher que toutes les autres
// annonces tradables de l'item (comme nos reventes, 1 centime sous l'annonce suivante), dont 6 420 vendues à ce prix.
// Même calcul dans les notifs du VM (delai.py, importé par deals.py) : garder les constantes identiques.
// Pour une annonce en tête de file, le nombre moyen d'acheteurs par heure suit une courbe qui baisse avec le temps passé
// en vente (une annonce qui ne part pas vite est souvent moins attirante qu'elle n'en a l'air : float, stickers,
// concurrence…). Il est multiplié par exp(somme des coefficients × variables), soit :
//  - ventes tradables par jour de l'item (D) : ∝ D^0,26 sans float, D^0,53 avec float ;
//  - prix / prix de référence (refPrice : ventes tradables des 7 derniers jours, sans les ventes à part, ramenées au float de
//    l'annonce, les récentes et les floats proches comptant plus) : de −10 % à +10 %, chaque % de plus donne ×0,95 pour un
//    skin à float et ×0,98 sans float ; au-delà de +10 %, la vente ralentit encore ; sous −10 %, seuls les items sans
//    float accélèrent encore ;
//  - position du float dans son usure (items à float) : à prix de référence égal, le meilleur float de l'usure part ×1,2
//    plus vite, le pire ×0,75 (entre 0,1 et 0,6 : aucun effet) ;
//  - écart avec l'annonce suivante (le « mur ») : 1 centime dessous = aucun avantage, 5 % dessous = ×2,1 ;
//  - nouvelles annonces moins chères attendues par jour (elles passent devant), nombre d'annonces tradables de l'item,
//    prix, catégorie (à prix égal : caisses ×0,47, stickers ×0,57, agents ×1,3 par rapport aux autres items sans float).
// Le temps compte en heures « d'activité » : profil horaire des ventes tradables (moyenne 1 ; ×0,5 vers 6 h UTC, ×1,5 vers
// 17 h UTC).
// Validation (appris du 26/11 au 04/12, testé sur les annonces du 07 au 15/12) : vendues avant 6 h / 24 h / 48 h,
// réel 18 / 34 / 43 %, prévu 17 / 32 / 40 % (calcul d'avant le 16/12 : 7 / 19 / 29 %) ; juste aussi par catégorie, prix
// et rythme. Avec le float (version du 16/12 après-midi) : au-dessus de 20 €, meilleurs floats (10 % du haut de l'usure)
// vendus à 48 h réel 40 %, prévu 37 % (sans le float : 30 %) ; pires floats (30 % du bas) réel 33 %, prévu 35 % (37 %) ;
// validation croisée sur 4 blocs de jours : meilleur sur les 4.
const DELAI = {
  bands: [0, 0.25, 1, 3, 6, 12, 24, 48, 96, 168],     // début de chaque tranche, en heures d'activité depuis la mise en vente
  // base et coef réajustés le 24/12/2026 avec le prix de référence au niveau du marché du jour (mêmes annonces) : presque
  // identiques, prévision un peu meilleure (vendues avant 48 h : réel 43 %, prévu 42 % ; 40 % avant).
  base: [-3.501, -4.5628, -5.1699, -5.3788, -5.5868, -5.9208, -6.3035, -6.5887, -7.0525, -7.5166],
  coef: { LD: 0.2612, LD_F: 0.2567, rel_lo: -0.3777, rel_mid: -1.9368, rel_hi: -1.4776, rel_mid_F: -3.6755, rel_hi_F: 0.303,
    norel: -0.147, gap_s: 14.8793, gap_l: 0.9789, F: 0.3381, LP: 0.1329, LP_F: -0.0417, NU: -0.4213, g_cont: -0.7863,
    g_stick: -0.5812, g_agent: 0.2646, LQ: 0.2266, LQ_F: 0.1817, top_F: 0.1956, bad_F: -0.2886 },
  profile: [0.905, 0.822, 0.724, 0.665, 0.544, 0.651, 0.54, 0.701, 0.529, 0.799, 0.794, 0.863, 0.923, 1.125, 1.207, 1.27,
    1.367, 1.538, 1.473, 1.478, 1.441, 1.31, 1.249, 1.08],
  // Lots de k ≥ 2 exemplaires au même prix : les acheteurs arrivent au rythme ci-dessus × c × k^gamma ; chacun prend tout
  // ce qui reste avec la probabilité all, sinon la part frac de ce qui reste (au moins 1). Ajusté sur les lots en tête de
  // file du flux (678 sans float, 1 245 avec) : part du lot vendue après 1 / 6 / 24 / 48 h, réel et calcul à ±5 points
  // près pour 2 à 9 exemplaires ; lots de 10 et plus un peu plus rapides au début que calculé (−6 points à 1 h).
  lot: { nf: { gamma: 0.10, all: 0.45, frac: 0.25, c: 0.70 }, f: { gamma: 0.10, all: 0.20, frac: 0.25, c: 0.85 } },
  // Annonce suivante inconnue (annonces pas vues dans le flux, prix inconnu) : écart médian entre l'annonce en tête et la
  // suivante mesuré dans le flux, selon le nombre d'annonces tradables de l'item (q_t de l'API) : [q_t jusqu'à, écart en log].
  // Avec cet écart, le calcul reste juste (vendues avant 6 h / 24 h / 48 h : réel 19 / 34 / 43 %, calcul 18 / 35 / 44 %) ;
  // en supposant au contraire qu'il n'y a personne au-dessus, il en prévoyait 36 / 59 / 69 %.
  gapUnknown: [[3, 0.114], [10, 0.043], [30, 0.026], [100, 0.022], [Infinity, 0.038]]
};
function gapUnknownOf(q) { for (const [qmax, g] of DELAI.gapUnknown) if ((q || 0) < qmax) return g; return 0.038; }
const WEAR_RE = /\((Factory New|Minimal Wear|Field-Tested|Well-Worn|Battle-Scarred)\)/;
// Item avec un float (une usure dans le nom) : skins d'armes, couteaux et gants. Les autres (caisses, stickers, agents,
// couteaux « vanilla »…) sont des exemplaires identiques.
function hasFloat(name) { return WEAR_RE.test(name || ""); }
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

// =====================================================================================
// Float et prix de référence (16/12/2026, appris sur les ventes tradables du flux du 19/11 au 16/12)
// =====================================================================================
// Position du float dans son usure, de 0 (meilleur float possible de l'usure pour ce skin) à 1 (le pire) : bornes de
// l'usure ramenées à la vraie plage de float du skin (« fr » du catalogue : min, max) ; sans elle, bornes standard.
const WEAR_RANGE = { "Factory New": [0, 0.07], "Minimal Wear": [0.07, 0.15], "Field-Tested": [0.15, 0.38],
  "Well-Worn": [0.38, 0.45], "Battle-Scarred": [0.45, 1] };
function uOf(it, w) {
  const m = WEAR_RE.exec((it && it.n) || "");
  if (!m || typeof w !== "number" || !(w >= 0)) return NaN;    // (null >= 0 est vrai en JavaScript)
  let lo = WEAR_RANGE[m[1]][0], hi = WEAR_RANGE[m[1]][1];
  const fr = it.fr;
  if (fr && fr.length === 2 && fr[1] > fr[0]) { lo = Math.max(lo, fr[0]); hi = Math.min(hi, fr[1]); }
  if (!(hi - lo > 1e-6)) return 0;
  return clamp((w - lo) / (hi - lo), 0, 1);
}
// Effet du float sur le prix de vente (log), mesuré dans le flux sur les ventes d'un même skin et d'une même semaine :
// les meilleurs floats de l'usure se vendent plus cher, d'autant plus que le skin est cher. Armes : jusqu'à +5 % vers 1 €,
// +8 % vers 5 €, +10 % à partir de 20 €, pour le haut de l'usure, rien au-delà de 35 % de l'usure ; gants : jusqu'à +30 %
// sous 20 €, +40 % vers 50 €, +46 % au-dessus de 130 €, en baissant jusqu'à 80 % de l'usure ; couteaux : pas d'effet
// mesurable. prime (log du prix) = A × max(0, 1 − max(u, 0,05) / h) + T × max(0, 1 − u / 0,05), A et T interpolés en log
// du prix (ancres 1, 5, 20, 80, 300 €).
const FPREM = { anchors: [1, 5, 20, 80, 300],
  g: [{ h: 0.35, A: [0.050, 0.086, 0.114, 0.114, 0.114], T: [0.007, 0.004, 0, 0, 0] },          // armes
    { h: 1, A: [0, 0, 0, 0, 0], T: [0, 0, 0, 0, 0] },                                            // couteaux
    { h: 0.8, A: [0.124, 0.124, 0.124, 0.303, 0.408], T: [0.147, 0.147, 0.147, 0.092, 0.001] }] }; // gants
// Estimation qui s'améliore toute seule (24/12/2026) : book.json (« app ») transmet les réglages que le VM réapprend chaque
// nuit sur les 35 derniers jours du flux (apprend.py) : courbes de prime de float (fprem), marge (tp) et prix de vente (tpn)
// des offres trade-protect, baisse du marché en cours par groupe (fall). Les prix de « sales_t_x » y sont déjà ramenés au
// niveau du marché du jour (indice.py, toutes les 10 min) et chaque skin peut avoir son propre facteur de prime (« kf »).
// Un réglage absent ou hors bornes est ignoré : constantes de ce fichier.
let LEARNED = {};
function numsOk(v, lo, hi) {
  return Array.isArray(v) && v.length > 0 && v.every(x => Array.isArray(x) ? numsOk(x, lo, hi) : typeof x === "number" && x >= lo && x <= hi);
}
function setLearned(app) {
  const a = app || {}, L = {}, tab8 = m => Array.isArray(m) && m.every(r => Array.isArray(r) && r.length === 8);
  const f = a.fprem;
  if (Array.isArray(f) && f.length === 3 && f.every(P => P && P.h > 0.05 && P.h <= 1 && P.A && P.T && P.A.length === 5 && P.T.length === 5
      && numsOk(P.A, 0, 0.8) && numsOk(P.T, 0, 0.8))) L.fprem = f;
  if (a.tp && numsOk(a.tp.days, 0, 8) && tab8(a.tp.m) && a.tp.m.length === a.tp.days.length + 1 && numsOk(a.tp.m, 0, 0.3)) L.tp = a.tp;
  if (tab8(a.tpn) && a.tpn.length === 8 && numsOk(a.tpn, 0.5, 1)) L.tpn = a.tpn;
  if (Array.isArray(a.fall) && a.fall.length === 8 && numsOk(a.fall, 0, 0.2)) L.fall = a.fall;
  LEARNED = L;
  return L;
}
// Groupe de la prime de float : 0 armes, 1 couteaux, 2 gants, d'après le nom (« ★ » : couteau ou gants), comme la catégorie
// du flux pour les 12 186 items à float qu'il a vus.
function floatGroup(it) {
  const n = (it && it.n) || "";
  return !n.startsWith("★") ? 0 : /Gloves|Hand Wraps/.test(n) ? 2 : 1;
}
function interpLogPrice(ys, eur) {
  const xs = FPREM.anchors, x = clamp(Math.log(Math.max(eur, 0.01)), Math.log(xs[0]), Math.log(xs[xs.length - 1]));
  for (let i = 0; i < xs.length - 1; i++) {
    const a = Math.log(xs[i]), b = Math.log(xs[i + 1]);
    if (x <= b + 1e-12) return ys[i] + (ys[i + 1] - ys[i]) * (x - a) / (b - a);
  }
  return ys[ys.length - 1];
}
function floatPrem(g, u, eur, curves) {
  if (!(u >= 0)) return 0;
  const C = curves || FPREM.g, P = C[g] || C[0];
  return interpLogPrice(P.A, eur) * Math.max(0, 1 - Math.max(u, 0.05) / P.h) + interpLogPrice(P.T, eur) * Math.max(0, 1 - u / 0.05);
}
function medianArr(a) {
  const s = a.slice().sort((x, y) => x - y), n = s.length;
  return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
}
// Quantile pondéré : 1re valeur (triée) où le cumul des poids atteint q × total (cumul et total dans l'ordre trié, comme
// numpy.cumsum + searchsorted de l'analyse : mêmes choix en cas d'égalité).
function wQuantile(v, w, q) {
  const o = v.map((_, i) => i).sort((i, j) => v[i] - v[j]), c = [];
  let t = 0;
  for (const i of o) { t += w[i]; c.push(t); }
  for (let i = 0; i < o.length; i++) if (c[i] >= q * t) return v[o[i]];
  return v[o[o.length - 1]];
}
// Prix de référence d'un item, pour un float u0 (NaN : item sans float ou float inconnu), à l'heure nowMs, d'après ses ventes
// tradables des 7 derniers jours (« sales_t_x » de book.json) :
//  - ventes « à part » écartées : stickers, charms ou nametag, et Factory New sous 0,01 (floats de collection, vendus
//    jusqu'à 11 fois le prix habituel sous 2 €) ; s'il reste moins de 3 ventes, on les garde toutes ;
//  - chaque vente est ramenée au float u0 par la prime de float (floatPrem) ;
//  - ventes très à l'écart des autres (plus de ×1,35 ou moins de ×0,74 de leur médiane) écartées aussi ;
//  - médiane pondérée : les ventes récentes comptent plus (moitié moins chaque jour, plus un fond de 0,1 ; 2 jours avant que
//    les prix soient ramenés au marché du jour, 24/12/2026) et, pour
//    un float connu, celles de floats proches aussi (gaussienne de 0,2 en position d'usure) ; aucune vente ne pèse plus du
//    tiers du total : une seule vente récente ne fait pas le prix d'un marché mince. Quand ce prix dépasse la médiane brute
//    de plus de 10 % (c'est là que naissent les offres trop belles), ventes test surestimées de plus de 15 % : 21 % → 13 %
//    (34 % → 18 % avec 3 à 5 ventes) ; erreur médiane d'ensemble 3,2 → 3,3 %.
// Plafond de revente (cap) : 90e centile pondéré des mêmes ventes, rétréci vers +10 % quand il y en a peu (comme si 5
// ventes à +10 % s'ajoutaient), au moins +3 %, moins une marge de doute de 30 % / √(nombre de ventes) (24/12/2026 ; 10 %
// sans float, leur prix est trois fois plus stable) : on retient surtout les skins dont le prix est surestimé. Offres à 48 h
// rejouées du 05 au 21/12 : 73 % gagnantes au prix des ventes suivantes (63 % avec le calcul du 16/12, 52 % sans cette
// marge), gain total +19 % avec 40 % d'offres en moins.
// Validation (prix de chaque vente tradable du 07 au 15/12 prédit avec les 7 jours d'avant) : items à float, erreur médiane
// 3,3 % (avec la médiane simple d'avant : 4,0 %), 4,5 % de 50 à 200 € (5,5 %), 4,7 % au-dessus (5,9 %), 6,0 % pour les
// meilleurs floats au-dessus de 10 € (10,9 %), prix surestimés de plus de 15 % : 4,5 % des ventes (4,7 %) ; items sans
// float (200 dernières ventes, comme book.json) : 1,7 % (3,0 %), surestimés de plus de 15 % : 3,3 % (4,0 %). Plafond : dépassé
// par 16 % des ventes de gants à mauvais float (4,5 % avec le 90e centile brut, gonflé par les meilleurs floats) et par 15 %
// des ventes d'items sans float (29 % : le 90e centile brut des 7 jours est en retard sur un marché qui monte).
const REF = { HL: 1, FLOOR: 0.1, BW: 0.2, OUT: 0.3, WCAP: 3, CAP_PRIOR: 0.10, CAP_N0: 5, CAP_MIN: 0.03, CAP_MIN_SALES: 5,
  CAP_DOUBT: 0.30, CAP_DOUBT_NF: 0.10 };
// Ventes d'un item préparées une fois (log du prix, minute, position du float, vente à part), et résultats déjà calculés
// par float et par minute : la page recalcule toutes les offres à chaque changement de filtre.
const REF_PREP = typeof WeakMap !== "undefined" ? new WeakMap() : null;
function refPrep(it, b) {
  let P = REF_PREP && REF_PREP.get(b);
  if (P && P.it === it && P.S === b.sales_t_x && P.L === LEARNED) return P;
  const F = hasFloat(it.n), fn = F && it.n.includes("(Factory New)"), all = [], clean = [];
  for (const s of b.sales_t_x) {
    const w = F && s.length > 2 && s[2] >= 0 ? s[2] / 1e4 : NaN;
    const e = { lp: Math.log(s[0] / 100), min: s[1], u: F ? uOf(it, w) : NaN, apart: s[3] > 0 || (fn && w < 0.01) };
    all.push(e);
    if (!e.apart) clean.push(e);
  }
  P = { it, S: b.sales_t_x, L: LEARNED, kf: typeof b.kf === "number" ? clamp(b.kf, 0, 3) : 1,    // kf : facteur propre au skin
    F, g: F ? floatGroup(it) : 0, all, clean, use: clean.length >= 3 ? clean : all,
    eur: Math.exp(medianArr(all.map(e => e.lp))), res: new Map() };    // eur : niveau de prix de l'item (prime de float)
  if (REF_PREP) REF_PREP.set(b, P);
  return P;
}
function refPrice(it, b, u0, nowMs) {
  if (!it || !b || !b.sales_t_x || !b.sales_t_x.length) return null;
  const P = refPrep(it, b), nowMin = Math.floor((nowMs || Date.now()) / 60000);
  const uKnown = P.F && u0 >= 0, key = (uKnown ? u0 : -1) + "|" + nowMin;
  let r = P.res.get(key);
  if (r) return r;
  const fc = LEARNED.fprem, use = P.use, p0 = uKnown ? P.kf * floatPrem(P.g, u0, P.eur, fc) : 0;
  const adj = use.map(e => e.lp - (P.F ? P.kf * floatPrem(P.g, e.u, P.eur, fc) : 0) + p0);
  const m = medianArr(adj);
  let keep = adj.map(a => Math.abs(a - m) <= REF.OUT);
  if (!keep.some(x => x)) keep = keep.map(() => true);
  const v = [], wt = [];
  let apartKept = 0;                                      // ventes à part parmi celles comptées
  use.forEach((e, i) => {
    if (!keep[i]) return;
    if (e.apart) apartKept++;
    let w = Math.pow(0.5, Math.max(0, (nowMin - e.min) / 1440) / REF.HL) + REF.FLOOR;
    if (uKnown) { const du = ((e.u >= 0 ? e.u : u0) - u0) / REF.BW; w *= Math.exp(-0.5 * du * du); }
    v.push(adj[i]); wt.push(w);
  });
  if (wt.length >= 3) {                                   // aucune vente ne pèse plus du tiers du total
    for (let k = 0; k < 3; k++) {
      let t = 0;
      for (const x of wt) t += x;
      for (let i = 0; i < wt.length; i++) wt[i] = Math.min(wt[i], t / REF.WCAP);
    }
  }
  const med = wQuantile(v, wt, 0.5), q90 = wQuantile(v, wt, 0.9);
  let sw = 0, sw2 = 0;
  for (const x of wt) { sw += x; sw2 += x * x; }
  const neff = sw * sw / sw2, d = (neff * (q90 - med) + REF.CAP_N0 * REF.CAP_PRIOR) / (neff + REF.CAP_N0);
  const cap = med + Math.max(d, REF.CAP_MIN) - (P.F ? REF.CAP_DOUBT : REF.CAP_DOUBT_NF) / Math.sqrt(v.length);
  r = { med: Math.exp(med), cap: Math.exp(cap), n: v.length, nAll: P.all.length,
    apart: P.all.length - P.clean.length, apartKept, outliers: use.length - v.length,
    usedApart: use === P.all && P.clean.length < P.all.length,
    u0: uKnown ? u0 : NaN, prem: p0, eur: P.eur };
  if (P.res.size > 64) P.res.clear();
  P.res.set(key, r);
  return r;
}
// Ce qui ne dépend que de l'item et du float visé (calculé une fois par item et par float) : ventes tradables par jour D
// (flux, 7 j ; avec moins de 24 h de flux, λ de l'API comme lambdaOf), prix de référence (ref = refPrice(…) pour le float u0,
// au moins 3 ventes ; sans ref, médiane brute des ventes tradables), float et sa position, catégorie, annonces tradables.
function delaiItem(it, b, hoursCovered, ref, u0) {
  const hc = hoursCovered > 0 ? hoursCovered : 0;
  const S7 = b.sales_t_7d || 0;
  const D = hc >= 24 ? S7 / (Math.min(hc, 168) / 24) : lambdaOf(it, b, hc);
  const q = b.sale_p10_p50_p90_7d, medOk = S7 >= 3 && !!q && q[1] > 0;
  const F = hasFloat(it.n) ? 1 : 0, nf = 1 - F, cat = catOf(it), C = DELAI.coef;
  const LD = Math.log(D + 0.2), LQ = Math.log1p(Math.max(0, b.q_t || 0));
  // nouvelles annonces tradables moins chères que R attendues par jour : arrivées (7 j) × part sous R
  const arrQ = b.arr_t_q && b.arr_t_7d > 0 && hc > 0 ? b.arr_t_q.map(x => x / 100) : null;
  const arrPerDay = arrQ ? b.arr_t_7d / (Math.min(hc, 168) / 24) : 0;
  const uu = F && u0 >= 0 ? u0 : 0.7;                       // float inconnu : comme à l'apprentissage
  const x = { LD, LD_F: LD * F, norel: medOk ? 0 : 1, F, g_cont: cat === "Container" ? nf : 0, g_stick: cat === "Sticker" ? nf : 0,
    g_agent: cat === "Agent" ? nf : 0, LQ: LQ * nf, LQ_F: LQ * F,
    top_F: F * Math.max(0.1 - uu, 0) * 10, bad_F: F * Math.max(uu - 0.6, 0) / 0.4 };
  let s = 0;
  for (const k in x) s += C[k] * x[k];
  const med = !medOk ? null : ref && ref.med > 0 ? ref.med : q[1] / 100;
  return { D, med, F, cat, arrQ, arrPerDay, x, s, gapUnknown: gapUnknownOf(b.q_t) };
}
// Variables du modèle pour une revente au prix R (€), l'annonce suivante étant au prix wall (Infinity s'il n'y en a aucune,
// null si son prix est inconnu) : s = somme des coefficients × variables. pre = delaiItem(…) déjà calculé pour cet item.
function delaiVars(it, b, R, wall, hoursCovered, pre) {
  const P = pre || delaiItem(it, b, hoursCovered, refPrice(it, b, NaN, Date.now()), NaN), C = DELAI.coef, F = P.F;
  const rel = P.med ? clamp(Math.log(R / P.med), -1.5, 1.5) : 0;
  const gap = wall === null ? P.gapUnknown : isFinite(wall) ? clamp(Math.log(Math.max(wall, R) / R), 0, 0.7) : 0.7;
  const LP = Math.log(Math.max(R, 0.01));
  const nu = P.arrQ ? P.arrPerDay * fracBelow(P.arrQ, R) : 0;
  const rm = clamp(rel, -0.1, 0.1), rh = Math.max(rel - 0.1, 0);
  const s = P.s + C.rel_lo * Math.min(rel + 0.1, 0) * (1 - F) + C.rel_mid * rm + C.rel_hi * rh + (C.rel_mid_F * rm + C.rel_hi_F * rh) * F
    + C.gap_s * Math.min(gap, 0.05) + C.gap_l * Math.max(gap - 0.05, 0) + (C.LP + C.LP_F * F) * LP + C.NU * Math.log1p(nu / (P.D + 0.2));
  return { D: P.D, med: P.med, nu, F, rel, gap, s };
}
// Acheteurs attendus par heure d'activité, tranche par tranche : exp(base) × exp(s).
const EBASE = DELAI.base.map(Math.exp);
function delaiRates(x) { const e = Math.exp(x.s); return EBASE.map(r => r * e); }
// Nombre moyen d'acheteurs pendant a heures d'activité, et l'inverse (heures d'activité pour en attendre L).
function lamOfAct(rates, a) {
  const B = DELAI.bands;
  let L = 0;
  for (let j = 0; j < B.length && a > B[j]; j++) L += rates[j] * (Math.min(a, j + 1 < B.length ? B[j + 1] : Infinity) - B[j]);
  return L;
}
function actOfLam(rates, L) {
  const B = DELAI.bands;
  let acc = 0;
  for (let j = 0; j < B.length; j++) {
    const w = j + 1 < B.length ? B[j + 1] - B[j] : Infinity;
    if (acc + rates[j] * w >= L) return B[j] + (L - acc) / rates[j];
    acc += rates[j] * w;
  }
  return Infinity;
}
// Horloge d'activité du modèle (profil DELAI.profile, celui de l'apprentissage), refaite toutes les 10 min.
let DCLOCK = null;
function delaiClock(nowMs) {
  if (!DCLOCK || Math.abs(nowMs - DCLOCK.t) > 10 * 60e3) DCLOCK = { t: nowMs, c: buildClock(DELAI.profile, nowMs) };
  return DCLOCK.c;
}
// Lot de k exemplaires en tête de file. atLeast[m][j] = probabilité qu'au moins j exemplaires soient partis après m
// acheteurs (au-delà du dernier m calculé, tout est parti ou presque). Gardé en mémoire par taille de lot.
const CHAINS = new Map();
function lotChain(k, fam) {
  const key = fam + k;
  let ch = CHAINS.get(key);
  if (ch) return ch;
  const P = DELAI.lot[fam];
  let d = new Float64Array(k + 1);                     // d[r] = probabilité qu'il en reste r
  d[k] = 1;
  const atLeast = [];
  const keep = () => {
    const a = new Float64Array(k + 1);
    let s = 0;
    for (let r = 0; r <= k; r++) { s += d[r]; a[k - r] = s; }
    atLeast.push(a);
  };
  keep();
  for (let m = 1; m <= 150 && atLeast[m - 1][k] < 1 - 1e-7; m++) {
    const nd = new Float64Array(k + 1);
    nd[0] = d[0];
    for (let r = 1; r <= k; r++) {
      if (!d[r]) continue;
      nd[0] += d[r] * P.all;
      nd[r - Math.max(1, Math.ceil(P.frac * r - 1e-9))] += d[r] * (1 - P.all);
    }
    d = nd;
    keep();
  }
  ch = { k, fam, atLeast, cache: new Map() };
  CHAINS.set(key, ch);
  return ch;
}
// Probabilité qu'au moins j de nos exemplaires soient partis quand le nombre d'acheteurs suit une loi de Poisson de
// moyenne L, avec u annonces moins chères devant (inconnues, d'autres vendeurs : un acheteur chacune, d'abord).
// = somme sur n de P(le j-ième part au n-ième acheteur du lot) × P(au moins u + n acheteurs).
const U_MAX = 400;                                    // au-delà : délai infini (des jours de ventes devant, même liquide)
function lotProb(ch, j, L, u) {
  if (j <= 0) return 1;
  u = u || 0;
  const A = ch.atLeast, M = A.length - 1, top = u + M;
  if (!(L > 0)) return u === 0 ? A[0][j] : 0;
  // P(Poisson(L) >= x) pour x = 0..top, par la somme des probabilités (récurrence depuis le mode, sans dépassement)
  const mode = Math.min(top, Math.floor(L));
  const pm = new Float64Array(top + 1);
  let lp = -L + mode * Math.log(L) - lnFact(mode);
  pm[mode] = Math.exp(lp);
  for (let m = mode + 1; m <= top; m++) pm[m] = pm[m - 1] * L / m;
  for (let m = mode - 1; m >= 0; m--) pm[m] = pm[m + 1] * (m + 1) / L;
  let below = 0;                                      // P(Poisson < x)
  let acc = 0;
  for (let x = 0; x <= top; x++) {
    if (x >= u) {
      const n = x - u, step = n === 0 ? A[0][j] : A[n][j] - A[n - 1][j];
      if (step > 0) acc += step * Math.max(0, 1 - below);
    }
    below += pm[x];
  }
  return Math.min(1, acc);
}
const LNF = [0];
function lnFact(n) { for (let i = LNF.length; i <= n; i++) LNF[i] = LNF[i - 1] + Math.log(i); return LNF[n]; }
// Nombre moyen d'acheteurs pour qu'au moins j des nôtres soient partis une fois sur deux (médiane), u annonces devant.
function lotLamFor(ch, j, u) {
  const key = j * 1024 + (u || 0);
  let v = ch.cache.get(key);
  if (v !== undefined) return v;
  let lo = 0, hi = 1;
  while (lotProb(ch, j, hi, u) < 0.5 && hi < 1e5) { lo = hi; hi *= 2; }
  if (lotProb(ch, j, hi, u) < 0.5) v = Infinity;
  else {
    while (hi - lo > 1e-4 * hi) { const mid = (lo + hi) / 2; if (lotProb(ch, j, mid, u) >= 0.5) hi = mid; else lo = mid; }
    v = hi;
  }
  ch.cache.set(key, v);
  return v;
}
// Plafond de revente d'un lot : haut des ventes ramenées au float du lot (refPrice, au moins 5 ventes tradables en 7 jours),
// sinon comme avant (capOf : 90e centile brut, ou prix « Très rapide » sans concurrent) ; au plus 8 % au-dessus du prix le plus
// bas habituel du skin (« m24 » du carnet : médiane sur 24 h du prix le plus bas du marché, ramenée au float du lot), car les
// ventes se font près de ce prix : offres à 48 h rejouées du 09 au 25/12, 87 % gagnantes sans, 91 % avec, pour le même gain ;
// pour les items sans float, au plus le plafond de prix de Skinport.
const USUAL_CAP = 1.08;
function usualCap(b, prem) { return b && b.m24 > 0 ? floorCents(USUAL_CAP * b.m24 / 100 * Math.exp(prem || 0)) : null; }
function capFor(it, b, ref, lam, m, pr) {
  let cap = ref && (b.sales_t_7d || 0) >= REF.CAP_MIN_SALES
    ? { c: floorCents(ref.cap), src: "haut des ventes" + (ref.u0 >= 0 ? " ramenées à ce float" : ""), ref: true }
    : capOf(it, b, lam, m, pr);
  const uc = usualCap(b, ref ? ref.prem : 0);
  if (cap && uc !== null && uc < cap.c - 1e-9) cap = { c: uc, src: "8 % au-dessus du prix le plus bas habituel", usual: true };
  const spc = spCapOf(it, b);
  if (spc && (!cap || spc.c < cap.c - 1e-9)) {
    cap = { c: spc.c, src: "plafond de Skinport : " + spc.mult + " × le prix suggéré (" + spc.sp.toFixed(2) + " €)", sp: spc };
  }
  return cap;
}

// Délais de revente de n exemplaires à R (€), mur à wall, avec u annonces moins chères devant (elles partent d'abord).
// Tk = délai médian (heures réelles) pour que les n partent ; tFor(j) = délai médian pour que j des nôtres soient partis ;
// pWithin(H, j) = probabilité qu'au moins j des nôtres soient partis en H heures (j = n par défaut).
function delaiLot(it, b, R, wall, n, u, ctx) {
  // ctx.pre = delaiItem(…) déjà calculé pour l'item et le float du lot ; sinon calculé ici pour le float ctx.u0 (position dans
  // l'usure du pire exemplaire ; absent : inconnu)
  const pre = ctx.pre || delaiItem(it, b, ctx.hc, refPrice(it, b, ctx.u0, ctx.nowMs), ctx.u0);
  const x = delaiVars(it, b, R, wall, ctx.hc, pre), es = Math.exp(x.s);
  const fam = x.F ? "f" : "nf", P = DELAI.lot[fam];
  const k = Math.max(1, n), ahead = Math.max(0, Math.round(u || 0));
  const g = k === 1 ? 1 : P.c * Math.pow(k, P.gamma), ch = lotChain(k, fam);   // un exemplaire seul : modèle tel qu'appris
  const clock = ctx.dclock || delaiClock(ctx.nowMs || Date.now());
  const tFor = j => ahead > U_MAX ? Infinity : hoursFor(actOfLam(EBASE, lotLamFor(ch, j, ahead) / (g * es)), 24, clock);
  const buyersWithin = H => g * es * lamOfAct(EBASE, salesWithin(H, 24, clock));
  return { x, k, ahead, g, tFor, Tk: tFor(k), T1: tFor(1),
    pWithin: (H, j) => ahead > U_MAX ? 0 : lotProb(ch, j ?? k, buyersWithin(H), ahead) };
}

// Plafond de prix de Skinport pour les items sans float (caisses, stickers, agents…) : 2 × le prix suggéré, 3 × à partir de
// ~1,50 € de prix suggéré. Mesuré sur le flux : les lots remis en vente le sont pile à 2 × (Kilowatt 0,14 € pour 0,07 €,
// Horizon 1,64 € pour 0,82 €…) ou 3 × (Gamma 6,90 € pour 2,30 €) ; aucune remise en vente au-delà de 3 ×. Le prix suggéré
// est celui du flux (« sp » de book.json, ~15 % sous le « suggested_price » de l'API) ; sans lui, pas de plafond.
const SP_CAP_SWITCH = 1.5;
function spCapOf(it, b) {
  if (!it || hasFloat(it.n) || !(b && b.sp > 0)) return null;
  const sp = b.sp / 100, mult = sp < SP_CAP_SWITCH - 1e-9 ? 2 : 3;
  return { c: floorCents(mult * sp), sp, mult };
}

// Annonces tradables INCONNUES (pas vues dans le flux) moins chères que x, estimées d'après l'API : q_t annonces en
// tout, la moins chère au plancher des inconnues (sinon au min de l'API), la moitié sous la médiane des annonces
// (« tmed » de skins.json), réparties régulièrement (en échelle log) entre les deux ; au-delà de la médiane, au moins
// la moitié. On retire celles qu'on connaît. Ce sont des annonces qui passent avant les nôtres à la revente.
function unknownBelow(x, b, it, L, uf) {
  if (!(b.q_t > 0)) return 0;
  const mn = uf > 0 ? uf : (b.min_t || 0) / 100, md = it.tmed > 0 ? it.tmed : 0;
  if (!(mn > 0) || x <= mn + 1e-9) return 0;
  const F = md > mn + 1e-9 && x < md ? 0.5 * Math.log(x / mn) / Math.log(md / mn) : 0.5;
  let known = 0;
  for (const u of L) if (u.p < x - 1e-9) known += u.n || 1;
  return Math.max(0, b.q_t * F - known);
}
// Annonce suivante inconnue (16/12/2026, soir). Quand il reste des annonces pas vues dans le flux (souvent, celle au min
// de l'API comprise), rien ne dit qu'elles sont plus chères que notre revente : elle ne part vite que si elle reste la
// moins chère. Mesuré en rejouant le flux avec les photos de l'API toutes les 5 min (07–15/12, 1 754 achats de l'annonce
// la moins chère, photo juste avant et juste après, rien d'autre entre les deux) : juste après l'achat, une autre annonce
// est au même prix dans 17 à 63 % des cas (vendeurs en gros, prix alignés ; d'autant plus qu'il y a d'annonces), et
// sinon l'annonce suivante est à quelques % du min quand le min est au prix des ventes, vers la médiane des ventes quand
// il est bradé. NEXT_UNK : par décote du min (x = log(médiane des ventes 7 j / min), tranches xb) et nombre d'autres
// annonces (tranches qb), [part d'égalités, quantiles 10 / 25 / 50 / 75 / 90 % de l'annonce suivante quand elle est plus
// chère] ; en log par rapport au min si x < 0,03, par rapport à la médiane des ventes sinon. Appris du 07 au 11/12, testé
// du 12 au 15/12 : 18 / 39 / 59 / 79 % prévus, 19 / 40 / 56 / 74 % observés (reventes de +5 à +30 % au-dessus du min).
const NEXT_UNK = { xb: [-0.03, 0.03, 0.08, 0.16], qb: [10, 30, 100], qs: [0.1, 0.25, 0.5, 0.75, 0.9], cells: [
    [[0.04, 0.017, 0.025, 0.065, 0.196, 0.336], [0.23, 0.003, 0.010, 0.038, 0.079, 0.174], [0.35, 0.003, 0.008, 0.033, 0.083, 0.154], [0.55, 0.004, 0.010, 0.025, 0.056, 0.137]],
    [[0.17, 0.004, 0.016, 0.077, 0.216, 0.322], [0.28, 0.006, 0.013, 0.045, 0.110, 0.241], [0.48, 0.004, 0.008, 0.022, 0.076, 0.150], [0.63, 0.004, 0.009, 0.027, 0.057, 0.105]],
    [[0.14, -0.046, -0.007, 0.014, 0.166, 0.333], [0.14, -0.046, -0.007, 0.014, 0.166, 0.333], [0.23, -0.049, -0.028, 0.000, 0.056, 0.123], [0.27, -0.040, -0.028, 0.000, 0.019, 0.047]],
    [[0.03, -0.100, -0.064, 0.000, 0.035, 0.137], [0.03, -0.100, -0.064, 0.000, 0.035, 0.137], [0.04, -0.100, -0.073, -0.005, 0.033, 0.082], [0.21, -0.074, -0.063, -0.026, 0.004, 0.047]],
    [[0.10, -0.266, -0.147, -0.041, 0.001, 0.165], [0.10, -0.266, -0.147, -0.041, 0.001, 0.165], [0.11, -0.226, -0.119, -0.058, 0.000, 0.165], [0.17, -0.196, -0.109, -0.039, 0.006, 0.083]]] };
function nextCell(m, med, q) {
  const x = med > 0 ? Math.log(med / m) : 0;          // médiane inconnue : comme un min au prix des ventes
  let xi = 0, qi = 0;
  while (xi < NEXT_UNK.xb.length && x >= NEXT_UNK.xb[xi]) xi++;
  while (qi < NEXT_UNK.qb.length && q >= NEXT_UNK.qb[qi]) qi++;
  const c = NEXT_UNK.cells[xi][qi];
  return { tie: c[0], Q: c.slice(1), base: xi >= 2 ? med : m };
}
// Probabilité que l'annonce suivante (inconnue) soit plus chère que R, après le min m (médiane des ventes med, q autres
// annonces) : pas d'égalité au min, puis répartition linéaire entre les quantiles, prolongée aux deux bouts.
function nextAbove(R, m, med, q) {
  if (!(R > m)) return 1;
  const { tie, Q, base } = nextCell(m, med, q), P = NEXT_UNK.qs, z = Math.log(R / base);
  let F;
  if (z <= Q[0]) F = Math.max(0, P[0] - (Q[0] - z) * (P[1] - P[0]) / Math.max(Q[1] - Q[0], 1e-6));
  else if (z >= Q[4]) F = Math.min(1, P[4] + (z - Q[4]) * (P[4] - P[3]) / Math.max(Q[4] - Q[3], 1e-6));
  else {
    let i = 0;
    while (z > Q[i + 1]) i++;
    F = P[i] + (P[i + 1] - P[i]) * (z - Q[i]) / Math.max(Q[i + 1] - Q[i], 1e-9);
  }
  return (1 - tie) * (1 - F);
}
// Prix médian estimé de l'annonce suivante (le min lui-même si une égalité est plus probable qu'improbable).
function nextMedian(m, med, q) {
  const { tie, Q, base } = nextCell(m, med, q), P = NEXT_UNK.qs;
  if (tie >= 0.5) return m;
  const f = (0.5 - tie) / (1 - tie);                   // médiane des annonces suivantes plus chères que le min
  let z;
  if (f <= P[0]) z = Q[0];
  else { let i = 0; while (i < 3 && f > P[i + 1]) i++; z = Q[i] + (Q[i + 1] - Q[i]) * (f - P[i]) / (P[i + 1] - P[i]); }
  return Math.max(m, base * Math.exp(z));
}
// Délai d'un lot qui ne part que s'il reste le moins cher (proba pi) : sinon, on le compte comme invendu (prudent).
function mixHead(d, pi) {
  const k = d.k, cache = new Map();
  const tFor = j => {
    j = j ?? k;
    if (cache.has(j)) return cache.get(j);
    let t = Infinity;
    const lo0 = d.tFor(j);
    if (pi > 0.5 && isFinite(lo0)) {
      let lo = lo0, hi = Math.max(1, 2 * lo0);
      while (pi * d.pWithin(hi, j) < 0.5 && hi < 24 * 365) hi *= 2;
      if (pi * d.pWithin(hi, j) >= 0.5) {
        for (let i = 0; i < 40 && hi - lo > 0.01; i++) { const mid = (lo + hi) / 2; if (pi * d.pWithin(mid, j) >= 0.5) hi = mid; else lo = mid; }
        t = hi;
      }
    }
    cache.set(j, t);
    return t;
  };
  return { x: d.x, k, ahead: d.ahead, g: d.g, pi, base: d, tFor, get Tk() { return tFor(k); }, get T1() { return tFor(1); },
    pWithin: (H, j) => pi * d.pWithin(H, j) };
}
// Plus petit prix de revente brut qui laisse la marge minimale sur une annonce achetée au prix p.
function minResale(p, ctx) {
  let R = Math.ceil(Math.max(p + ctx.minEur, p * (1 + ctx.minPct / 100)) / (1 - 0.08) * 100 - 1e-6) / 100;
  while (net(R) - p < ctx.minEur - 1e-9 || net(R) - p < p * ctx.minPct / 100 - 1e-9) R = Math.round(R * 100 + 1) / 100;
  return R;
}

// Meilleur lot d'annonces tradables d'un skin. it = entrée de skins.json, b = entrée de book.json,
// ctx = { minEur (gain minimal du lot), minPct (marge minimale de chaque annonce, en %), horizonH, budget,
// hc (heures de flux), nowMs (heure du calcul, pour l'activité selon l'heure), unknown: "estimate" | "ignore" }.
// Prix du carnet en centimes.
// Page des prix (mode « Annonces ») : ctx.firstLevel = seulement le niveau le moins cher (achat au min, comme la page
// des prix) ; ctx.anyMargin = revente visée même sans marge (pas de prix plancher ni de gain minimal) : la page des
// prix calcule elle-même l'écart avec le prix d'achat ; ctx.keepSlow = garder le prix visé (non baissé) même si les
// annonces ne partent pas dans le délai (délai réel dans Tk).
// On achète les niveaux de prix les moins chers en entier (une partie d'un niveau laisserait des annonces au même
// prix devant les nôtres), et on revend 1 centime sous le niveau suivant ou sous le plancher des annonces
// inconnues (le « mur »), plafonné au haut des ventes récentes et, pour les items sans float, au plafond de Skinport
// (2 × ou 3 × le prix suggéré) ; si le lot ne part pas dans le délai (délai médian du dernier exemplaire, modèle
// delaiLot), on baisse le prix (le délai croît avec le prix) tant que la marge de chaque annonce reste respectée.
function bestLot(it, b, ctx) {
  if (!it || !b) return null;
  const pr = famOf(it);
  const lam = lambdaOf(it, b, ctx.hc);
  const m = medianOf(it, b);
  if (!(lam > 0) || !(m > 0)) return null;
  const L = levelsOf(b);
  if (!L.length) return null;
  const exported = L.reduce((a, l) => a + (l.unknown ? 0 : l.n), 0);
  const truncated = (b.known_t || 0) > exported;            // niveaux au-delà des 40 exportés
  const knownAll = (b.known_t || 0) + (b.api_floor_t ? 1 : 0);
  const complete = b.q_t > 0 && knownAll >= b.q_t;            // toutes les annonces tradables sont connues
  const estimate = ctx.unknown !== "ignore" && !complete;
  const uf = complete ? null : ufloorOf(b);
  // Annonce suivante inconnue (voir NEXT_UNK) : il reste des annonces inconnues et rien ne dit qu'elles sont plus chères
  // que notre revente (pas de plancher des inconnues au-dessus de ce qu'on achète). La revente ne part que si elle reste
  // la moins chère : on compte la chance que l'annonce suivante (après la moins chère du marché, L[0]) soit au-dessus.
  // Lot de plusieurs annonces : la 2e moins chère du marché peut être l'une des nôtres, la vraie suivante est alors plus
  // chère (prudent). Mode « estimate » : pas ici, les annonces inconnues devant nous y sont déjà comptées (U).
  const unkLeft = complete ? 0 : Math.max(0, (b.q_t || 0) - knownAll);
  const qs7 = b.sale_p10_p50_p90_7d, rawMed = (b.sales_t_7d || 0) >= 3 && qs7 && qs7[1] > 0 ? qs7[1] / 100 : NaN;
  const unit = { minEur: 0.01, minPct: ctx.minPct || 0 };     // marge de chaque annonce ; ctx.minEur = gain du lot
  const H = ctx.horizonH + 1e-9;
  const dctx = { hc: ctx.hc, nowMs: ctx.nowMs, dclock: ctx.dclock || delaiClock(ctx.nowMs || Date.now()), pre: null };
  // Float du lot : le pire des exemplaires (position dans l'usure la plus haute), inconnu si l'un d'eux l'est (annonce pas
  // vue dans le flux, ou au-delà des annonces exportées une à une) : prix de référence prudent (pire float).
  const F = hasFloat(it.n), trad = b.tradable || [], byU = new Map();
  let ti = 0, uMax = -1, wWorst = null, uUnknown = false;
  const forU = u0 => {
    const key = u0 >= 0 ? u0 : -1;
    let v = byU.get(key);
    if (!v) {
      const ref = refPrice(it, b, u0, ctx.nowMs);
      v = { ref, cap: capFor(it, b, ref, lam, m, pr), pre: delaiItem(it, b, ctx.hc, ref, u0) };
      byU.set(key, v);
    }
    return v;
  };
  let best = null, cost = 0, k = 0;
  for (let j = 0; j < (ctx.firstLevel ? Math.min(1, L.length) : L.length); j++) {
    const lv = L[j];
    if (ctx.budget > 0 && cost + lv.p * lv.n > ctx.budget + 1e-9) break;
    cost += lv.p * lv.n;
    k += lv.n;
    if (F) {
      for (let i = 0; i < lv.n; i++) {
        const x = lv.unknown ? null : trad[ti++], u = x && x[2] != null ? uOf(it, x[2]) : NaN;
        if (!(u >= 0)) uUnknown = true;
        else if (u > uMax) { uMax = u; wWorst = x[2]; }
      }
    }
    const fu = forU(F && !uUnknown ? uMax : NaN), cap = fu.cap;
    if (!cap || !(cap.c > 0)) continue;
    dctx.pre = fu.pre;
    let wall, wallKind;
    if (j + 1 < L.length) { wall = L[j + 1].p; wallKind = L[j + 1].unknown ? "api" : "connue"; }
    else if (truncated) break;
    else { wall = Infinity; wallKind = complete ? "aucune" : "inconnue"; }
    if (uf !== null && uf > lv.p + 1e-9 && uf < wall - 1e-9) { wall = uf; wallKind = "inconnues"; }
    const wallLv = wallKind === "connue" ? L[j + 1] : null;     // niveau du mur (prix pas revus : wallLv.old)
    const Rmax = floorCents(Math.min(wall - 0.01, cap.c)), Rmin = ctx.anyMargin ? 0.01 : minResale(lv.p, unit);
    if (Rmin > Rmax + 1e-9) continue;
    // pas d'annonce suivante inconnue à craindre si les inconnues sont toutes au-dessus du lot : plancher relevé sur les
    // photos (uf), ou annonce au min de l'API (le moins cher de tout le marché) pas achetée
    const floorAbove = (uf !== null && uf > lv.p + 1e-9) || L.some(l => l.unknown && l.p > lv.p + 1e-9);
    const nxt = !estimate && unkLeft >= 1 && !floorAbove ? { m: L[0].p, med: rawMed, q: Math.max(1, (b.q_t || 0) - 1) } : null;
    const at = R => {
      const U = estimate ? unknownBelow(R, b, it, L, uf) : 0;
      let wd = wallKind === "inconnue" ? null : wall;
      // annonce suivante inconnue : délai calculé avec l'écart habituel, sauf si l'annonce connue au-dessus est plus proche
      if (nxt && !(isFinite(wall) && Math.log(Math.max(wall, R) / R) < dctx.pre.gapUnknown)) wd = null;
      let d = delaiLot(it, b, R, wd, k, U, dctx);
      if (nxt) d = mixHead(d, nextAbove(R, nxt.m, nxt.med, nxt.q));
      return { R, U, d, get T() { return d.Tk; } };
    };
    // vendu dans le délai (délai médian ≤ H) ; lot mélangé (annonce suivante inconnue) : sans chercher le délai exact
    const fits = s => s.d.pi !== undefined ? s.d.pi * s.d.base.pWithin(H, s.d.k) >= 0.5 : s.T <= H;
    let s = at(Rmax), lowered = false;
    if (!fits(s) && !fits(at(Rmin))) {
      if (!ctx.keepSlow) continue;
      // page des prix : aucun prix ne vend dans le délai, on garde le prix visé le plus haut (délai affiché)
    } else if (!fits(s)) {
      let lo = Math.round(Rmin * 100), hi = Math.round(Rmax * 100);   // centimes : lo tient le délai, hi non
      while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (fits(at(mid / 100))) lo = mid; else hi = mid; }
      s = at(lo / 100); lowered = true;
    }
    const netR = net(s.R), gain = k * netR - cost;
    if (!best || gain > best.gain + 1e-9) {
      best = { k, j, R: s.R, netR, cost, gain, U: s.U, d: s.d, Tk: s.T, T1: s.d.T1, pAll: s.d.pWithin(ctx.horizonH),
        p24: s.d.pWithin(24, 1), D: s.d.x.D, nu: s.d.x.nu, med: s.d.x.med, relMed: s.d.x.med ? s.R / s.d.x.med - 1 : null,
        wall, wallKind, wallLv, lowered, gapU: wallKind === "inconnue" && !nxt ? dctx.pre.gapUnknown : null,
        nextUnk: !!nxt, nextPi: nxt ? s.d.pi : null, nextMed: nxt ? nextMedian(nxt.m, nxt.med, nxt.q) : null, unkLeft,
        capped: !lowered && cap.c <= wall - 0.01 + 1e-9, capSrc: cap.src, cap: cap.c, capSp: cap.sp || null, capRef: !!cap.ref, capUsual: !!cap.usual, lam, m,
        ref: fu.ref, u0: F && !uUnknown ? uMax : null, w0: F && !uUnknown ? wWorst : null, uUnknown: F && uUnknown };
    }
  }
  if (!best || (!ctx.anyMargin && best.gain < (ctx.minEur || 0) - 1e-9)) return null;
  best.levels = L.slice(0, best.j + 1).map(l => Object.assign({}, l, { gain: best.netR - l.p }));
  // Exemplaires un par un, dans l'ordre de revente (usure tirée des annonces exportées une à une, s'il y en a).
  best.units = [];
  let known = 0;
  for (const l of best.levels) {
    for (let i = 0; i < l.n; i++) {
      const x = l.unknown ? null : trad[known++];
      best.units.push({ p: l.p, age: x ? x[1] : l.age, wear: x ? x[2] : null, t: x ? x[3] || null : null, t1: x ? x[4] || null : null,
        pp: x ? x[5] ?? null : null, when: l.unknown ? l.when : null, unknown: l.unknown, gain: best.netR - l.p,
        T: best.d.tFor(best.units.length + 1) });
    }
  }
  best.unknownIncluded = best.levels.some(u => u.unknown);
  best.tNewest = lotListedInfo(best, 0).t;
  best.knownAll = knownAll;
  best.coverage = b.q_t > 0 ? Math.min(1, knownAll / b.q_t) : null;
  best.unknownCount = Math.max(0, (b.q_t || 0) - knownAll);
  best.roi = best.cost > 0 ? best.gain / best.cost : 0;
  delete best.d;
  return best;
}

// Volatilité journalière provisoire : écarts entre les prix typiques des ventes sur 24 h / 7 j / 30 j / 90 j
// (âges moyens 0,5 / 3,5 / 15 / 45 jours), bornée entre 5 % (SIGMA_MIN) et 10 % par jour.
function sigmaOf(it) {
  const pts = [[0.5, it.h24], [3.5, it.h7], [15, it.h30], [45, it.h90]].filter(x => x[1] > 0);
  if (pts.length < 2) return { s: SIGMA_DEFAULT, src: "par défaut (pas assez de ventes)" };
  let acc = 0;
  for (let i = 0; i + 1 < pts.length; i++) {
    const r = Math.log(pts[i][1] / pts[i + 1][1]);
    acc += r * r / (pts[i + 1][0] - pts[i][0]);
  }
  const s = Math.sqrt(acc / (pts.length - 1));
  return { s: Math.min(0.10, Math.max(SIGMA_MIN, s)), src: "provisoire (prix typiques des ventes 24 h / 7 j / 30 j / 90 j)" };
}
// Revente tout de suite SOUS trade-protect (miroir de tpOf de la page des prix / FastSellModel.computeTp).
function tpFactor(days) { return TP.D0 - TP.SLOPE * Math.max(0, Math.min(8, days)); }
function tpNowPrice(it, days) {
  if (it.xs > 0 && it.ask > 0) {
    const pr = famOf(it);
    const ref = it.xs * tpFactor(days);
    const cap = Math.min(it.ask, it.min > 0 ? it.min : it.ask) - 0.01;
    const lamEff = Math.pow(it.xl || 0, FS.LEXP);
    const xStar = -Math.log(1 - FS.TARGET), xMax = FS.H * lamEff * TP.KAPPA * pr.aMax;
    const r = xMax >= xStar ? pr.rLo * Math.pow(xMax / xStar, 1 / pr.b) : pr.rLo;
    return Math.max(0.01, floorCents(Math.min(ref * r, cap)));
  }
  return it.xf > 0 ? Math.max(0.01, floorCents(it.xf * tpFactor(days))) : 0;
}
// Offres trade-protect (24/12/2026) : valeur = prix de référence tradable au float de l'offre, aujourd'hui. Marge retirée
// (log) : z × marge apprise (mauvais cas sur six de l'évolution de la valeur jusqu'à 1 jour après la fin de la protection, par
// groupe et par jours restants, plus la baisse du marché en cours ; la hausse n'est jamais comptée) + doute (peu de ventes).
// Constantes de repli mesurées du 26/11 au 23/12 (24 326 offres, 14 483 suivies jusqu'à la fin de leur protection) ; mêmes
// valeurs et mêmes fonctions que delai.py (VM). Groupes : armes 1-10, 10-50, > 50 €, couteaux, gants, caisses, stickers, autres.
const TP_MARGIN = { days: [3, 6], m: [0.03, 0.05, 0.07].map(x => new Array(8).fill(x)) };
// Prix d'une vente encore sous protection / valeur du même item tradable, par jour restant (0-1, 1-2, … 7-8).
const TP_NOW = [[0.954, 0.942, 0.934, 0.934, 0.923, 0.911, 0.880, 0.816], [0.948, 0.923, 0.910, 0.901, 0.900, 0.880, 0.853, 0.803],
  [0.949, 0.929, 0.920, 0.914, 0.914, 0.909, 0.864, 0.831], [0.941, 0.924, 0.921, 0.906, 0.906, 0.898, 0.863, 0.820],
  [0.932, 0.921, 0.914, 0.904, 0.904, 0.880, 0.841, 0.786], [0.977, 0.972, 0.972, 0.972, 0.967, 0.967, 0.962, 0.848],
  [0.932, 0.932, 0.924, 0.924, 0.920, 0.900, 0.811, 0.801], [0.938, 0.929, 0.920, 0.914, 0.911, 0.907, 0.871, 0.834]];
const DOUBT = 0.15, DOUBT_NF = 0.05;          // avec float, sans float
function doubt(n, f) { return (f ? DOUBT : DOUBT_NF) / Math.sqrt(Math.max(1, n)); }
function tpMargin(g, days) {
  const T = LEARNED.tp || TP_MARGIN, fall = LEARNED.fall ? LEARNED.fall[g] : 0;
  let k = 0;
  for (const d of T.days) if (days > d) k++;
  return T.m[k][g] + Math.min(0.10, Math.max(0, fall) * (days + 1));
}
function tpNow(g, days) {
  const v = (LEARNED.tpn || TP_NOW)[g], x = clamp(days, 0, 8) - 0.5, i = clamp(Math.floor(x), 0, 6);
  return v[i] + (v[i + 1] - v[i]) * clamp(x - i, 0, 1);
}
// Valeur estimée V (€) d'un exemplaire de prime prem (log), bornée par le carnet : null si elle dépasse 1,35 × la médiane brute
// des ventes (skin à deux niveaux de prix, comme l'AWP Asiimov BS : 70 €, ou 300 € quand il est très usé) ; au plus 1,2 ×
// l'annonce tradable la moins chère, prime comprise.
function bounded(V, prem, b) {
  const f = Math.exp(prem), q = b.sale_p10_p50_p90_7d;
  if (q && q[1] > 0 && V > 1.35 * q[1] / 100 * f) return null;
  return b.min_t > 0 ? Math.min(V, 1.2 * b.min_t / 100 * f) : V;
}
// Offres d'un skin valorisées à leur float ; undefined si le carnet ne donne pas le groupe de l'indice (ancien book.json) ou
// s'il y a moins de 3 ventes tradables propres en 7 jours : ancien calcul (tpOffers).
function tpOffersLearned(it, b, ctx) {
  const g = b.g, now = ctx.sell === "now", nowMs = ctx.nowMs || Date.now(), q = b.sale_p10_p50_p90_7d;
  if (!(g >= 0 && g < 8) || !b.sales_t_x) return undefined;
  const r0 = refPrice(it, b, NaN, nowMs);
  if (!r0 || r0.nAll - r0.apart < 3) return undefined;
  if (q && q[2] > 0 && Math.min(...b.tp.map(x => x[0])) > 1.6 * q[2]) return null;      // aucune offre ne peut être rentable
  const F = hasFloat(it.n), sc = spCapOf(it, b), dclock = delaiClock(nowMs), offers = [];
  b.tp.forEach((x, i) => {
    const p = x[0] / 100, d = Math.max(0, x[1] - (ctx.ageDays || 0));
    if (d > ctx.maxDays + 1e-9) return;
    const u = F && typeof x[2] === "number" ? uOf(it, x[2]) : NaN, r = refPrice(it, b, u, nowMs);
    let V0 = r.n >= 3 ? bounded(r.med, r.prem, b) : null;    // valeur tradable aujourd'hui, à ce float
    if (V0 === null) return;
    if (sc) V0 = Math.min(V0, sc.c);
    const V = now ? V0 * tpNow(g, d) : V0;                   // valeur au moment de la revente
    const m = ctx.z * tpMargin(g, now ? 2 : d) + doubt(r.n, F);
    let resale = V * Math.exp(-m);
    if (now) {                                              // sous protection : passer devant les autres offres et le min tradable
      for (let j = 0; j < b.tp.length; j++) if (j !== i) resale = Math.min(resale, b.tp[j][0] / 100 - 0.01);
      if (it.ask > 0) resale = Math.min(resale, it.ask - 0.01);
    }
    resale = floorCents(resale);
    const netR = net(resale), gap = netR - p, exposure = now ? 2 : d + 2;
    if (gap < ctx.minEur - 1e-9 || gap < p * ctx.minPct / 100 - 1e-9) return;
    // chances de revendre sous 48 h une fois l'item tradable, à ce prix (modèle de délai, annonce suivante inconnue)
    const p48 = delaiLot(it, b, resale, null, 1, 0, { hc: ctx.hc, dclock, pre: delaiItem(it, b, ctx.hc, r, u) }).pWithin(48);
    if (!now && ctx.minProb > 0 && p48 < ctx.minProb - 1e-9) return;
    offers.push({ p, d, wear: x[2], t: x[3] || null, t1: x[4] || null, pp: x[5] ?? null, V0, V, resale, netR, gapExp: net(V) - p,
      margin: net(V) - netR, marginPct: 1 - Math.exp(-m), gap, roi: gap / p, roiDay: gap / p / exposure, exposure, p48,
      n: r.n, prem: r.prem, u: u >= 0 ? u : null });
  });
  if (!offers.length) return null;
  offers.sort((a, c) => c.gap - a.gap);
  return { learned: true, g, offers, best: offers[0], prob: offers[0].p48 };
}
// Offres trade-protect d'un skin, chacune avec sa marge de sécurité. ctx = { z, maxDays, minEur, minPct,
// minProb (0-1 : probabilité minimale de revendre sous 48 h une fois l'item tradable, « xp »),
// sell: "after" | "now", ageDays (âge du carnet, retiré des jours restants) }.
// Valeur apprise d'abord (tpOffersLearned) ; sinon, calcul d'avant le 24/12 : prix « Très rapide » et volatilité. La marge y
// suppose une revente ~2 jours après la fin de la protection : d'où le filtre sur xp.
function tpOffers(it, b, ctx) {
  if (!it || !b || !(b.tp && b.tp.length)) return null;
  const L = tpOffersLearned(it, b, ctx);
  if (L !== undefined) return L;
  if (!(it.xf > 0)) return null;
  if (ctx.sell !== "now" && ctx.minProb > 0 && !((it.xp || 0) >= ctx.minProb - 1e-9)) return null;
  const sg = sigmaOf(it);
  const offers = [];
  for (const x of b.tp) {
    const p = x[0] / 100, d = Math.max(0, x[1] - (ctx.ageDays || 0));
    if (d > ctx.maxDays + 1e-9) continue;
    const resale = ctx.sell === "now" ? tpNowPrice(it, d) : it.xf;
    if (!(resale > 0)) continue;
    const netR = net(resale);
    const exposure = ctx.sell === "now" ? 2 : d + 2;            // jours pendant lesquels le prix peut bouger
    const marginPct = 1 - Math.exp(-ctx.z * sg.s * Math.sqrt(exposure));
    const gapExp = netR - p, margin = netR * marginPct, gap = gapExp - margin;
    offers.push({ p, d, wear: x[2], t: x[3] || null, t1: x[4] || null, pp: x[5] ?? null, resale, netR, gapExp, margin, marginPct, gap,
      roi: gap / p, roiDay: gap / p / exposure, exposure });
  }
  if (!offers.length) return null;
  offers.sort((a, c) => c.gap - a.gap);
  const best = offers[0];
  if (best.gap < ctx.minEur - 1e-9 || best.gap < best.p * ctx.minPct / 100 - 1e-9) return null;
  return { sigma: sg, offers, best, prob: it.xp || 0 };
}

// État du flux à partir de book.json. Le relevé des prix (rest_t0, toutes les 5 min) est le seul à voir les annonces absentes
// du flux et les changements de prix : au-delà de 20 min, des prix affichés peuvent être faux même si le flux est vivant.
function feedProblem(book, nowMs) {
  if (!book) return null;
  if (book.feed_down_since) return { since: book.feed_down_since, what: "Flux interrompu" };
  if (book.feed_last_event && nowMs - book.feed_last_event > 15 * 60e3) return { since: book.feed_last_event, what: "Aucun événement du flux" };
  if (book.generated && nowMs - book.generated > 6 * 60e3) return { since: book.generated, what: "Annonces pas mises à jour" };
  if (book.rest_t0 && nowMs - book.rest_t0 > 20 * 60e3) return { since: book.rest_t0, what: "Prix pas relevés" };
  return null;
}

// Items dont la valeur dépend du # de l'exemplaire (template d'un charm, % de bleu, % de fade) : exclus des lots et
// des offres trade-protect (leurs ventes mélangent exemplaires ordinaires et recherchés), montrés dans l'onglet
// « Patterns rares ». Même liste que pattern_item() de deals.py et family() de patterns.py (VM).
const PATTERN_FAMILIES = { "Heat Treated": "ht", "Case Hardened": "ch", "Fade": "fade" };
function patternFamily(name) {
  if (name.startsWith("Charm |") || name.startsWith("Souvenir Charm |")) return "charm";
  const i = name.indexOf("|");
  return i < 0 ? null : (PATTERN_FAMILIES[name.slice(i + 1).split("(")[0].trim()] || null);
}
function isPatternItem(name) { return patternFamily(name) !== null; }
const PAT_FAMILY_LABEL = { charm: "Charm", ht: "Heat Treated", ch: "Case Hardened", fade: "Fade" };
// « #72 352 » (template d'un charm), « 62.7 % bleu », « 98.3 % fade » (décimales avec un point, comme le reste de la page)
function fmtPatX(fam, x, short) {
  if (fam === "charm") return "#" + String(Math.round(x)).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
  return String(Math.round(x * 10) / 10) + " %" + (short ? "" : fam === "fade" ? " fade" : " bleu");
}
function durTxt(ms) {
  const m = Math.max(0, Math.round(ms / 60000));
  if (m < 90) return m + " min";
  const h = m / 60;
  return h < 48 ? (h < 10 ? h.toFixed(1).replace(".", ",") : Math.round(h)) + " h" : Math.floor(Math.round(h) / 24) + " j " + Math.round(h) % 24 + " h";
}
// Heure d'une annonce : « 14:32 » aujourd'hui, « hier 23:10 », sinon « 24/11 09:10 » (heure locale du navigateur).
function fmtWhen(ms, nowMs) {
  const d = new Date(ms), n = new Date(nowMs), pad = x => String(x).padStart(2, "0");
  const hm = pad(d.getHours()) + ":" + pad(d.getMinutes());
  const days = Math.round((new Date(n.getFullYear(), n.getMonth(), n.getDate()) - new Date(d.getFullYear(), d.getMonth(), d.getDate())) / 86400e3);
  return days === 0 ? hm : days === 1 ? "hier " + hm : pad(d.getDate()) + "/" + pad(d.getMonth() + 1) + " " + hm;
}
// Mise en vente d'une annonce (exemplaire d'un lot ou offre trade-protect) : { main, sub, title, t }, t = heure retenue
// pour trier (la plus ancienne possible si elle est estimée). Annonce vue dans le flux : heure exacte de sa dernière
// mise en vente (t), « prix changé » ou « remise en vente » si elle avait déjà été vue avant (t1 = 1re apparition,
// pp = prix d'avant en centimes). Annonce inconnue au min API : when = [S, R, plus_ancienne] (floor_when, book.py).
function listedInfo(u, nowMs) {
  if (u.unknown) {
    const w = u.when, base = "Annonce pas vue dans le flux : heure estimée sur les photos de l'API (toutes les 5 min, 10 à 20 min de retard). ";
    if (!w) return { main: "—", sub: "", title: "Annonce pas vue dans le flux : heure inconnue", t: null };
    const [S, R, older] = w;
    if (R === S && !older)
      return { main: "≈ " + fmtWhen(S, nowMs), sub: "photo API", t: R,
        title: base + "Le min est descendu à ce prix sur la photo de " + fmtWhen(S, nowMs) + " : nouvelle annonce, ou prix baissé, peu avant." };
    return { main: "≤ " + fmtWhen(S, nowMs), sub: older ? "peut-être bien avant" : "après " + fmtWhen(R, nowMs), t: R,
      title: base + (older ? "Le min était déjà à ce prix ou moins au début de l'historique des photos (" + fmtWhen(R, nowMs) + ")."
        : "Une annonce moins chère la cachait : elle est apparue entre " + fmtWhen(R, nowMs) + " et " + fmtWhen(S, nowMs) + ".") };
  }
  if (!u.t) return { main: "—", sub: "", title: "", t: null };
  const rel = "il y a " + durTxt(nowMs - u.t), stale = nowMs - u.t > STALE_MS;   // stale : prix pas revu depuis 24 h
  let r;
  if (u.t1 && u.t1 < u.t - 60e3) {
    const changed = u.pp !== null && u.pp !== undefined && u.pp !== Math.round(u.p * 100);
    r = { main: fmtWhen(u.t, nowMs), sub: changed ? "prix changé, était " + (u.pp / 100).toFixed(2) + " €" : "remise en vente", t: u.t,
      title: rel + " · 1re mise en vente vue " + fmtWhen(u.t1, nowMs) };
  } else r = { main: fmtWhen(u.t, nowMs), sub: rel, title: "Mise en vente vue dans le flux", t: u.t };
  r.stale = stale;
  if (stale) r.title += "\n" + STALE_TITLE;
  return r;
}
// Annonces d'un lot dont le prix n'a pas été revu depuis 24 h : d'après les niveaux du carnet (toutes, même au-delà
// des 40 annonces exportées une à une), sinon (ancien book.json) d'après les annonces exportées.
function lotOld(lot, nowMs) {
  if (lot.levels.every(l => l.unknown || (l.old !== null && l.old !== undefined)))
    return lot.levels.reduce((a, l) => a + (l.unknown ? 0 : l.old), 0);
  return lot.units.filter(u => !u.unknown && u.t && nowMs - u.t > STALE_MS).length;
}
// Colonne « Mise en vente » d'un lot : l'annonce s'il n'y en a qu'une, sinon la plus récente (et la plus ancienne).
function lotListedInfo(lot, nowMs) {
  if (lot.units.length === 1) return listedInfo(lot.units[0], nowMs);
  const ts = lot.units.map(u => listedInfo(u, nowMs).t).filter(t => t);
  if (!ts.length) return { main: "—", sub: "", title: "", t: null };
  const hi = Math.max(...ts), lo = Math.min(...ts);
  return { main: fmtWhen(hi, nowMs), sub: hi - lo >= 60e3 ? "la plus ancienne " + fmtWhen(lo, nowMs) : "toutes à la même heure", t: hi,
    title: "Mise en vente (ou modification) la plus récente du lot ; ≈ / ≤ : estimée d'après l'API" };
}
// Ce qu'est devenue une offre de patterns.json : vendue (flux), remise à un autre prix (flux), disparue (API), ou rien vu.
// Offre de patterns.json encore sous trade lock maintenant (lk = fin de la protection, ms) ; une offre mise en vente
// en trade-protect dont la protection est finie est tradable. Filtre « Trade lock » : all, none (sans), lock (avec).
function patLocked(c, nowMs) { return !!(c.lk && c.lk > nowMs); }
function patLockOk(c, mode, nowMs) { return mode === "none" ? !patLocked(c, nowMs) : mode === "lock" ? patLocked(c, nowMs) : true; }
function patStatusOf(c, nowMs) {
  const after = c.st_t ? durTxt(c.st_t - c.t) : "";
  if (c.st === "sold") return { key: "done", txt: "vendue en " + after, sub: "à " + c.st_p.toFixed(2) + " €", cls: "neg" };
  if (c.st === "relisted") return { key: "done", txt: "remise à " + c.st_p.toFixed(2) + " €", sub: "après " + after, cls: "" };
  if (c.st === "gone") return { key: "done", txt: "disparue", sub: "plus dans l'API après " + after, cls: "neg" };
  return { key: "listed", txt: "en vente ?", sub: "vue il y a " + durTxt(nowMs - c.t), cls: "pos",
    title: "Pas vue vendue ni disparue. Le flux ne montre pas les annonces retirées par leur vendeur : à vérifier sur Skinport." };
}

// Espaces insécables dans les sous-textes, qui passent à la ligne sur PC : « 46 % », « 7 j », « 12.50 € », « min API »,
// « j : » restent d'un bloc.
function nbsp(s) {
  return typeof s !== "string" ? s
    : s.replace(/(\d) (?=(?:%|€|j\b|h\b|min\b|ct\b))/g, "$1 ").replace(/ :/g, " :").replace(/min API/g, "min API");
}

// Bouton « vérifier » : ce que sont devenues les annonces d'une ligne depuis le carnet affiché, d'après le flux reçu
// du téléphone et la photo de l'API (POST ../api/verifier, service skinport-recheck du VM : verify dans recheck.py).
// Demande d'une ligne de l'onglet tab : { k : skin du carnet, tp : offre trade-protect, since : dernier événement du
// flux compté dans ce carnet, photo : sa photo de l'API (ms), units : [{ p : prix en centimes, w : usure, tl : mise
// en vente (ms), a : assetid, u : annonce inconnue au min de l'API }] }. Lots : toutes les annonces du lot ;
// trade-protect : l'offre affichée ; patterns rares : l'annonce (assetid).
function verifRequest(tab, r, book, nowMs) {
  const base = { since: book.feed_last_event || null, photo: book.rest_t0 || null };
  const w = x => typeof x === "number" ? x : null;            // usure : nombre (patterns.json : « FT », pas l'usure)
  if (tab === "lots")
    return Object.assign(base, { k: r.key, tp: false, units: r.lot.units.map(u =>
      ({ p: Math.round(u.p * 100), w: w(u.wear), tl: u.t || null, u: !!u.unknown })) });
  if (tab === "tp") {
    const o = r.t.best;
    return Object.assign(base, { k: r.key, tp: true, units: [{ p: Math.round(o.p * 100), w: w(o.wear), tl: o.t || null }] });
  }
  const c = r.c;                                                // pattern rare : reconnue à son assetid
  return Object.assign(base, { k: c.k, tp: patLocked(c, nowMs), units: [{ p: c.pc, a: String(c.a), tl: c.t || null }] });
}
function hmsTxt(ms) {
  const d = new Date(ms), pad = x => String(x).padStart(2, "0");
  return pad(d.getHours()) + ":" + pad(d.getMinutes()) + ":" + pad(d.getSeconds());
}
const eurC = c => (c / 100).toFixed(2) + " €";
// État court d'une annonce (colonne « Vérifié » du détail d'un lot).
function verifUnitTxt(s, nowMs) {
  if (s.st === "sold") return "vendue " + fmtWhen(s.t, nowMs) + (s.id ? "" : " (vente au prix)");
  if (s.st === "relisted") return "remise à " + eurC(s.p);
  if (s.st === "gone") return "plus sur l'API";
  return "en vente";
}
// Résumé d'une vérification (res = réponse du serveur, units = annonces demandées) : { cls, txt, title } ; cls = ok
// (toutes encore là), bad (aucune), part (une partie), unk (pas vue partir, mais le flux a pu en manquer). Mêmes mots
// que le bouton « Revérifier » des notifications ntfy.
function verifText(res, units, nowMs) {
  const U = res.units || [], left = U.filter(s => s.st === "listed").length;
  const flux = res.feed_until ? "flux reçu jusqu'à " + hmsTxt(res.feed_until) : "flux jamais reçu";
  const title = "Vérifié à " + hmsTxt(res.now || nowMs) + " d'après le flux du téléphone (envoyé au VM chaque minute : une vente "
    + "de la dernière minute peut manquer) et la photo de l'API. Une annonce retirée par son vendeur n'apparaît pas dans le flux.";
  const cls = left === U.length ? (res.warn ? "unk" : "ok") : left === 0 ? "bad" : "part";
  const mark = { ok: "✅", bad: "❌", part: "⚠", unk: "❓" }[cls];
  let txt;
  if (U.length === 1) {
    const s = U[0], p = units[0] ? units[0].p : null;
    txt = s.st === "sold" ? "vendue à " + fmtWhen(s.t, nowMs) + (p !== null && s.p !== p ? " à " + eurC(s.p) : "")
        + (s.id ? "" : " (une vente à ce prix vue dans le flux)")
      : s.st === "relisted" ? "remise en vente à " + eurC(s.p) + " à " + fmtWhen(s.t, nowMs) + " : l'annonce à " + eurC(p) + " n'existe plus"
      : s.st === "gone" ? "plus sur la photo de l'API de " + fmtWhen(s.t, nowMs) + " : retirée ou vendue"
      : res.warn ? "pas vue vendue, mais " + res.warn
      : "pas vendue d'après le flux (" + (res.feed_until ? "reçu jusqu'à " + hmsTxt(res.feed_until) : "jamais reçu") + ")";
  } else {
    const parts = [];
    for (const [st, one, many] of [["sold", "vendue", "vendues"], ["relisted", "remise à un autre prix", "remises à un autre prix"],
        ["gone", "plus sur l'API", "plus sur l'API"], ["listed", "pas vendue", "pas vendues"]]) {
      const S = U.filter(s => s.st === st).sort((a, b) => a.t - b.t);
      if (!S.length) continue;
      const hm = [...new Set(S.map(s => fmtWhen(s.t, nowMs)))];   // achat groupé : même heure une seule fois
      const when = st !== "sold" ? "" : " (" + hm.slice(0, 3).join(", ") + (hm.length > 3 ? "…" : "") + ")";
      parts.push(S.length + " " + (S.length > 1 ? many : one) + when);
    }
    txt = "sur " + U.length + " : " + parts.join(", ") + " · " + flux + (res.warn && left ? " · " + res.warn : "");
  }
  return { cls, txt: mark + " " + txt, title };
}

const API = {
  taxRate, net, floorCents, FS, TP, PRIOR_H, SIGMA_DEFAULT, SIGMA_MIN, STALE_MS, STALE_TITLE, catOf, itemType, famOf,
  accept, lambdaOf, MIN_SALES_30, rareSale, medianOf, capOf, rhoOf, fracBelow, nuOf, buildClock, hoursFor, salesWithin, probAtLeast,
  levelsOf, UFLOOR_MAX_AGE_MIN, ufloorOf, unknownBelow, minResale, bestLot, sigmaOf, DELAI, hasFloat, delaiItem, delaiVars,
  delaiRates, lamOfAct, actOfLam, delaiClock, lotChain, lotProb, lotLamFor, delaiLot, U_MAX, SP_CAP_SWITCH, spCapOf, gapUnknownOf, NEXT_UNK, nextAbove, nextMedian, mixHead,
  WEAR_RANGE, uOf, FPREM, floatGroup, floatPrem, medianArr, wQuantile, REF, refPrice, usualCap, capFor, setLearned, TP_MARGIN, TP_NOW, DOUBT, DOUBT_NF,
  doubt, bounded, tpMargin, tpNow, tpFactor, tpNowPrice, tpOffers, feedProblem, PATTERN_FAMILIES, patternFamily, isPatternItem, PAT_FAMILY_LABEL,
  fmtPatX, durTxt, fmtWhen, listedInfo, lotOld, lotListedInfo, patLocked, patLockOk, patStatusOf, nbsp, verifRequest,
  hmsTxt, eurC, verifUnitTxt, verifText
};
if (typeof module !== "undefined" && module.exports) module.exports = API;
else root.AnnoncesCore = API;
})(typeof globalThis !== "undefined" ? globalThis : this);
