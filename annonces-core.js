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
  return { c: floorCents(m * r), src: "prix « Très rapide » sans concurrent (prix typique " + m.toFixed(2) + " €)" };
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
//  - ventes tradables par jour de l'item (D) : ∝ D^0,27 sans float, D^0,53 avec float ;
//  - prix / médiane des ventes tradables (7 j) : de −10 % à +10 %, chaque % de plus donne ×0,95 pour un skin à float et
//    ×0,99 sans float ; au-delà de +10 %, la vente ralentit vite ; sous −10 %, seuls les items sans float accélèrent encore ;
//  - écart avec l'annonce suivante (le « mur ») : 1 centime dessous = aucun avantage, 5 % dessous = ×2,1 ;
//  - nouvelles annonces moins chères attendues par jour (elles passent devant), nombre d'annonces tradables de l'item,
//    prix, catégorie (à prix égal : caisses ×0,45, stickers ×0,56, agents ×1,3 par rapport aux autres items sans float).
// Le temps compte en heures « d'activité » : profil horaire des ventes tradables (moyenne 1 ; ×0,5 vers 6 h UTC, ×1,5 vers
// 17 h UTC).
// Validation (appris du 26/11 au 04/12, testé sur les annonces du 07 au 15/12) : vendues avant 6 h / 24 h / 48 h,
// réel 18 / 34 / 43 %, prévu 17 / 32 / 40 % (ancien calcul : 7 / 19 / 29 %) ; juste aussi par catégorie, prix et rythme
// (au-dessus de 100 € et moins d'une vente par jour : réel 12 / 23 / 30 %, prévu 12 / 23 / 31 %).
const DELAI = {
  bands: [0, 0.25, 1, 3, 6, 12, 24, 48, 96, 168],     // début de chaque tranche, en heures d'activité depuis la mise en vente
  base: [-3.4885, -4.553, -5.1661, -5.3805, -5.5951, -5.9345, -6.3234, -6.6209, -7.0925, -7.5476],
  coef: { LD: 0.2679, LD_F: 0.258, rel_lo: -0.4634, rel_mid: -1.0436, rel_hi: -2.3018, rel_mid_F: -3.8223, rel_hi_F: 0.8215,
    norel: -0.146, gap_s: 15.5852, gap_l: 0.9646, F: 0.3047, LP: 0.1293, LP_F: -0.0492, NU: -0.3682, g_cont: -0.7989,
    g_stick: -0.5776, g_agent: 0.2621, LQ: 0.2259, LQ_F: 0.1721 },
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
// Ce qui ne dépend que de l'item (calculé une fois par item) : ventes tradables par jour D (flux, 7 j ; avec moins de 24 h
// de flux, λ de l'API comme lambdaOf), médiane des ventes tradables (au moins 3), float, catégorie, annonces tradables.
function delaiItem(it, b, hoursCovered) {
  const hc = hoursCovered > 0 ? hoursCovered : 0;
  const S7 = b.sales_t_7d || 0;
  const D = hc >= 24 ? S7 / (Math.min(hc, 168) / 24) : lambdaOf(it, b, hc);
  const q = b.sale_p10_p50_p90_7d, medOk = S7 >= 3 && !!q && q[1] > 0;
  const F = hasFloat(it.n) ? 1 : 0, nf = 1 - F, cat = catOf(it), C = DELAI.coef;
  const LD = Math.log(D + 0.2), LQ = Math.log1p(Math.max(0, b.q_t || 0));
  // nouvelles annonces tradables moins chères que R attendues par jour : arrivées (7 j) × part sous R
  const arrQ = b.arr_t_q && b.arr_t_7d > 0 && hc > 0 ? b.arr_t_q.map(x => x / 100) : null;
  const arrPerDay = arrQ ? b.arr_t_7d / (Math.min(hc, 168) / 24) : 0;
  const x = { LD, LD_F: LD * F, norel: medOk ? 0 : 1, F, g_cont: cat === "Container" ? nf : 0, g_stick: cat === "Sticker" ? nf : 0,
    g_agent: cat === "Agent" ? nf : 0, LQ: LQ * nf, LQ_F: LQ * F };
  let s = 0;
  for (const k in x) s += C[k] * x[k];
  return { D, med: medOk ? q[1] / 100 : null, F, cat, arrQ, arrPerDay, x, s, gapUnknown: gapUnknownOf(b.q_t) };
}
// Variables du modèle pour une revente au prix R (€), l'annonce suivante étant au prix wall (Infinity s'il n'y en a aucune,
// null si son prix est inconnu) : s = somme des coefficients × variables. pre = delaiItem(…) déjà calculé pour cet item.
function delaiVars(it, b, R, wall, hoursCovered, pre) {
  const P = pre || delaiItem(it, b, hoursCovered), C = DELAI.coef, F = P.F;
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
// Délais de revente de n exemplaires à R (€), mur à wall, avec u annonces moins chères devant (elles partent d'abord).
// Tk = délai médian (heures réelles) pour que les n partent ; tFor(j) = délai médian pour que j des nôtres soient partis ;
// pWithin(H, j) = probabilité qu'au moins j des nôtres soient partis en H heures (j = n par défaut).
function delaiLot(it, b, R, wall, n, u, ctx) {
  const x = delaiVars(it, b, R, wall, ctx.hc, ctx.pre), es = Math.exp(x.s);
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
  let cap = capOf(it, b, lam, m, pr);
  const spc = spCapOf(it, b);
  if (spc && (!cap || spc.c < cap.c - 1e-9)) {
    cap = { c: spc.c, src: "plafond de Skinport : " + spc.mult + " × le prix suggéré (" + spc.sp.toFixed(2) + " €)", sp: spc };
  }
  if (!cap || !(cap.c > 0)) return null;
  const L = levelsOf(b);
  if (!L.length) return null;
  const exported = L.reduce((a, l) => a + (l.unknown ? 0 : l.n), 0);
  const truncated = (b.known_t || 0) > exported;            // niveaux au-delà des 40 exportés
  const knownAll = (b.known_t || 0) + (b.api_floor_t ? 1 : 0);
  const complete = b.q_t > 0 && knownAll >= b.q_t;            // toutes les annonces tradables sont connues
  const estimate = ctx.unknown !== "ignore" && !complete;
  const uf = complete ? null : ufloorOf(b);
  const unit = { minEur: 0.01, minPct: ctx.minPct || 0 };     // marge de chaque annonce ; ctx.minEur = gain du lot
  const H = ctx.horizonH + 1e-9;
  const dctx = { hc: ctx.hc, nowMs: ctx.nowMs, dclock: ctx.dclock || delaiClock(ctx.nowMs || Date.now()), pre: delaiItem(it, b, ctx.hc) };
  let best = null, cost = 0, k = 0;
  for (let j = 0; j < (ctx.firstLevel ? Math.min(1, L.length) : L.length); j++) {
    const lv = L[j];
    if (ctx.budget > 0 && cost + lv.p * lv.n > ctx.budget + 1e-9) break;
    cost += lv.p * lv.n;
    k += lv.n;
    let wall, wallKind;
    if (j + 1 < L.length) { wall = L[j + 1].p; wallKind = L[j + 1].unknown ? "api" : "connue"; }
    else if (truncated) break;
    else { wall = Infinity; wallKind = complete ? "aucune" : "inconnue"; }
    if (uf !== null && uf > lv.p + 1e-9 && uf < wall - 1e-9) { wall = uf; wallKind = "inconnues"; }
    const wallLv = wallKind === "connue" ? L[j + 1] : null;     // niveau du mur (prix pas revus : wallLv.old)
    const Rmax = floorCents(Math.min(wall - 0.01, cap.c)), Rmin = ctx.anyMargin ? 0.01 : minResale(lv.p, unit);
    if (Rmin > Rmax + 1e-9) continue;
    const at = R => {
      const U = estimate ? unknownBelow(R, b, it, L, uf) : 0;
      const d = delaiLot(it, b, R, wallKind === "inconnue" ? null : wall, k, U, dctx);
      return { R, U, d, T: d.Tk };
    };
    let s = at(Rmax), lowered = false;
    if (!(s.T <= H) && !(at(Rmin).T <= H)) {
      if (!ctx.keepSlow) continue;
      // page des prix : aucun prix ne vend dans le délai, on garde le prix visé le plus haut (délai affiché)
    } else if (!(s.T <= H)) {
      let lo = Math.round(Rmin * 100), hi = Math.round(Rmax * 100);   // centimes : lo tient le délai, hi non
      while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (at(mid / 100).T <= H) lo = mid; else hi = mid; }
      s = at(lo / 100); lowered = true;
    }
    const netR = net(s.R), gain = k * netR - cost;
    if (!best || gain > best.gain + 1e-9) {
      best = { k, j, R: s.R, netR, cost, gain, U: s.U, d: s.d, Tk: s.T, T1: s.d.T1, pAll: s.d.pWithin(ctx.horizonH),
        p24: s.d.pWithin(24, 1), D: s.d.x.D, nu: s.d.x.nu, med: s.d.x.med, relMed: s.d.x.med ? s.R / s.d.x.med - 1 : null,
        wall, wallKind, wallLv, lowered, gapU: wallKind === "inconnue" ? dctx.pre.gapUnknown : null,
        capped: !lowered && cap.c <= wall - 0.01 + 1e-9, capSrc: cap.src, cap: cap.c, capSp: cap.sp || null, lam, m };
    }
  }
  if (!best || (!ctx.anyMargin && best.gain < (ctx.minEur || 0) - 1e-9)) return null;
  best.levels = L.slice(0, best.j + 1).map(l => Object.assign({}, l, { gain: best.netR - l.p }));
  // Exemplaires un par un, dans l'ordre de revente (usure tirée des annonces exportées une à une, s'il y en a).
  const trad = b.tradable || [];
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
// Offres trade-protect d'un skin, chacune avec sa marge de sécurité. ctx = { z, maxDays, minEur, minPct,
// minProb (0-1 : probabilité minimale de revendre sous 48 h une fois l'item tradable, « xp »),
// sell: "after" | "now", ageDays (âge du carnet, retiré des jours restants) }.
// La marge suppose une revente ~2 jours après la fin de la protection : d'où le filtre sur xp.
function tpOffers(it, b, ctx) {
  if (!it || !b || !(b.tp && b.tp.length) || !(it.xf > 0)) return null;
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

// État du flux à partir de book.json.
function feedProblem(book, nowMs) {
  if (!book) return null;
  if (book.feed_down_since) return { since: book.feed_down_since, what: "Flux interrompu" };
  if (book.feed_last_event && nowMs - book.feed_last_event > 15 * 60e3) return { since: book.feed_last_event, what: "Aucun événement du flux" };
  if (book.generated && nowMs - book.generated > 10 * 60e3) return { since: book.generated, what: "Carnet pas mis à jour" };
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
  return h < 48 ? (h < 10 ? h.toFixed(1) : Math.round(h)) + " h" : Math.floor(Math.round(h) / 24) + " j " + Math.round(h) % 24 + " h";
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
  accept, lambdaOf, medianOf, capOf, rhoOf, fracBelow, nuOf, buildClock, hoursFor, salesWithin, probAtLeast,
  levelsOf, UFLOOR_MAX_AGE_MIN, ufloorOf, unknownBelow, minResale, bestLot, sigmaOf, DELAI, hasFloat, delaiItem, delaiVars,
  delaiRates, lamOfAct, actOfLam, delaiClock, lotChain, lotProb, lotLamFor, delaiLot, U_MAX, SP_CAP_SWITCH, spCapOf, gapUnknownOf,
  tpFactor, tpNowPrice, tpOffers, feedProblem, PATTERN_FAMILIES, patternFamily, isPatternItem, PAT_FAMILY_LABEL,
  fmtPatX, durTxt, fmtWhen, listedInfo, lotOld, lotListedInfo, patLocked, patLockOk, patStatusOf, nbsp, verifRequest,
  hmsTxt, eurC, verifUnitTxt, verifText
};
if (typeof module !== "undefined" && module.exports) module.exports = API;
else root.AnnoncesCore = API;
})(typeof globalThis !== "undefined" ? globalThis : this);
