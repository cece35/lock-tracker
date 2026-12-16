// Tests du calcul des pages « annonces » et « prix » (mode Annonces) : node annonces-test.js
// Le cœur du calcul (annonces-core.js, sans DOM) est exécuté seul.
const fs = require("fs");
const vm = require("vm");
const assert = require("assert");

const code = fs.readFileSync(__dirname + "/annonces-core.js", "utf8");
const sandbox = { module: { exports: {} }, URLSearchParams, Float64Array, Math, Date, Object, Number, isFinite };
vm.runInNewContext(code, sandbox);
const A = sandbox.module.exports;

let n = 0;
function test(name, fn) { fn(); n++; console.log("OK   " + name); }
const near = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= (eps ?? 1e-6), (msg || "") + " : " + a + " ≠ " + b);
const flat = A.buildClock(new Array(24).fill(1), Date.UTC(2026, 10, 20, 12));
// Heure fixe (20/11 12:00 UTC) : les délais dépendent de l'heure (activité), pas de celle où les tests tournent.
const T0 = Date.UTC(2026, 10, 20, 12);
const ctx = (o) => Object.assign({ minEur: 0.5, minPct: 5, horizonH: 48, budget: 0, hc: 0, nowMs: T0 }, o);
const dctx = (o) => Object.assign({ hc: 0, nowMs: T0 }, o);
const item = (o) => Object.assign({ n: "AK-47 | Test (Field-Tested)", p: "https://skinport.com/market?item=x&cat=Rifle",
  xl: 40, xs: 8.5, ask: 3, min: 3, xf: 2.99 }, o);
const L = (...prices) => prices.map(p => [Math.round(p * 100), 60, 0.25]);
const L3 = L;

// Exemple de référence : 5 annonces à 3 €, puis 3,50 € et 4,30 €, puis rien jusqu'à 9 € ; ventes vers 8,5 €.
const example = () => ({ q_t: 8, known_t: 8, tradable: L(3, 3, 3, 3, 3, 3.5, 4.3, 9), api_floor_t: null,
  sales_7d: 0, sales_t_7d: 10, sale_p10_p50_p90_7d: [820, 850, 920], arr_t_7d: 0, arr_t_q: null });

test("exemple sur 7 jours : acheter les 7 (jusqu'à 4,30 €) et revendre à 8,99 €", () => {
  const lot = A.bestLot(item(), example(), ctx({ horizonH: 168 }));
  assert.ok(lot, "aucun lot");
  assert.strictEqual(lot.k, 7);
  near(lot.R, 8.99, 1e-9, "revente");
  assert.strictEqual(lot.wallKind, "connue");
  assert.strictEqual(lot.capped, false);
  assert.strictEqual(lot.lowered, false);
  near(lot.cost, 22.8, 1e-9, "coût");
  near(lot.gain, 7 * 8.99 * 0.92 - 22.8, 1e-9, "gain");
  const d = A.delaiLot(item(), example(), 8.99, 9, 7, 0, dctx());
  near(lot.Tk, d.Tk, 1e-9, "délai du dernier");
  near(lot.T1, d.T1, 1e-9, "délai du premier");
  assert.ok(lot.T1 < lot.Tk && lot.Tk <= 168, "le 1er part avant le dernier, tout part en 7 jours (médiane)");
  assert.ok(lot.pAll > 0.5 && lot.pAll < 1, "plus d'une chance sur 2 que tout parte en 7 jours");
  assert.strictEqual(lot.units.length, 7);
  near(lot.units[0].T, lot.T1, 1e-9); near(lot.units[6].T, lot.Tk, 1e-9);
  assert.ok(lot.units.every((u, i) => i === 0 || u.T >= lot.units[i - 1].T - 1e-9), "délais croissants");
  near(lot.units[6].gain, 8.99 * 0.92 - 4.3, 1e-9, "gain de la 7e");
});

test("exemple sur 48 h et 24 h : même lot, revente baissée pour que les 7 partent à temps", () => {
  for (const H of [48, 24]) {
    const lot = A.bestLot(item(), example(), ctx({ horizonH: H }));
    assert.ok(lot && lot.k === 7 && lot.lowered, "lot de 7, revente baissée");
    assert.ok(lot.R < 8.99 && lot.Tk <= H + 1e-6, "sous 8,99 € et dans le délai");
    assert.ok(A.delaiLot(item(), example(), lot.R + 0.01, 9, 7, 0, dctx()).Tk > H, "un centime de plus et le lot ne part plus à temps");
    near(lot.pAll, 0.5, 0.03, "délai médian : une chance sur 2 que tout parte");
  }
});

test("exemple : pas de lot pour un skin qui se vend 1 fois par jour (7 ventes prendraient > 48 h)", () => {
  assert.strictEqual(A.bestLot(item({ xl: 1 }), example(), ctx()), null);
});

test("budget : 14 € ne suffit pour aucun niveau entier, 20 € pour les 6 premières, 25 € pour les 7", () => {
  assert.strictEqual(A.bestLot(item(), example(), ctx({ budget: 14 })), null);
  const six = A.bestLot(item(), example(), ctx({ budget: 20 }));
  assert.strictEqual(six.k, 6);
  near(six.R, 4.29, 1e-9, "1 ct sous l'annonce à 4,30 €");
  assert.strictEqual(A.bestLot(item(), example(), ctx({ budget: 25 })).k, 7);
});

test("plafond : un mur très au-dessus des ventes ne sert pas de prix de revente", () => {
  const b = example(); b.tradable = L(3, 3, 3, 3, 3, 3.5, 4.3, 30); // mur isolé à 30 €
  const lot = A.bestLot(item(), b, ctx());
  assert.strictEqual(lot.k, 7);
  near(lot.R, 9.2, 1e-9, "revente plafonnée au 90e centile des ventes");
  assert.strictEqual(lot.capped, true);
  assert.ok(lot.Tk < A.bestLot(item(), example(), ctx({ horizonH: 168 })).Tk, "loin sous l'annonce suivante : part plus vite");
});

test("annonce inconnue au min de l'API incluse dans le lot", () => {
  const b = { q_t: 8, known_t: 3, tradable: L(3.5, 4.3, 9), api_floor_t: 300, sales_7d: 0, sales_t_7d: 10,
    sale_p10_p50_p90_7d: [820, 850, 920], arr_t_7d: 0, arr_t_q: null };
  const lot = A.bestLot(item(), b, ctx({ horizonH: 168 }));
  assert.strictEqual(lot.k, 3);
  assert.strictEqual(lot.unknownIncluded, true);
  assert.strictEqual(lot.units[0].unknown, true);
  near(lot.R, 8.99, 1e-9);
  near(lot.coverage, 4 / 8, 1e-9, "couverture");
  assert.strictEqual(lot.unknownCount, 4);
});

test("toutes les annonces connues achetées, couverture incomplète : revente au plafond, mur inconnu", () => {
  const b = { q_t: 10, known_t: 2, tradable: L(3, 3.1), api_floor_t: null, sales_7d: 0, sales_t_7d: 6,
    sale_p10_p50_p90_7d: [350, 380, 400], arr_t_7d: 0, arr_t_q: null };
  const lot = A.bestLot(item({ xs: 3.9 }), b, ctx());
  assert.strictEqual(lot.k, 2);
  near(lot.R, 4.0, 1e-9);
  assert.strictEqual(lot.wallKind, "inconnue");
  // prix de l'annonce suivante inconnu : écart habituel pour 10 annonces (4,3 %), pas « personne au-dessus »
  near(A.gapUnknownOf(10), 0.026, 1e-12); near(A.gapUnknownOf(2), 0.114, 1e-12); near(A.gapUnknownOf(5000), 0.038, 1e-12);
  near(lot.Tk, A.delaiLot(item({ xs: 3.9 }), b, 4.0, null, 2, 0, dctx()).Tk, 1e-9);
  const alone = A.bestLot(item({ xs: 3.9 }), Object.assign({}, b, { q_t: 2 }), ctx());
  assert.strictEqual(alone.wallKind, "aucune");
  assert.ok(alone.Tk < lot.Tk, "aucune autre annonce : part plus vite qu'avec des annonces de prix inconnu au-dessus");
});

test("annonces inconnues estimées d'après l'API : elles passent devant (cas AWP | Atheris MW du 20/11)", () => {
  // 218 annonces tradables, min 6,03 € (pas vue), médiane des annonces 8,14 € ; on n'en connaît qu'une autre (7,37 €)
  const b = { q_t: 218, known_t: 1, min_t: 603, tradable: L(7.37), api_floor_t: 603, sales_7d: 1, sales_t_7d: 1,
    sale_p10_p50_p90_7d: [665, 665, 665], arr_t_7d: 0, arr_t_q: null };
  const it = item({ xs: 6.65, xl: 5.686, tmed: 8.14 });
  // ~109 × ln(R/6,03)/ln(8,14/6,03) annonces inconnues devant : des dizaines de jours de ventes
  near(A.unknownBelow(7.36, b, it, [{ p: 6.03 }, { p: 7.37 }]), 218 * 0.5 * Math.log(7.36 / 6.03) / Math.log(8.14 / 6.03) - 1, 1e-9);
  assert.strictEqual(A.bestLot(it, b, ctx({ hc: 30 })), null, "prudent : pas de lot");
  const opt = A.bestLot(it, b, ctx({ hc: 30, unknown: "ignore" }));
  assert.ok(opt && opt.k === 1 && opt.U === 0, "annonces inconnues ignorées : lot optimiste");
});

test("revente baissée pour que le lot parte dans le délai", () => {
  // mur lointain (20 €), plafond des ventes 12 € : à 12 € le lot de 3 est trop lent, on baisse jusqu'à tenir 48 h
  const b = { q_t: 4, known_t: 4, tradable: L(5, 5, 5, 20), api_floor_t: null, sales_7d: 0, sales_t_7d: 8,
    sale_p10_p50_p90_7d: [700, 800, 1200], arr_t_7d: 0, arr_t_q: null };
  const it = item({ xs: 8, xl: 6 });
  const lot = A.bestLot(it, b, ctx());
  assert.ok(lot && lot.k === 3 && lot.lowered, "lot de 3, revente baissée");
  assert.ok(lot.R < 12 && lot.Tk <= 48 + 1e-6, "sous le plafond et dans le délai");
  assert.ok(A.delaiLot(it, b, lot.R + 0.01, 20, 3, 0, dctx()).Tk > 48, "c'est le plus haut prix possible");
  assert.ok(A.net(lot.R) - 5 >= 0.5 && (A.net(lot.R) - 5) / 5 >= 0.05, "marge respectée");
});

test("prix de revente minimal pour la marge", () => {
  near(A.minResale(3, { minEur: 0.5, minPct: 5 }), 3.81, 1e-9);     // (3 + 0,5) / 0,92 = 3,804… -> 3,81
  near(A.minResale(20, { minEur: 0.5, minPct: 5 }), 22.83, 1e-9);   // 21 / 0,92 = 22,826… -> 22,83
});

test("carnet tronqué (plus de 40 annonces connues) : jamais de lot sans mur connu", () => {
  const b = { q_t: 60, known_t: 50, tradable: L(3, 3.1, 3.2), api_floor_t: null, sales_7d: 0, sales_t_7d: 6,
    sale_p10_p50_p90_7d: [350, 380, 400], arr_t_7d: 0, arr_t_q: null };
  assert.strictEqual(A.bestLot(item({ xs: 3.9 }), b, ctx()), null);
});

test("marge minimale : gain du lot en €, marge de chaque annonce en %", () => {
  // lot des 7 : 7 × 8,27 € net − 22,80 € = +35,09 € ; la 7e (4,30 € -> 8,27 € net) rapporte +92 %
  const c7 = o => ctx(Object.assign({ horizonH: 168 }, o));
  assert.strictEqual(A.bestLot(item(), example(), c7({ minEur: 36 })), null);
  assert.strictEqual(A.bestLot(item(), example(), c7({ minEur: 35 })).k, 7);
  assert.strictEqual(A.bestLot(item(), example(), c7({ minPct: 100 })), null);
  assert.strictEqual(A.bestLot(item(), example(), c7({ minPct: 90 })).k, 7);
});

test("nouvelles annonces moins chères attendues : elles passent devant", () => {
  const b = example(); b.sales_7d = 40; b.arr_t_7d = 100; b.arr_t_q = [100, 150, 200, 250, 300, 350, 400, 450, 500, 600, 800];
  assert.strictEqual(A.bestLot(item(), b, ctx({ hc: 24 })), null, "100 annonces/jour sous la revente : trop lent");
  b.arr_t_q = b.arr_t_q.map(x => x + 1000);          // toutes au-dessus de la revente : aucun effet
  assert.strictEqual(A.bestLot(item(), b, ctx({ hc: 24 })).k, 7);
});

// Lot réel du 23/11 16:00 : 65 Recoil Case tradables à 0,13 € d'un coup, plancher du marché à 0,20 € juste avant.
const recoil = (o) => Object.assign({ n: "Recoil Case", p: "https://skinport.com/market?item=Recoil-Case&cat=Container",
  xl: 69, xs: 0.16, tmed: 0.65, ask: 0.13, min: 0.13, xf: 0.16 }, o);
const recoilBook = (o) => Object.assign({ q_t: 47277, known_t: 86, min_t: 13, levels_t: [[13, 65, 10], [20, 21, 3000]],
  tradable: new Array(40).fill(0).map(() => [13, 10, null]), api_floor_t: null, ufloor_t: 20, ufloor_age_min: 10,
  sales_7d: 114, sales_t_7d: 114, sales_t_lv: [[13, 65], [19, 19], [20, 30]], sale_p10_p50_p90_7d: [13, 13, 20],
  arr_t_7d: 0, arr_t_q: null }, o);

test("niveaux de prix : un lot de 65 au même prix n'est plus caché par la limite des 40 annonces", () => {
  const Lv = A.levelsOf(recoilBook());
  assert.deepStrictEqual(Lv.map(l => [l.p, l.n]), [[0.13, 65], [0.2, 21]]);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(A.levelsOf({ tradable: L3(3, 3, 3.5), api_floor_t: 250 }).map(l => [l.p, l.n, l.unknown]))),
    [[2.5, 1, true], [3, 2, false], [3.5, 1, false]], "ancien format : annonces regroupées par prix");
  // 65 caisses revendues 1 ct sous les annonces à 0,20 € : délai médian ≈ 2 jours ; sur 48 h, revente baissée
  const lot = A.bestLot(recoil(), recoilBook(), ctx({ hc: 96, horizonH: 168 }));
  assert.ok(lot, "lot sous 7 jours");
  assert.strictEqual(lot.k, 65);
  near(lot.R, 0.19, 1e-9, "1 ct sous les annonces connues à 0,20 €");
  near(lot.gain, 65 * 0.19 * 0.92 - 65 * 0.13, 1e-9, "gain");
  assert.strictEqual(lot.units.length, 65);
  const fast = A.bestLot(recoil(), recoilBook(), ctx({ hc: 96 }));
  assert.ok(fast.lowered && fast.R < 0.19 && fast.Tk <= 48, "sur 48 h : revente baissée");
});

test("délai : vérifié sur des reventes réelles du flux (Recoil Case 25/11, Kilowatt Case 15/12)", () => {
  // 25/11 20:xx : 61 Recoil Case rachetées à 0,13 € remises à 0,18 € ; les 60 premières parties d'un coup le 26/11 vers 14 h (≈ 18 h)
  const rb = recoilBook({ known_t: 61, levels_t: [[13, 61, 10], [20, 21, 3000]], sales_t_7d: 160, sale_p10_p50_p90_7d: [13, 13, 19] });
  const r = A.delaiLot(recoil(), rb, 0.18, 0.20, 61, 0, dctx({ hc: 168, nowMs: Date.UTC(2026, 10, 25, 20, 30) }));
  assert.ok(r.tFor(60) > 6 && r.tFor(60) < 72, "60 parties : délai médian entre 6 h et 3 jours (réel ≈ 18 h) : " + r.tFor(60));
  // 15/12 16:21 : 33 Kilowatt Case achetées à 0,07 € remises à 0,14 € (plafond de Skinport) ; 20 parties à 17:21, 13 restantes à minuit
  const kw = { n: "Kilowatt Case", p: "https://skinport.com/market/container?item=Kilowatt%20Case", xl: 34.2, xs: 0.14, tmed: 0.48 };
  const kb = { q_t: 9941, known_t: 34, min_t: 7, levels_t: [[7, 33, 10], [17, 1, 600]], tradable: [], api_floor_t: null,
    ufloor_t: 17, ufloor_age_min: 5, sales_7d: 178, sales_t_7d: 178, sale_p10_p50_p90_7d: [6, 16, 17], arr_t_7d: 19,
    arr_t_q: [6, 6, 7, 7, 7, 7, 8, 9, 10, 12, 13], sp: 7 };
  const lot = A.bestLot(kw, kb, { minEur: 0.5, minPct: 5, horizonH: 48, budget: 0, hc: 168, nowMs: Date.UTC(2026, 11, 15, 16, 22), unknown: "ignore" });
  assert.strictEqual(lot.k, 33);
  near(lot.R, 0.14, 1e-9, "plafond de Skinport : 2 × 0,07 €, pas 0,16 € (1 ct sous 0,17 €)");
  assert.ok(lot.capped && lot.capSp && lot.capSp.mult === 2);
  assert.ok(lot.Tk > 6 && lot.Tk < 48, "tout parti en moins de 2 jours (médiane), pas 5 jours comme l'ancien calcul : " + lot.Tk);
  assert.ok(lot.T1 < 6, "1re vente en quelques heures : " + lot.T1);
});

test("plafond de Skinport des items sans float : 2 × le prix suggéré, 3 × à partir de 1,50 €", () => {
  const box = { n: "Kilowatt Case" }, sk = { n: "AK-47 | Redline (Field-Tested)" };
  assert.deepStrictEqual(JSON.parse(JSON.stringify(A.spCapOf(box, { sp: 7 }))), { c: 0.14, sp: 0.07, mult: 2 });
  near(A.spCapOf(box, { sp: 82 }).c, 1.64, 1e-9, "Horizon : 1,64 € pour 0,82 €");
  near(A.spCapOf(box, { sp: 149 }).c, 2.98, 1e-9);
  near(A.spCapOf(box, { sp: 230 }).c, 6.90, 1e-9, "Gamma : 6,90 € pour 2,30 €");
  assert.strictEqual(A.spCapOf(box, {}), null, "pas de prix suggéré : pas de plafond");
  assert.strictEqual(A.spCapOf(sk, { sp: 500 }), null, "skins à float : pas plafonnés ainsi");
  assert.strictEqual(A.hasFloat("★ Karambit"), false, "couteau vanilla : sans float");
  assert.strictEqual(A.hasFloat("★ Karambit | Fade (Factory New)"), true);
});

test("modèle de délai : plus cher = plus lent, plus de ventes = plus rapide, nuit plus lente que le soir", () => {
  const b = example();
  const p24 = (it, R, wall, o) => A.delaiLot(it, b, R, wall, 1, 0, dctx(o)).pWithin(24);
  for (const it of [item(), item({ n: "Kilowatt Case", p: "https://skinport.com/market/container?item=K" })]) {
    let prev = 1;
    for (const R of [6, 7, 8, 8.5, 8.9, 9.5, 11]) {
      const p = p24(it, R, 12);
      assert.ok(p <= prev + 1e-12, it.n + " : plus cher, pas plus rapide (" + R + " €)");
      prev = p;
    }
    assert.ok(p24(Object.assign({}, it, { xl: 100 }), 8.5, 9) > p24(Object.assign({}, it, { xl: 5 }), 8.5, 9));
  }
  const night = A.delaiLot(item(), b, 8.5, 9, 1, 0, dctx({ nowMs: Date.UTC(2026, 10, 20, 3) }));
  const evening = A.delaiLot(item(), b, 8.5, 9, 1, 0, dctx({ nowMs: Date.UTC(2026, 10, 20, 16) }));
  assert.ok(night.pWithin(2) < evening.pWithin(2), "2 h la nuit : moins de chances que 2 h le soir");
});

test("lots : un acheteur prend souvent tout le lot ; annonces devant : elles partent d'abord", () => {
  const ch = A.lotChain(3, "nf"), P = A.DELAI.lot.nf;
  near(ch.atLeast[1][1], 1, 1e-12, "le 1er acheteur prend au moins 1 exemplaire");
  near(ch.atLeast[1][3], P.all, 1e-12, "lot de 3 : tout parti au 1er acheteur avec la probabilité « all »");
  const one = A.lotChain(1, "nf");
  near(A.lotProb(one, 1, 0.7), 1 - Math.exp(-0.7), 1e-9, "un exemplaire : Poisson");
  // 2 annonces devant : il faut au moins 3 acheteurs
  near(A.lotProb(one, 1, 2, 2), 1 - Math.exp(-2) * (1 + 2 + 2), 1e-9);
  const d0 = A.delaiLot(item(), example(), 8.5, 9, 3, 0, dctx()), d5 = A.delaiLot(item(), example(), 8.5, 9, 3, 5, dctx());
  assert.ok(d5.T1 > d0.T1 && d5.Tk > d0.Tk, "5 annonces devant : plus lent");
  assert.strictEqual(A.delaiLot(item(), example(), 8.5, 9, 3, A.U_MAX + 1, dctx()).Tk, Infinity);
  assert.ok(d0.pWithin(14 * 24) > 0.99, "en 14 jours, tout est parti");
  // lot de 3 : le 1er part à peu près comme un exemplaire seul, le dernier bien plus tard (une annonce qui ne part pas
  // vite attire moins : mesuré sur les lots du flux, part vendue à 1 / 6 / 24 / 48 h)
  const d1 = A.delaiLot(item(), example(), 8.5, 9, 1, 0, dctx());
  assert.ok(Math.abs(d0.T1 / d1.T1 - 1) < 0.3 && d0.Tk > 2 * d1.Tk);
});

test("λ : API et flux combinés selon les heures de flux", () => {
  near(A.lambdaOf({ xl: 40 }, { sales_7d: 0 }, 0), 40);
  near(A.lambdaOf({ xl: 0 }, { sales_7d: 30 }, 72), 30 / 6);          // 30 ventes en 72 h, a priori 0
  near(A.lambdaOf({ xl: 10 }, { sales_7d: 20 }, 24), (30 + 20) / 4);  // 72 h d'a priori à 10/j + 20 ventes en 24 h
});

test("fracBelow, horloge, Poisson", () => {
  const q = [12, 12, 12, 12, 12, 12, 19, 19, 19, 19, 19];
  near(A.fracBelow(q, 12), 0); near(A.fracBelow(q, 20), 1); near(A.fracBelow(q, 15), (5 + 3 / 7) / 10);
  near(A.hoursFor(3, 24, flat), 3, 1e-9);
  near(A.salesWithin(48, 24, flat), 48, 1e-9);
  assert.strictEqual(A.hoursFor(1, 0, flat), Infinity);
  near(A.probAtLeast(1, 1), 1 - Math.exp(-1));
  near(A.probAtLeast(2, 2), 1 - 3 * Math.exp(-2));
  // activité double de 18 h à 22 h UTC : à 18 h, il faut moins d'heures réelles qu'en moyenne
  const prof = new Array(24).fill(1); for (let h = 18; h < 22; h++) prof[h] = 2;
  const evening = A.buildClock(prof, Date.UTC(2026, 10, 20, 18));
  assert.ok(A.hoursFor(1, 24, evening) < 1, "le soir, une vente prend moins d'1 h");
});

test("trade-protect : marge z·σ·√(d+2), offres au-delà du seuil de jours exclues", () => {
  const it = item({ xf: 10, h24: 10, h7: 10, h30: 10, h90: 10, xp: 0.8, ask: 10.5, min: 8.5, xs: 10, xl: 5 });
  const b = { tp: [[750, 5, 0.2], [880, 1, 0.3], [800, 9, 0.1]] };
  const t = A.tpOffers(it, b, { z: 1, maxDays: 8, minEur: 0.3, minPct: 4, sell: "after", ageDays: 0 });
  assert.strictEqual(t.offers.length, 2, "l'offre à 9 jours est exclue");
  near(t.sigma.s, 0.05, 1e-12, "σ au plancher de 5 %/j");
  const b0 = t.best;
  near(b0.p, 7.5); near(b0.gapExp, 9.2 - 7.5, 1e-9);
  near(b0.marginPct, 1 - Math.exp(-0.05 * Math.sqrt(7)), 1e-12);
  near(b0.gap, 1.7 - 9.2 * (1 - Math.exp(-0.05 * Math.sqrt(7))), 1e-9);
  assert.ok(t.offers.find(o => o.p === 8.8).gap < 0, "à 8,80 € (1 jour) : l'écart attendu ne couvre pas la marge");
  assert.strictEqual(A.tpOffers(it, b, { z: 1, maxDays: 8, minEur: 0.6, minPct: 5, sell: "after", ageDays: 0 }), null,
    "écart affiché sous la marge minimale");
  // ancien plancher (1,5 %/j) : l'offre à 8,50 € passait, plus avec 5 %/j (marge 1,14 € pour 0,70 € d'écart attendu)
  assert.strictEqual(A.tpOffers(it, { tp: [[850, 5, 0.2]] }, { z: 1, maxDays: 8, minEur: 0.3, minPct: 4, sell: "after", ageDays: 0 }), null);
  const z0 = A.tpOffers(it, b, { z: 0, maxDays: 8, minEur: 0.3, minPct: 4, sell: "after", ageDays: 0 });
  near(z0.best.margin, 0, 1e-12, "z = 0 : pas de marge");
  assert.strictEqual(A.tpOffers(it, b, { z: 1, maxDays: 8, minProb: 0.9, minEur: 0.3, minPct: 4, sell: "after", ageDays: 0 }), null,
    "proba de revente sous 48 h (80 %) sous le seuil de 90 % : exclu");
  assert.ok(A.tpOffers(it, b, { z: 1, maxDays: 8, minProb: 0.5, minEur: 0.3, minPct: 4, sell: "after", ageDays: 0 }), "80 % >= 50 %");
});

test("volatilité tirée des prix typiques 24 h / 7 j / 30 j / 90 j, au moins 5 %/j", () => {
  const s = A.sigmaOf({ h24: 10, h7: 12, h30: 13, h90: 18 }).s;
  const r = (a, b, dt) => Math.pow(Math.log(a / b), 2) / dt;
  near(s, Math.sqrt((r(10, 12, 3) + r(12, 13, 11.5) + r(13, 18, 30)) / 3), 1e-12);
  assert.ok(s > 0.05 && s < 0.10, "entre les bornes : estimation gardée");
  near(A.sigmaOf({ h24: 10, h7: 10.5, h30: 11, h90: 12 }).s, 0.05, 1e-12, "prix calmes (≈ 2 %/j) : plancher de 5 %/j (mesuré du 20 au 27/11)");
  near(A.sigmaOf({ h24: 10 }).s, 0.06, 1e-12, "par défaut");
  assert.ok(A.SIGMA_DEFAULT >= A.SIGMA_MIN, "défaut au-dessus du plancher");
});

test("bandeau : flux coupé, silencieux ou carnet en retard", () => {
  const now = Date.UTC(2026, 10, 20, 20);
  assert.strictEqual(A.feedProblem({ feed_down_since: null, feed_last_event: now - 60e3, generated: now - 60e3 }, now), null);
  assert.strictEqual(A.feedProblem({ feed_down_since: now - 5 * 60e3, feed_last_event: now - 5 * 60e3, generated: now }, now).what, "Flux interrompu");
  assert.strictEqual(A.feedProblem({ feed_down_since: null, feed_last_event: now - 20 * 60e3, generated: now }, now).what, "Aucun événement du flux");
  assert.strictEqual(A.feedProblem({ feed_down_since: null, feed_last_event: now, generated: now - 11 * 60e3 }, now).what, "Carnet pas mis à jour");
});

test("items à pattern : charms, Case Hardened, Heat Treated, Fade (pas Marble Fade, Doppler…)", () => {
  const fam = n => A.patternFamily(n);
  assert.strictEqual(fam("Charm | Baby Karat T"), "charm");
  assert.strictEqual(fam("Souvenir Charm | Austin 2025 Highlight | Some Play"), "charm");
  assert.strictEqual(fam("Desert Eagle | Heat Treated (Field-Tested)"), "ht");
  assert.strictEqual(fam("AK-47 | Case Hardened (Minimal Wear) [Tier 2]"), "ch", "version Skinport dans la clé");
  assert.strictEqual(fam("★ Hydra Gloves | Case Hardened (Field-Tested)"), "ch");
  assert.strictEqual(fam("★ StatTrak™ Karambit | Fade (Factory New)"), "fade");
  for (const n of ["★ Karambit | Marble Fade (Factory New)", "Glock-18 | Amber Fade (Factory New)", "★ Karambit | Doppler (Factory New) [Phase 2]",
    "AK-47 | Redline (Field-Tested)", "Sticker Slab | Lucky 13 (Foil)", "Recoil Case", "★ Karambit"])
    assert.strictEqual(fam(n), null, n);
  assert.ok(A.isPatternItem("Charm | Semi-Precious") && !A.isPatternItem("AK-47 | Slate (Field-Tested)"));
});

test("patterns : affichage du # et de ce qu'est devenue l'annonce", () => {
  assert.strictEqual(A.fmtPatX("charm", 72352), "#72 352");
  assert.strictEqual(A.fmtPatX("charm", 512), "#512");
  assert.strictEqual(A.fmtPatX("ht", 62.7), "62.7 % bleu");
  assert.strictEqual(A.fmtPatX("fade", 98.25, true), "98.3 %");
  assert.strictEqual(A.fmtPatX("ht", 57), "57 % bleu");
  const t = Date.UTC(2026, 10, 21, 16, 1), c = (o) => Object.assign({ t, p: 0.8, st: "listed", st_t: null, st_p: null }, o);
  assert.deepStrictEqual([A.patStatusOf(c({ st: "sold", st_t: t + 37 * 60e3, st_p: 0.8 }), t).txt, A.patStatusOf(c({ st: "sold", st_t: t + 37 * 60e3, st_p: 0.8 }), t).sub],
    ["vendue en 37 min", "à 0.80 €"]);
  assert.strictEqual(A.patStatusOf(c({ st: "relisted", st_t: t + 2 * 3600e3, st_p: 5.14 }), t).txt, "remise à 5.14 €");
  assert.strictEqual(A.patStatusOf(c({ st: "gone", st_t: t + 30 * 3600e3 }), t).sub, "plus dans l'API après 30 h");
  const l = A.patStatusOf(c({}), t + 3 * 86400e3);
  assert.strictEqual(l.key, "listed");
  assert.strictEqual(l.sub, "vue il y a 3 j 0 h");
});

test("patterns : filtre trade lock selon l'état actuel de l'annonce", () => {
  const now = Date.UTC(2026, 10, 25, 18, 0);
  const free = { tp: false, lk: null }, locked = { tp: true, lk: now + 3 * 86400e3 }, ended = { tp: true, lk: now - 60e3 };
  assert.deepStrictEqual([A.patLocked(free, now), A.patLocked(locked, now), A.patLocked(ended, now)], [false, true, false]);
  const keep = mode => [free, locked, ended].map(c => A.patLockOk(c, mode, now));
  assert.deepStrictEqual(keep("all"), [true, true, true], "Tous");
  assert.deepStrictEqual(keep("none"), [true, false, true], "Sans trade lock : protection finie comprise");
  assert.deepStrictEqual(keep("lock"), [false, true, false], "Avec trade lock");
});

test("heure de mise en vente : aujourd'hui, hier, date (heure locale)", () => {
  const at = (d, h, m) => new Date(2026, 10, d, h, m).getTime();
  assert.strictEqual(A.fmtWhen(at(25, 14, 32), at(25, 15, 0)), "14:32");
  assert.strictEqual(A.fmtWhen(at(25, 0, 5), at(25, 23, 59)), "00:05");
  assert.strictEqual(A.fmtWhen(at(24, 23, 10), at(25, 0, 30)), "hier 23:10");
  assert.strictEqual(A.fmtWhen(at(24, 9, 5), at(26, 0, 30)), "24/11 09:05");
});

test("mise en vente : vue dans le flux, prix changé, remise en vente, min API estimé", () => {
  const at = (d, h, m) => new Date(2026, 10, d, h, m).getTime();
  const t = at(25, 14, 32), now = t + 37 * 60e3;
  const v = A.listedInfo({ p: 25.07, t, t1: t, pp: null }, now);
  assert.deepStrictEqual([v.main, v.sub, v.t], ["14:32", "il y a 37 min", t]);
  assert.strictEqual(A.listedInfo({ p: 25.07, t, t1: at(20, 10, 21), pp: 3162 }, now).sub, "prix changé, était 31.62 €");
  assert.strictEqual(A.listedInfo({ p: 31.62, t, t1: t - 3600e3, pp: 3162 }, now).sub, "remise en vente");
  // l'Asiimov du 25/11 : min API descendu de 27,16 à 26,00 € sur la photo de 11:40
  const S = at(25, 11, 40), R = at(25, 9, 10);
  const u = A.listedInfo({ unknown: true, when: [S, S, false] }, now);
  assert.deepStrictEqual([u.main, u.sub, u.t], ["≈ 11:40", "photo API", S]);
  const r = A.listedInfo({ unknown: true, when: [S, R, false] }, now);
  assert.deepStrictEqual([r.main, r.sub, r.t], ["≤ 11:40", "après 09:10", R], "cachée par une moins chère : entre R et S, triée à R");
  assert.strictEqual(A.listedInfo({ unknown: true, when: [S, at(20, 3, 50), true] }, now).sub, "peut-être bien avant");
  assert.strictEqual(A.listedInfo({ unknown: true, when: null }, now).main, "—");
  assert.strictEqual(A.listedInfo({ p: 3, t: null }, now).main, "—", "ancien book.json sans heures");
});

test("lot et trade-protect : heure de chaque annonce, la plus récente du lot", () => {
  const T = new Date(2026, 10, 25, 9, 0).getTime();
  const b = example();
  b.tradable = b.tradable.map((x, i) => x.concat([T + i * 600e3, T + i * 600e3, null]));
  const lot = A.bestLot(item(), b, ctx());
  assert.strictEqual(lot.k, 7);
  assert.deepStrictEqual([...lot.units.map(u => u.t)], [0, 1, 2, 3, 4, 5, 6].map(i => T + i * 600e3));   // copie : tableau du bac à sable
  assert.strictEqual(lot.tNewest, T + 6 * 600e3);
  const li = A.lotListedInfo(lot, T + 3 * 3600e3);
  assert.deepStrictEqual([li.main, li.sub], ["10:00", "la plus ancienne 09:00"]);
  const S = T - 3600e3;
  const bu = { q_t: 8, known_t: 3, tradable: L(3.5, 4.3, 9).map(x => x.concat([T, T, null])), api_floor_t: 300,
    api_floor_t_when: [S, S, false], sales_7d: 0, sales_t_7d: 10, sale_p10_p50_p90_7d: [820, 850, 920], arr_t_7d: 0, arr_t_q: null };
  const lu = A.bestLot(item(), bu, ctx());
  assert.strictEqual(lu.units[0].unknown, true);
  assert.deepStrictEqual(lu.units[0].when, [S, S, false], "annonce inconnue : heure estimée transmise");
  const it = item({ xf: 10, h24: 10, h7: 10, h30: 10, h90: 10, xp: 0.8, ask: 10.5, min: 8.5, xs: 10, xl: 5 });
  const tp = A.tpOffers(it, { tp: [[750, 5, 0.2, T, T - 86400e3, 900]] }, { z: 1, maxDays: 8, minEur: 0.3, minPct: 4, sell: "after", ageDays: 0 });
  assert.deepStrictEqual([tp.best.t, tp.best.t1, tp.best.pp], [T, T - 86400e3, 900]);
  assert.strictEqual(A.listedInfo(tp.best, T + 60e3).sub, "prix changé, était 9.00 €");
});

test("prix pas revu depuis 24 h : annonce, lot (niveaux du carnet), mur, trade-protect", () => {
  const T = new Date(2026, 10, 25, 9, 0).getTime(), H = 3600e3;
  const u = { p: 5, t: T, t1: T, pp: null };
  assert.strictEqual(A.listedInfo(u, T + 23 * H).stale, false, "vue il y a 23 h : rien");
  const v = A.listedInfo(u, T + 25 * H);
  assert.strictEqual(v.stale, true, "vue il y a 25 h : prix peut-être baissé");
  assert.ok(v.title.includes("plus de 24 h") && v.sub.startsWith("il y a"), "sous-texte inchangé, explication dans le titre");
  assert.strictEqual(A.listedInfo({ p: 5, t: T, t1: T - 48 * H, pp: 600 }, T + 25 * H).sub, "prix changé, était 6.00 €");
  assert.ok(!A.listedInfo({ unknown: true, when: [T, T, false] }, T + 48 * H).stale, "annonce au min de l'API (photo) : pas concernée");
  // niveaux : 5e champ de levels_t (book.py), absent d'un ancien book.json
  const lv5 = [[13, 65, 10, T, 40], [20, 21, 3000, T, 21]];
  assert.deepStrictEqual(A.levelsOf(recoilBook({ levels_t: lv5 })).map(l => l.old), [40, 21]);
  assert.ok(A.levelsOf(recoilBook()).every(l => l.old === null), "ancien format : inconnu");
  const sales = { sales_t_7d: 214, sales_t_lv: [[13, 65], [19, 119], [20, 30]] };
  const lot = A.bestLot(recoil(), recoilBook(Object.assign({ levels_t: lv5 }, sales)), ctx({ hc: 96, horizonH: 168 }));
  assert.strictEqual(lot.wallKind, "connue");
  assert.strictEqual(lot.wallLv.old, 21, "mur : les 21 annonces à 0,20 € pas revues depuis 24 h");
  assert.strictEqual(A.lotOld(lot, T), 40, "lot : 40 des 65 caisses, d'après le niveau (au-delà des 40 exportées une à une)");
  const lot0 = A.bestLot(recoil(), recoilBook(sales), ctx({ hc: 96, horizonH: 168 }));
  assert.strictEqual(lot0.wallLv.old, null, "ancien book.json : rien sur le mur");
  assert.strictEqual(A.lotOld(lot0, T), 0);
  // ancien format de niveaux : compté d'après les heures des annonces exportées une à une
  const b = example();
  b.tradable = b.tradable.map((x, i) => x.concat([T - (i < 2 ? 30 : 1) * H, T - 40 * H, null]));
  assert.strictEqual(A.lotOld(A.bestLot(item(), b, ctx()), T), 2, "2 des 7 annonces vues il y a 30 h");
  // mur inconnu (plancher de l'API) : pas de niveau
  const lu = A.bestLot(recoil(), recoilBook(Object.assign({ known_t: 65, levels_t: [[13, 65, 10, T, 0]] }, sales)), ctx({ hc: 96, horizonH: 168 }));
  assert.strictEqual([lu.wallKind, lu.wallLv].join(), "inconnues,");
  // offre trade-protect vue il y a 2 jours
  const it = item({ xf: 10, h24: 10, h7: 10, h30: 10, h90: 10, xp: 0.8, ask: 10.5, min: 8.5, xs: 10, xl: 5 });
  const tp = A.tpOffers(it, { tp: [[750, 5, 0.2, T - 48 * H, T - 48 * H, null]] }, { z: 1, maxDays: 8, minEur: 0.3, minPct: 4, sell: "after", ageDays: 0 });
  assert.strictEqual(A.listedInfo(tp.best, T).stale, true);
});

test("sous-textes : espaces insécables là où la ligne ne doit pas couper", () => {
  const N = " ";
  assert.strictEqual(A.nbsp("lot entier < 7 j : 46 %"), "lot entier < 7" + N + "j" + N + ": 46" + N + "%");
  assert.strictEqual(A.nbsp("313.46 € · dont min API"), "313.46" + N + "€ · dont min" + N + "API");
  assert.strictEqual(A.nbsp("net 12.00 € · 1 ct sous le reste du marché (12.34 €)"),
    "net 12.00" + N + "€ · 1" + N + "ct sous le reste du marché (12.34" + N + "€)");
  assert.strictEqual(A.nbsp("la plus ancienne hier 23:10"), "la plus ancienne hier 23:10", "rien à lier");
  assert.strictEqual(A.nbsp("il y a 37 min"), "il y a 37" + N + "min");
  assert.strictEqual(A.nbsp(null), null);
});

test("vérifier : demande envoyée pour un lot, une offre trade-protect, un pattern rare", () => {
  const T = new Date(2026, 10, 26, 18, 0).getTime();
  const book = { feed_last_event: T, rest_t0: T - 300e3 };
  const b = example();
  b.tradable = b.tradable.map((x, i) => x.concat([T - i * 600e3, T - i * 600e3, null]));
  b.tradable[1][2] = null;                                      // sticker / caisse : pas d'usure
  b.api_floor_t = 290; b.api_floor_t_when = [T, T, false];      // annonce inconnue au min de l'API, moins chère
  const lot = A.bestLot(item(), b, ctx());
  const rq = A.verifRequest("lots", { key: "AK-47 | Test (Field-Tested)", lot }, book, T);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(rq)), { since: T, photo: T - 300e3, k: "AK-47 | Test (Field-Tested)", tp: false,
    units: [{ p: 290, w: null, tl: null, u: true }].concat(lot.units.slice(1).map((u, i) => ({ p: Math.round(u.p * 100), w: i === 1 ? null : 0.25,
      tl: T - i * 600e3, u: false }))) });
  assert.strictEqual(rq.units.length, lot.k);
  const tp = { key: "X [Phase 2]", t: { best: { p: 8.5, wear: 0.2, t: T - 3600e3 } } };
  assert.deepStrictEqual(JSON.parse(JSON.stringify(A.verifRequest("tp", tp, book, T))),
    { since: T, photo: T - 300e3, k: "X [Phase 2]", tp: true, units: [{ p: 850, w: 0.2, tl: T - 3600e3 }] });
  const c = { k: "Five-SeveN | Heat Treated (Field-Tested)", a: "54667417296", pc: 157, wear: "FT", t: T - 7200e3, lk: T + 86400e3 };
  const rp = A.verifRequest("pat", { key: "54667417296|157", c }, book, T);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(rp.units)), [{ p: 157, a: "54667417296", tl: T - 7200e3 }], "patterns.json : wear = « FT », pas envoyé");
  assert.strictEqual(A.verifRequest("tp", { key: "x", t: { best: { p: 1, wear: "FT", t: T } } }, book, T).units[0].w, null);
  assert.strictEqual(rp.k, c.k);
  assert.strictEqual(rp.tp, true, "encore sous protection");
  assert.strictEqual(A.verifRequest("pat", { c: Object.assign({}, c, { lk: T - 1 }) }, book, T).tp, false, "protection finie : tradable");
});

test("vérifier : texte du résultat (une annonce, plusieurs, flux coupé)", () => {
  const at = (h, m, s) => new Date(2026, 10, 26, h, m, s || 0).getTime();
  const now = at(19, 12, 30), base = { feed_until: at(19, 12, 5), photo: at(19, 10), now, warn: null };
  const one = (s, p) => A.verifText(Object.assign({}, base, { units: [s] }), [{ p: p ?? 1000 }], now);
  let v = one({ st: "listed", id: true });
  assert.deepStrictEqual([v.cls, v.txt], ["ok", "✅ pas vendue d'après le flux (reçu jusqu'à 19:12:05)"]);
  assert.ok(v.title.includes("19:12:30") && v.title.includes("retirée par son vendeur"));
  v = one({ st: "sold", t: at(19, 5), p: 1000, id: true });
  assert.deepStrictEqual([v.cls, v.txt], ["bad", "❌ vendue à 19:05"]);
  assert.strictEqual(one({ st: "sold", t: at(19, 5), p: 999, id: false }).txt, "❌ vendue à 19:05 à 9.99 € (une vente à ce prix vue dans le flux)");
  assert.strictEqual(one({ st: "relisted", t: at(19, 7), p: 1100, id: true }).txt,
    "❌ remise en vente à 11.00 € à 19:07 : l'annonce à 10.00 € n'existe plus");
  assert.strictEqual(one({ st: "gone", t: at(19, 10), p: 1500, id: true }).txt, "❌ plus sur la photo de l'API de 19:10 : retirée ou vendue");
  v = A.verifText(Object.assign({}, base, { warn: "flux coupé depuis 19:02 : vente pas vérifiable", units: [{ st: "listed", id: true }] }), [{ p: 1000 }], now);
  assert.deepStrictEqual([v.cls, v.txt], ["unk", "❓ pas vue vendue, mais flux coupé depuis 19:02 : vente pas vérifiable"]);
  const many = A.verifText(Object.assign({}, base, { units: [{ st: "listed" }, { st: "sold", t: at(19, 6), p: 300 }, { st: "sold", t: at(19, 1), p: 300 },
    { st: "gone", t: at(19, 10) }] }), [{ p: 300 }, { p: 300 }, { p: 300 }, { p: 310 }], now);
  assert.deepStrictEqual([many.cls, many.txt], ["part", "⚠ sur 4 : 2 vendues (19:01, 19:06), 1 plus sur l'API, 1 pas vendue · flux reçu jusqu'à 19:12:05"]);
  const all = A.verifText(Object.assign({}, base, { units: [1, 2, 3, 4, 5].map(i => ({ st: "sold", t: at(19, i), p: 5 })) }), [], now);
  assert.deepStrictEqual([all.cls, all.txt], ["bad", "❌ sur 5 : 5 vendues (19:01, 19:02, 19:03…) · flux reçu jusqu'à 19:12:05"]);
  const bulk = A.verifText(Object.assign({}, base, { units: [1, 2, 3, 4].map(i => ({ st: "sold", t: at(18, 30, i), p: 17 })) }), [], now);
  assert.strictEqual(bulk.txt, "❌ sur 4 : 4 vendues (18:30) · flux reçu jusqu'à 19:12:05", "achat groupé : l'heure une fois");
  const left = A.verifText(Object.assign({}, base, { feed_until: null, warn: "flux pas reçu depuis 18:40 : vente pas vérifiable",
    units: [{ st: "listed" }, { st: "listed" }] }), [], now);
  assert.deepStrictEqual([left.cls, left.txt], ["unk", "❓ sur 2 : 2 pas vendues · flux jamais reçu · flux pas reçu depuis 18:40 : vente pas vérifiable"]);
  assert.strictEqual(A.verifUnitTxt({ st: "sold", t: at(19, 5), id: false }, now), "vendue 19:05 (vente au prix)");
  assert.strictEqual(A.verifUnitTxt({ st: "relisted", p: 1234 }, now), "remise à 12.34 €");
  assert.strictEqual(A.verifUnitTxt({ st: "gone" }, now), "plus sur l'API");
  assert.strictEqual(A.verifUnitTxt({ st: "listed" }, now), "en vente");
});

test("page des prix (mode Annonces) : niveau le moins cher seul, revente visée même sans marge", () => {
  const one = A.bestLot(item(), example(), ctx({ firstLevel: true, anyMargin: true, minEur: 0, minPct: 0 }));
  assert.ok(one, "aucune revente visée");
  assert.strictEqual(one.k, 5);                     // les 5 annonces à 3 € seulement
  near(one.R, 3.49, 1e-9, "1 ct sous le niveau suivant (3,50 €)");
  // 3 € puis 3,01 € : aucune marge possible ; la page des annonces n'affiche rien, la page des prix garde 3,00 €
  const b = Object.assign(example(), { q_t: 3, known_t: 3, tradable: L(3, 3.01, 9) });
  assert.strictEqual(A.bestLot(item(), b, ctx({ firstLevel: true })), null);
  const r = A.bestLot(item(), b, ctx({ firstLevel: true, anyMargin: true, minEur: 0, minPct: 0 }));
  assert.ok(r, "revente visée attendue même à perte");
  near(r.R, 3.00, 1e-9, "revente visée");
  assert.ok(r.gain < 0, "gain négatif");
  // lot trop lent pour 48 h même à 0,01 € : rien sur la page des annonces, prix visé gardé pour la page des prix
  const slow = Object.assign(example(), { sales_t_7d: 0, sale_p10_p50_p90_7d: [null, null, null] });
  const itS = item({ xl: 0.05 });
  assert.strictEqual(A.bestLot(itS, slow, ctx({ firstLevel: true, anyMargin: true, minEur: 0, minPct: 0 })), null);
  const k = A.bestLot(itS, slow, ctx({ firstLevel: true, anyMargin: true, keepSlow: true, minEur: 0, minPct: 0 }));
  assert.ok(k && k.Tk > 48 && !k.lowered, "prix visé gardé, délai > 48 h");
  near(k.R, 3.49, 1e-9, "1 ct sous le niveau suivant");
});

test("catégorie : ancien lien (cat=) et format actuel (/market/<catégorie>/)", () => {
  assert.strictEqual(A.catOf({ p: "https://skinport.com/market?item=x&cat=Rifle" }), "Rifle");
  assert.strictEqual(A.catOf({ p: "https://skinport.com/market/rifle/ak-47?item=Redline" }), "Rifle");
  assert.strictEqual(A.catOf({ p: "https://skinport.com/market/container/fracture-case?item=Fracture%20Case" }), "Container");
  assert.strictEqual(A.catOf({ p: "https://skinport.com/market/music-kit/x?item=y" }), "Music Kit");
  assert.strictEqual(A.catOf({ p: "https://skinport.com/market/sticker/abc" }), "Sticker");
  assert.strictEqual(A.catOf({ p: null }), "Autre");
  // modèle des exemplaires identiques pour les caisses et stickers, avec le lien actuel
  assert.strictEqual(A.famOf({ p: "https://skinport.com/market/container/fracture-case?item=Fracture%20Case" }), A.FS.STACK);
  assert.strictEqual(A.famOf({ p: "https://skinport.com/market/rifle/ak-47?item=Redline" }), A.FS.SKINS);
});

console.log(n + " tests OK");
