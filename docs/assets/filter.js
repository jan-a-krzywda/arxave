/**
 * arxave filter — staged Dig pipeline.
 *
 * Three stages, each with its own button, output, and resumable state:
 *   1. Haul the stones   — scout arXiv + embed abstracts + coupling map
 *   2. Filter            — free text + core samples, against the hosted pick
 *   3. Assay             — (k+1)×N matrix with live re-blend
 *
 * Dependencies: none. Runs in the browser, no bundler.
 */
(function () {
  'use strict';

  // ── Constants ────────────────────────────────────────────────────
  const FUNCTIONS_BASE = 'https://ugxxakguqgpxpdfhgtsb.supabase.co/functions/v1';
  const RELAY_URL = window.ARXAVE_RELAY || (FUNCTIONS_BASE + '/relay');
  /* The shared vector cache. Set window.ARXAVE_DIG_CACHE = false to opt out and
     embed everything locally — the page works either way, just slower. */
  const CACHE_URL = window.ARXAVE_DIG_CACHE === false ? null
    : (window.ARXAVE_DIG_CACHE || (FUNCTIONS_BASE + '/dig-cache'));
  /* Wagon naming. Set window.ARXAVE_WAGON_NAME = false to hide the button
     entirely — the train works unnamed, which is what it did before this
     existed. */
  const NAME_URL = window.ARXAVE_WAGON_NAME === false ? null
    : (window.ARXAVE_WAGON_NAME || (FUNCTIONS_BASE + '/wagon-name'));
  const NAME_MAX_WAGONS = 24;     // must match MAX_WAGONS in wagon-name/naming.ts
  /* The pick, hosted. Set window.ARXAVE_EMBED to point at any OpenAI-shaped
     /v1/embeddings — your own LM Studio, Ollama, or a paid endpoint — and the
     page will use that instead. The request and response shapes are identical
     either way, which is why there is one code path and not two. */
  const EMBED_URL = window.ARXAVE_EMBED || (FUNCTIONS_BASE + '/embed');
  /* THESE TWO STRINGS ARE THE CACHE KEY, and they are shared by four files:
     here, supabase/functions/embed/hf.ts, scripts/warm-dig.mjs and
     tests/test_dig_cache.py. A haul builds one cosine matrix out of stone
     vectors, core samples and touchstones together, so every vector in it must
     come from the same model — two models at the same dimension produce
     plausible scores and no error at all (docs/dig-spec.md §5.6). Change these
     and you change all four; the old rows go cold rather than stale, because
     `model` and `dim` ride in the cache's primary key. */
  const MODEL = 'allenai/specter2_base';
  const DIM = 768;
  /* Texts per request to the pick. Must stay under the function's MAX_TEXTS
     (96, measured — see embed/index.ts). 64 sits well under it: the status line
     moves more often, a failure costs less re-work, and the margin absorbs a
     day of unusually long abstracts without anyone noticing. */
  /* ── The corpus centroid ────────────────────────────────────────────
   *
   * SPECTER2's vectors do not spread over the sphere; they sit in a narrow
   * cone. Measured 2026-08-19 over 1241 warmed vectors, the mean of the unit
   * vectors has norm **0.913** — nine tenths of every vector is the same
   * direction as every other vector, carrying nothing about the paper. Raw
   * cosine reads that shared direction along with the signal, which is why
   * every pair of arXiv abstracts scores in a narrow high band and the whole
   * of what the model actually said is the ordering inside it.
   *
   *     pairwise cosine     p5      p50     p95    spread
   *     raw                0.766   0.832   0.903   0.137
   *     centered          -0.300  -0.030   0.385   0.685
   *
   * Five times the spread, from subtracting a constant. THIS IS NOT A
   * RE-RANKING — the ordering barely moves, because the shared direction is
   * shared. What it changes is whether anything downstream can *read* the
   * ordering: a grade window of 0.115 and a threshold table crammed between
   * 0.92 and 0.96 were both measuring signal a tenth the size of the offset
   * sitting on top of it.
   *
   * A FIXED VECTOR, NOT THIS HAUL'S MEAN. Centering on the night's own stones
   * would make a paper's grade depend on what else was announced that night,
   * and two hauls of the same paper would disagree. The cached vector is keyed
   * by text alone, so a haul-local transform would also put two geometries
   * behind one cache key. Measured once, shipped as a literal, a stone's
   * coordinates stay a property of the stone.
   *
   * Base64 float32, little-endian — the same encoding dig-cache uses for a
   * vector, so it cannot pick up a rounding difference between the two files
   * that carry it. BYTE-IDENTICAL TO `CORPUS_CENTROID` IN
   * scripts/preset-feed.mjs, pinned by the parity test.
   *
   * RE-MEASURE WHEN THE PICK CHANGES — `node scripts/measure-centroid.mjs`.
   * This is a property of `allenai/specter2_base` and nothing else. A
   * different model's cone points somewhere else, and this constant would then
   * subtract a direction that means nothing, silently, which is exactly how
   * the threshold constants went wrong. */
  const CORPUS_CENTROID_B64 =
    'aNGjPMi04TyBhIK8Wg0YPJGsKDvI5Zq72ZGLPE1AHTy1snA7qyS9O1fi5DvyTme8yPYWO1jClbrJ' +
    'boC64Yzju6fwWb2wUMg7vynIOvhVJryaJYY7/hB+vHog3byWjgs8BcYvPOXIIT27Z8C8lz7qPFw/' +
    'Pbt7UXc8ZTLJPFoBhryFuFg8Ca5KvJ34ALyrZ5C8qw+NO4Era7xk2ga9VIAPPaWf2boG4vC6GuzG' +
    'PArtGrw8nTS83JQDPQ6qUjylgtg8+KGmO4YVVryN7Gg9ovX5vCKWrjxzRD09NoTjPNHlbjuecNa8' +
    'ZriGOuGhhjz7PfS5wFoZvXINtzvON9i7o03Xut3WRT1FMpm8IPmyOkqExDxLKLg8A81GPZkDsDzR' +
    'DBC9O8ACPByXbTxMz9g8RayIPLt7Y7t6sMk8aNc7vfueP7yis+o6mU/tuzLrNruBLMm8wniVvKN9' +
    'LDwgXmE8P2T9Ox+xWryyWOg8ArI7PIPHnjyIFcw7Pu81O99NgjtaLDU8yMDKvNrkALv3MAI7tVwL' +
    'PVmK8rv0gq888DSdvLtGtrq+pA09B5v8ulp2GTzjXLS86SRNu2v9q7yHQY08UGPyvJPQ6rs2ZWm8' +
    'n0/YvHM5l7yXphi9svmlu/SPdrygJYw8CpYjvJ4a/rpe8bM6trtdPEz+Njz9qr47FvqouyFrn7sZ' +
    'xM08kiShvFav4rz70si8YeyjPNHKUTtbAfU7xiMFOsiuVb0IOKu8t8UOvbFzqTsTOGq8pyCduzjl' +
    'NT3i7Lg8+NmrvEN5+Dwi4Tu8HlbYOz8sAjw+Fo07aQW+PPw9fLy5Rxi9+lOxPIvdbDympR28JQJL' +
    'vGyaZ7zi+gS9c5Fsu2JkOjwL8va8yyE3PZgz+7ryGy+95KGNPE5TjjtZbUC6zqoJPaNxw7sBPA69' +
    'KUKgurdcfrtmNMA8CS0iPGy6CbwjAJK5c/ErPJRWLbyfl7a7OspKvLq6CD2KRXI790S4u+mPxTuK' +
    '/vo7x7bbu3oBi7tCq5e8vL4BvWU9GT17hMc7UxMlPajBC736PIC8pwfhOUWEHbz1NX+861rqu3h9' +
    'yTzJMJi80mKnPIvRrrxMJKa8qYCHu1GWBbw6oci8Cv8aPEZ+lztskSE95P3tvNXSbbg24oi7XyMF' +
    'O3rB/LyqhBQ9KFdJvHB9pTzu67G7lXKBO3gChDzi74K8MoHDPDc3V7xwuh26xQFpPPcLNLwd9Co9' +
    'SMfmu9J0sDxDoV883rP0vIIPILzu3Ps7VcW4uvPQAr3rQ9g7PXH6OtaWerxbDQM7anqMPGTE6zxa' +
    'ReG88vNUPEvrYTyi/7+8E/5YPMqHtDwxzvs8jsh5PN5yVjyVhsq7+7sFvDmU5bxd6pa7UtkFPQX+' +
    '9jx/L8k80LWRPE1aG70Y2jW8biorvHXvjTxaTzs9RGvjO8glIrxpdOK8LIWxvAD8R7wz63Q8vJqh' +
    'vE6KoLwCowC9wMArvQyf9jzf1zM806kYPQ9hp7yFsUi8zEQEvSOlGDzMY7i8WOpIvLxnSzw1CcK7' +
    'C8gZvCfHhjzy5FC7bvhIPOa6ibxuEh89ZV+zvFXi27zD85E8bPeyPMRtn7wQY768joZevIWGVzwi' +
    'Alu7H1HJukGrsrqrAyK8hQObO5XqorxqlK27fAweOigWKTzFGKk89Vw0u7TKR7pyWwO9/3z7PIh6' +
    'tbs13qe8w3t3OyuUL71eRp68/9HEPLPdjbwohSO8UuYzvVq8gDz0IUG8hfhBvIDSTTzfP8A8beVy' +
    'vOmVPzxoJlQ86FAJPHNmGTwZx5A8C5HMvNnN0TzDpww7LC5bPB4kkDuL2aA7BzfIvGdCILxZVJY8' +
    '/5qDvP80oLzaCBU7VPVuvKwyO70BYvu7YW0RvZmBdbya8Re8uiG8uww4fLu156W8yQtWvQgKEb3h' +
    '2qy8uushvVXvPDwkCL07OD/qvPmagbxQ2AG7BpZevMFe6jznlUK8t3fWPNTl7jsTYNC8ocXjvG74' +
    'hTu5DbQ7MkpYvJgLSjx8qV68oCXZOueWgrxZHaO8KEKruhcRvjppmQg9hdfvu/zKE7xeMHk7t+ge' +
    'PQrHEL0LiaU7lV+JOsbU1zwNO9Q8Do+kuwZ6Gj0xnLW7Hj7nPIqhFzxejSM7o4+Cuxwb0LzmvLs8' +
    '4k0UPW0LizxjTFI7c+MFvSimgjzKmEW905nlvK0g4Tu+BxM9FJGmOrCfubuHIJ68y1wLvJ3GWjwI' +
    'NgY8SXrgvEO+aLxkRWa8FgjLPHVAETy6wLs8inUOu/5frTx53jc/rHzWPArYgDsx2r08Roa8PFfD' +
    'sLp2Pu6843NdO/jP9rx3QIo7tWQrPb6nkjzMcZ88/GbkOyGJ2Tskb926WPGOvJ86wzwIyFs8QRdm' +
    'vcnW8TucDDA8GJKqPBJkrTxcUcw872PVPJh04TyFGla8MXTmPNeOGjxf1BQ9MY6au93N+zvcWJk8' +
    '42y2vOMpMbyeLya8o6cevWTBsjyTSsE7EvZ9vJV3v7vN1gY7U4w9PDrthzsQFzE88n0fvFSo5Dyl' +
    '6ry77RgAO3ahRbwTuHU8rTt9PCbKyblwsYu7CPEOO+2RSTwnIdo8QLlHvPz4t7zJvY68jjJnvEnn' +
    '1LpbEOY8ZT8WPMRAojwziTO8d723PH/EezzaJDc8fjhavAqC9bqLIRI8KobLvPx9BbtNF+I7i4Ci' +
    'vFdb57zLsKC8F00WvKFyrDx+hhu9jYkAvX8jqDzJEIK8s4SPvDlOITxXhg+9OBWQvK7dlTjV/iK9' +
    '1uzyvJnnBrrJBoW8vu8WvT8TnTsWoTo99oibu/saTrzmk0g43qJiOhVEqbtWgta6VVnYvDLFijwu' +
    'jcU7SIqJvKuywjuabTk8d4r2u76FBr0psWE8jvQDu/9WJb0vtAq7u0aqvBftp7w8I2g8RPmUPAZG' +
    'VTyykYk8hE4EvCd4vrwR3My7YbXivEo7Fzw5LgA9XwIAvXXMNbz6p0468V+xPIu9AL2nt5K8DRqp' +
    'PGwWjjwbWo68+C8+PURkA71fnKM8Ot9wPDDdgLsEiN28kHYeu3RyFL19nxa7FeiLuW+phjzPb7C8' +
    '8oQnPDS5Bj3Pxhc8nuALvI7IHr3srZ47s10Gu4iX57sBDYs72faTuSDLPzyfeQu7lfBtPGg+qDyd' +
    'xUq72sJRvDwmRTx/M0W8UTmmvBR17LyJDba83m9HvSrYALy5tT29kJ40OiyZiLyK19K8aN4MPIwy' +
    'iLwqYSq8XamZPBQv7LuwO/+85wTNvKWaKb0LiR49A63jPJ6+Bb3caGo8cBWaurfOyLr0avc7J61u' +
    'PGISo7sjpIK84l0QvYZoAz1VK287RqazOzkU5LwU5Ms8kKgbPMdBFrtfFVM7bwQSPJNX7bxkADC8' +
    'zX2ZPAQ8K72HyAA7d0SbO2ksP7yzFBq7EBDPPFbSWLuHniO9Eb1YvD8/oTynM/e8l4tpO8uB9LqE' +
    'KPu7Goo/vauPXrwpcwi8ilapPCtnbrxVjP88wHNPOztKRb1XAr07JU9nOzEHYbsDI8w5uYHbPBi2' +
    '8DzXseC8LdctPCxvMDwNoQY8Ri+6vMmraLthIrE8TihQvFALHryOSNU8vcJyvAa6Ib3yZ7Q69dIs' +
    'vD40FLz5QWm8sV1aPCFrjDya2Pa6ZTA1PGFGXbx+BOI7xTNFO384qrwx42M8BSK4vFzbzbzmobQ8' +
    'OmCQPOOBM7zS3ZG8Ih+jvK0WhLsy8gU8rSMEPH9jpbzDQ567/Zb3PBxo8zykR4o8f04MOv95TDyb' +
    'J6U78IH5PGD5qTwCCAq9Unztu7Qp7jwtOzA9hsIHvSsIRzwo6KK7p6CsvHajGz3kJIs8i9QMPILX' +
    'ID230m68xk1+vPFSnbthBMK8AaXdO6TzpDyXYPQ8nG0XPLTn7DwcaBK84rQJPRcaP7vTLhw79JQJ' +
    'PchUGj0H1547oGlRvO78MDySCM07h8SmvPMnjbxlgc66gT5nPBaZwzt/HZs8/DPQPOT+CLzk/787' +
    'tQ/KOa/3sDyI0268asZQvPvvhbtz3gW8YgDou2gYv7u3LOO8dmafvBCrsLxyhJ47cLsSPJQKbDpQ' +
    'byE9sDA1PROhbDxb8QO7K/bDvESBs7zvjfu8nfwIOgBsjLz/vZG817wJvDWut7xiExK9';

  /** Decoded once at load: base64 float32 → a plain Array of DIM numbers. */
  const CORPUS_CENTROID = (function () {
    var bin = atob(CORPUS_CENTROID_B64);
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return Array.prototype.slice.call(new Float32Array(bytes.buffer));
  })();

  const EMBED_CHUNK = 64;
  const CACHE_READ_CHUNK = 500;   // stays under dig-cache's MAX_SHAS
  const OPENALEX_MAILTO = 'arxiv-filter@example.com';

  /* arXiv categories, for the picker. Grouped the way arXiv groups them, so
     the dropdown reads like the listing pages. Not exhaustive on purpose —
     the dead archives and the long tail would bury the ones people scout —
     and "Other…" takes any code by hand for whatever is missing. */
  const ARXIV_CATEGORIES = [
    /* The codes the nightly warm-dig run pre-cuts (scripts/warm-dig.mjs, run by
       .github/workflows/warm-dig.yml off the ARXAVE_WARM_CATEGORIES variable),
       repeated at the top: a haul of these is a cache lookup, seconds rather
       than a minute of local embedding. Keep this group in step with that
       variable or the label starts lying. Adding one is deduped against the
       list, so picking it here or below is the same. */
    ['Popular — cached, fast', [
      ['quant-ph', 'Quantum physics'],
      ['cs.AI', 'Artificial intelligence'],
      ['cs.LG', 'Machine learning'],
      ['cond-mat.mes-hall', 'Mesoscale and nanoscale physics'],
      ['cond-mat.str-el', 'Strongly correlated electrons'],
    ]],
    ['Physics — condensed matter', [
      ['cond-mat.mes-hall', 'Mesoscale and nanoscale physics'],
      ['cond-mat.mtrl-sci', 'Materials science'],
      ['cond-mat.str-el', 'Strongly correlated electrons'],
      ['cond-mat.supr-con', 'Superconductivity'],
      ['cond-mat.quant-gas', 'Quantum gases'],
      ['cond-mat.stat-mech', 'Statistical mechanics'],
      ['cond-mat.soft', 'Soft condensed matter'],
      ['cond-mat.dis-nn', 'Disordered systems and neural networks'],
      ['cond-mat.other', 'Other condensed matter'],
    ]],
    ['Physics — quantum, optics, atomic', [
      ['quant-ph', 'Quantum physics'],
      ['physics.optics', 'Optics'],
      ['physics.atom-ph', 'Atomic physics'],
      ['physics.app-ph', 'Applied physics'],
      ['physics.ins-det', 'Instrumentation and detectors'],
      ['physics.comp-ph', 'Computational physics'],
      ['physics.chem-ph', 'Chemical physics'],
      ['physics.plasm-ph', 'Plasma physics'],
    ]],
    ['Physics — high energy, gravity, astro', [
      ['hep-th', 'High energy physics — theory'],
      ['hep-ph', 'High energy physics — phenomenology'],
      ['hep-ex', 'High energy physics — experiment'],
      ['hep-lat', 'High energy physics — lattice'],
      ['gr-qc', 'General relativity and quantum cosmology'],
      ['nucl-th', 'Nuclear theory'],
      ['nucl-ex', 'Nuclear experiment'],
      ['astro-ph.CO', 'Cosmology and nongalactic astrophysics'],
      ['astro-ph.GA', 'Astrophysics of galaxies'],
      ['astro-ph.HE', 'High energy astrophysical phenomena'],
      ['astro-ph.IM', 'Instrumentation and methods for astrophysics'],
      ['astro-ph.SR', 'Solar and stellar astrophysics'],
      ['nlin.CD', 'Chaotic dynamics'],
      ['nlin.PS', 'Pattern formation and solitons'],
    ]],
    ['Computer science', [
      ['cs.LG', 'Machine learning'],
      ['cs.AI', 'Artificial intelligence'],
      ['cs.CL', 'Computation and language'],
      ['cs.CV', 'Computer vision and pattern recognition'],
      ['cs.CR', 'Cryptography and security'],
      ['cs.DS', 'Data structures and algorithms'],
      ['cs.CC', 'Computational complexity'],
      ['cs.DC', 'Distributed and cluster computing'],
      ['cs.ET', 'Emerging technologies'],
      ['cs.IT', 'Information theory'],
      ['cs.NE', 'Neural and evolutionary computing'],
      ['cs.RO', 'Robotics'],
      ['cs.SE', 'Software engineering'],
    ]],
    ['Mathematics', [
      ['math.AP', 'Analysis of PDEs'],
      ['math.CO', 'Combinatorics'],
      ['math.DS', 'Dynamical systems'],
      ['math.FA', 'Functional analysis'],
      ['math.MP', 'Mathematical physics'],
      ['math.NA', 'Numerical analysis'],
      ['math.OC', 'Optimization and control'],
      ['math.PR', 'Probability'],
      ['math.QA', 'Quantum algebra'],
      ['math.ST', 'Statistics theory'],
    ]],
    ['Statistics, EE, quantitative', [
      ['stat.ML', 'Machine learning (stats)'],
      ['stat.ME', 'Methodology'],
      ['stat.AP', 'Applications'],
      ['eess.SP', 'Signal processing'],
      ['eess.SY', 'Systems and control'],
      ['eess.IV', 'Image and video processing'],
      ['q-bio.BM', 'Biomolecules'],
      ['q-bio.NC', 'Neurons and cognition'],
      ['q-fin.ST', 'Statistical finance'],
      ['econ.EM', 'Econometrics'],
    ]],
  ];

  /** Human name for a code, or '' if it is not one of the listed ones. */
  function categoryName(code) {
    for (var g = 0; g < ARXIV_CATEGORIES.length; g++) {
      var rows = ARXIV_CATEGORIES[g][1];
      for (var i = 0; i < rows.length; i++) {
        if (rows[i][0] === code) return rows[i][1];
      }
    }
    return '';
  }

  // ── DOM helpers ──────────────────────────────────────────────────
  function byId(id) { return document.getElementById(id); }

  // Row-id counters. Ids are per-session handles that tie a DOM row to its
  // record; they are never part of a claim, so a loaded claim mints fresh ones.
  var touchstoneCounter = 0;
  var coreCounter = 0;

  // ── State ─────────────────────────────────────────────────────────
  /* `state` is the single source of truth for everything the user sets. The
     DOM renders from it and writes back into it; nothing reads a control's
     value to decide a number. That is what makes a claim (§ Claims below)
     serializable at all — before this, weights lived only in the DOM and
     died on reload. */
  const state = {
    stones: [],             // [{arxiv_id, title, abstract, authors, primary_category, published, abs_url, pdf_url}]
    A: null,                // [N × d] abstract vectors, row-major, L2-normalized
    // ── claim-owned (saved, restored, exportable) ──
    scout: { categories: 'cond-mat.mes-hall, quant-ph', lookback: 1, max_results: 200 },
    blend: { paydirt_n: 10 },
    /* The gate — see "The gate" below. Same four names a preset file's
       `select` block carries, so a claim and a preset stay one shape. */
    select: { min_z: 2.0, min_items: 3, soft_z: 1.0, max_items: 15 },
    touchstones: [],        // [{id, text, weight, vector}]  free text
    cores: [],              // [{id, doi, weight, title, abstract, vector, status, weak}]
    claimSlug: 'working',   // key into the saved-claims map
    // ── derived / runtime (never saved) ──
    featureVectors: null,   // [k × d] row-major, unit vectors
    /* featureVectors rows are: touchstones[0..kk-1], then cores[0..kp-1], then rush (null) */
    grades: null,           // [N] blended scores
    lampDomain: null,       // {lo, hi} for the grade ramp, measured per render
    order: null,            // [N] indices into stones, sorted by grade desc
    wagonOrder: null,        // [N] indices into stones, sorted by cluster
    wagonMap: null,          // [N×N] cosine matrix (upper triangle populated)
    wagonMerges: null,       // average-linkage merge order, built once per haul
    wagonComponents: null,   // [{indices: [int], centralTitle: string, key, name, gloss}]
    wagonNames: {},          // wagon key → {name, gloss}, kept across thresholds
    wagonNaming: false,      // a naming request is in flight
    wagonView: 'table',      // 'table' | 'graph' | 'matrix'
    wagonThresh: 0.93,       // live-tunable, starts at WAGON_THRESH
    wagonGraph: null,        // live graph handle for the inline canvas
    wagonModalGraph: null,   // live graph handle for the modal canvas
    haulTrain: null,        // live handle for stage 1's mine-train progress
    hauledFromCache: 0,     // stones whose vector came from the shared cache
    scoutWarnings: [],      // categories whose feed failed while others came in
    /* Hand-picked stones, by index into state.stones. Runtime, never saved:
       a claim is a setup and outlives the night, while a hand pick is about
       these stones and dies with them. Keeping it out of the claim is also what
       stops a shared setup carrying someone else's ticks. */
    picked: null,
  };

  // ── Persistence ───────────────────────────────────────────────────
  function lsKey(base) { return 'arxave-dig-' + base; }

  function saveCoreCache() {
    try { localStorage.setItem(lsKey('core-cache'), JSON.stringify(state._coreCache || {})); } catch (_) {}
  }

  function loadCoreCache() {
    /* Fetched-and-embedded core samples, keyed by doi|model|dim. Not part of a
       claim — it is a cache of work, shared across every claim, and it is the
       reason loading a claim with ten core samples is instant rather than ten
       OpenAlex round-trips plus ten embeddings. */
    try {
      var cv = localStorage.getItem(lsKey('core-cache'));
      state._coreCache = cv ? JSON.parse(cv) : {};
    } catch (_) { state._coreCache = {}; }
    if (!state._coreCache) state._coreCache = {};
  }

  // ═══════════════════════════════════════════════════════════════════
  // Claims — a named, saved setup
  // ═══════════════════════════════════════════════════════════════════
  /*
   * A claim is everything the user chose: scout window, touchstones, core
   * samples, weights. It is deliberately *slim* — no vectors, no abstracts,
   * no titles. Those are all re-derivable (vectors by re-embedding, the rest
   * from OpenAlex via the core cache above), and keeping them out is what
   * makes a claim small enough to hand to someone as a file or a link.
   *
   * `arxave_claim` is a schema version, not decoration: a v2 that changes the
   * shape can migrate a v1 instead of throwing a stack trace at someone whose
   * only mistake was saving a setup last month.
   */
  const CLAIM_VERSION = 1;
  const CLAIMS_KEY = lsKey('claims');
  const CURRENT_KEY = lsKey('current');
  const WORKING_SLUG = 'working';
  /* The unnamed slot everyone starts in. The slug stays 'working' — it is in
     everyone's localStorage — but the label people read is what the slot is:
     the dig you are setting up right now. */
  const WORKING_NAME = 'Dig Setup';
  const LEGACY_WORKING_NAME = 'Working claim';

  /* The gate's defaults, and the only place they are written down. They match
     `SELECT_DEFAULTS` in scripts/preset-feed.mjs exactly — a claim that says
     nothing about the gate must cut where the feed builder would. */
  const GATE_DEFAULTS = { min_z: 2.0, min_items: 3, soft_z: 1.5, long_z: 0.5, max_items: 8 };

  /* How far the load slider reaches. Not the ceiling's own cap (50): a slider
     that spends most of its travel on loads nobody reads is a worse control
     than one that covers the range people live in and lets the number field
     handle the rest. */
  const LOAD_MAX = 25;

  /* The three-line pick, in the same five numbers the advanced grid edits.
     `null` on min_items means "fill to the ceiling" rather than a fixed
     count, since the ceiling itself moves with the load slider. */
  const GATE_PRESETS = {
    shiny: { min_z: 3.0, soft_z: 2.5, long_z: 1.5, min_items: 0 },
    carry: {
      min_z: GATE_DEFAULTS.min_z, soft_z: GATE_DEFAULTS.soft_z,
      long_z: GATE_DEFAULTS.long_z, min_items: GATE_DEFAULTS.min_items,
    },
    any: { min_z: 1.5, soft_z: 1.0, long_z: 0.0, min_items: null },
  };

  /* The three bands, mirroring BAND_LABEL in scripts/preset-feed.mjs. Slugs are
     shared with docs/feeds/feed.xsl, so a band means the same thing on the page,
     in a report, and in a browser looking at the raw feed. */
  const BAND_LABEL = {
    paydirt: 'Pay dirt',
    look: 'Worth a look',
    longshot: 'Long shot',
    picked: 'Hand-picked',
  };

  function parseSelect(raw) {
    function num(v, dflt, lo, hi) {
      var f = parseFloat(v);
      if (!isFinite(f)) return dflt;
      return Math.min(hi, Math.max(lo, f));
    }
    var s = raw || {};
    return {
      min_z: num(s.min_z, GATE_DEFAULTS.min_z, 0, 4),
      min_items: Math.round(num(s.min_items, GATE_DEFAULTS.min_items, 0, 50)),
      soft_z: num(s.soft_z, GATE_DEFAULTS.soft_z, 0, 4),
      long_z: num(s.long_z, GATE_DEFAULTS.long_z, 0, 4),
      max_items: Math.round(num(s.max_items, GATE_DEFAULTS.max_items, 1, 50)),
    };
  }

  function slugify(name) {
    var s = String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '').substring(0, 48);
    return s || 'claim';
  }

  function serializeClaim(name) {
    return {
      arxave_claim: CLAIM_VERSION,
      name: name || WORKING_NAME,
      saved: new Date().toISOString().substring(0, 10),
      scout: {
        categories: state.scout.categories,
        lookback_days: state.scout.lookback,
        max_results: state.scout.max_results,
      },
      touchstones: state.touchstones.map(function (t) {
        /* Provenance persists with the row. Without it a reload turns every
           preset phrase back into typed text — safe, but it re-embeds six
           phrases the cache already holds, which is the whole point of a
           preset. Losing the flag can only ever cost speed, never disclosure. */
        return { text: t.text, weight: t.weight, preset: t.preset || undefined };
      }),
      cores: state.cores.map(function (c) {
        return { doi: c.doi, weight: c.weight };
      }),
      blend: {
        paydirt_n: state.blend.paydirt_n,
      },
      select: {
        min_z: state.select.min_z,
        min_items: state.select.min_items,
        soft_z: state.select.soft_z,
        long_z: state.select.long_z,
        max_items: state.select.max_items,
      },
    };
  }

  function loadClaims() {
    try {
      var raw = localStorage.getItem(CLAIMS_KEY);
      var map = raw ? (JSON.parse(raw) || {}) : {};
      /* Anyone who used the page before the rename has the old label sitting in
         their storage; the slot is the same slot, so relabel it in passing
         rather than leaving two names for one thing. A slot the user named
         themselves is never touched. */
      if (map[WORKING_SLUG] && map[WORKING_SLUG].name === LEGACY_WORKING_NAME) {
        map[WORKING_SLUG].name = WORKING_NAME;
      }
      return map;
    } catch (_) { return {}; }
  }

  function writeClaims(map) {
    try { localStorage.setItem(CLAIMS_KEY, JSON.stringify(map)); } catch (_) {}
  }

  /* Every edit lands in the current slot immediately. There is no unsaved
     state to lose and no "did I press save?" — "Save as" only ever *forks* a
     new slot, it is not the thing that makes an edit durable. */
  function autosave() {
    var map = loadClaims();
    var existing = map[state.claimSlug];
    map[state.claimSlug] = serializeClaim(existing ? existing.name : WORKING_NAME);
    writeClaims(map);
    try { localStorage.setItem(CURRENT_KEY, state.claimSlug); } catch (_) {}
  }

  function applyClaim(claim) {
    /* Claim → state → DOM. Runtime fields (vectors, fetched titles) are reset;
       Stage 1's hauled stones are untouched, so switching claims re-assays the
       day you already hauled instead of making you haul it again. */
    if (!claim || typeof claim !== 'object') return;

    var sc = claim.scout || {};
    state.scout = {
      /* typeof, not ||: an empty category list is a real setting now that the
         picker can clear one, and must not silently fall back to the default. */
      categories: typeof sc.categories === 'string' ? sc.categories : state.scout.categories,
      lookback: parseInt(sc.lookback_days, 10) || 1,
      max_results: parseInt(sc.max_results, 10) || 200,
    };
    var bl = claim.blend || {};
    state.blend = {
      paydirt_n: parseInt(bl.paydirt_n, 10) || 10,
    };
    /* A preset file's own `select` block lands here, so loading a preset shows
       the cut its feed makes rather than the page's default one. */
    state.select = parseSelect(claim.select);

    /* Provenance, carried per row. A preset's phrases are text this repo
       published, so their hashes may go through the shared cache; anything the
       user types may not (docs/dig-spec.md §6c.3). The flag rides on the row
       rather than on the claim because the two mix the moment someone edits one
       row of a loaded preset. */
    var fromPreset = typeof claim.preset === 'string' ? claim.preset : null;

    state.touchstones = (claim.touchstones || []).map(function (t) {
      return {
        id: 'ts-' + (++touchstoneCounter),
        text: t.text || '',
        weight: isFinite(parseFloat(t.weight)) ? parseFloat(t.weight) : 1.0,
        vector: null,
        preset: (typeof t.preset === 'string' && t.preset) || fromPreset,
      };
    });
    state.cores = (claim.cores || []).map(function (c) {
      return {
        id: 'core-' + (++coreCounter),
        doi: c.doi || '',
        weight: isFinite(parseFloat(c.weight)) ? parseFloat(c.weight) : 1.0,
        title: '', abstract: '', vector: null, status: '', weak: false,
      };
    });

    renderClaimIntoDom();
  }

  function renderClaimIntoDom() {
    byId('categories').value = state.scout.categories;
    renderCategoryChips();
    byId('lookback').value = state.scout.lookback;
    byId('max-results').value = state.scout.max_results;
    byId('paydirt-n').value = state.blend.paydirt_n;
    renderGateInputs();

    byId('touchstones-list').innerHTML = '';
    byId('cores-list').innerHTML = '';
    for (var i = 0; i < state.touchstones.length; i++) {
      renderTouchstoneRow(state.touchstones[i]);
    }
    for (var j = 0; j < state.cores.length; j++) {
      renderCoreRow(state.cores[j]);
      if (state.cores[j].doi) resolveCore(state.cores[j].id);
    }
    syncPresetSelection();
  }

  // ═══════════════════════════════════════════════════════════════════
  // Category picker — chips over a hidden `#categories` field
  // ═══════════════════════════════════════════════════════════════════
  /* Codes are still stored as the one comma-separated string a claim carries,
     so an exported claim from before the picker still loads. The chips are a
     view of that string; add and remove rewrite it. */

  function categoryList() {
    return state.scout.categories.split(',')
      .map(function (c) { return c.trim(); })
      .filter(function (c) { return c.length > 0; });
  }

  function setCategoryList(codes) {
    // Dedupe, keeping first-added order — the scout sends them as one query.
    var seen = {};
    var out = [];
    for (var i = 0; i < codes.length; i++) {
      var c = codes[i].trim();
      if (c && !seen[c]) { seen[c] = 1; out.push(c); }
    }
    state.scout.categories = out.join(', ');
    byId('categories').value = state.scout.categories;
    renderCategoryChips();
    markHaulStale();
    autosave();
  }

  /* A haul is bound to the scout settings it ran with. Change them and the
     hauled stones are the wrong ones — say so, and offer the button back. */
  function markHaulStale() {
    var btn = byId('haul-btn');
    if (!btn || !state.stones.length) return;
    btn.disabled = false;
    btn.classList.remove('is-done');
    btn.textContent = '🪨 Haul again';
    var statusEl = byId('haul-status');
    statusEl.textContent = 'Scout changed — haul again to pick it up.';
    statusEl.style.color = 'var(--text-dim)';
  }

  function renderCategoryChips() {
    var wrap = byId('cat-chips');
    if (!wrap) return;
    var codes = categoryList();
    if (codes.length === 0) {
      wrap.innerHTML = '<span class="cat-empty">No categories — add one below.</span>';
      return;
    }
    var html = '';
    for (var i = 0; i < codes.length; i++) {
      var name = categoryName(codes[i]);
      html += '<span class="cat-chip"' + (name ? ' title="' + escapeHtml(name) + '"' : '') + '>' +
        '<span class="cat-chip-code">' + escapeHtml(codes[i]) + '</span>' +
        '<button type="button" class="cat-chip-x" data-code="' + escapeHtml(codes[i]) +
        '" aria-label="Remove ' + escapeHtml(codes[i]) + '">×</button></span>';
    }
    wrap.innerHTML = html;
  }

  function buildCategorySelect() {
    var sel = byId('cat-add');
    if (!sel) return;
    var html = '<option value="">+ Add a category…</option>';
    for (var g = 0; g < ARXIV_CATEGORIES.length; g++) {
      html += '<optgroup label="' + escapeHtml(ARXIV_CATEGORIES[g][0]) + '">';
      var rows = ARXIV_CATEGORIES[g][1];
      for (var i = 0; i < rows.length; i++) {
        html += '<option value="' + escapeHtml(rows[i][0]) + '">' +
          escapeHtml(rows[i][0]) + ' — ' + escapeHtml(rows[i][1]) + '</option>';
      }
      html += '</optgroup>';
    }
    html += '<option value="__other__">Other — type a code…</option>';
    sel.innerHTML = html;
  }

  function wireCategoryPicker() {
    buildCategorySelect();
    renderCategoryChips();

    byId('cat-add').addEventListener('change', function () {
      var v = this.value;
      this.value = '';
      if (!v) return;
      if (v === '__other__') {
        var typed = window.prompt('arXiv category code (e.g. cond-mat.mes-hall)');
        if (!typed) return;
        v = typed.trim();
        if (!v) return;
      }
      setCategoryList(categoryList().concat([v]));
    });

    byId('cat-chips').addEventListener('click', function (e) {
      var btn = e.target.closest('.cat-chip-x');
      if (!btn) return;
      var code = btn.getAttribute('data-code');
      setCategoryList(categoryList().filter(function (c) { return c !== code; }));
    });
  }

  /* Re-assay after a claim switch, but only if there is something to assay. */
  function reassay() {
    if (!state.A || !state.A.length) return Promise.resolve();
    return maybeEmbedFeatures().then(function () {
      computeGrades();
      renderAssay();
    });
  }

  function migrateLegacyState() {
    /* Pre-claims builds kept two flat keys and no weights. Fold them into the
       working claim once, then drop them, so an existing user's touchstones
       survive the upgrade instead of silently vanishing. */
    var map = loadClaims();
    if (Object.keys(map).length > 0) return map;

    function j(k) {
      try { var r = localStorage.getItem(lsKey(k)); return r ? JSON.parse(r) : null; }
      catch (_) { return null; }
    }
    var ts = j('touchstones') || [];
    var cs = j('cores') || [];
    if (!ts.length && !cs.length) return map;

    map[WORKING_SLUG] = {
      arxave_claim: CLAIM_VERSION,
      name: WORKING_NAME,
      saved: new Date().toISOString().substring(0, 10),
      scout: { categories: state.scout.categories, lookback_days: 1, max_results: 200 },
      touchstones: ts.map(function (t) { return { text: t.text || '', weight: 1.0 }; }),
      cores: cs.map(function (c) { return { doi: c.doi || '', weight: 1.0 }; }),
      blend: { paydirt_n: 10 },
      select: parseSelect(null),
    };
    writeClaims(map);
    try {
      localStorage.removeItem(lsKey('touchstones'));
      localStorage.removeItem(lsKey('cores'));
    } catch (_) {}
    return map;
  }

  function sanitizeClaim(raw, name) {
    /* Same shape serializeClaim produces, but built from untrusted JSON —
       every field is re-parsed and defaulted, nothing from the file is
       trusted as-is. */
    var sc = (raw && raw.scout) || {};
    var bl = (raw && raw.blend) || {};
    return {
      arxave_claim: CLAIM_VERSION,
      name: name,
      saved: new Date().toISOString().substring(0, 10),
      scout: {
        categories: sc.categories || '',
        lookback_days: parseInt(sc.lookback_days, 10) || 1,
        max_results: parseInt(sc.max_results, 10) || 200,
      },
      touchstones: ((raw && raw.touchstones) || []).map(function (t) {
        return {
          text: t.text || '',
          weight: isFinite(parseFloat(t.weight)) ? parseFloat(t.weight) : 1.0,
        };
      }),
      cores: ((raw && raw.cores) || []).map(function (c) {
        return {
          doi: c.doi || '',
          weight: isFinite(parseFloat(c.weight)) ? parseFloat(c.weight) : 1.0,
        };
      }),
      blend: { paydirt_n: parseInt(bl.paydirt_n, 10) || 10 },
      select: parseSelect(raw && raw.select),
    };
  }

  function exportClaim() {
    var map = loadClaims();
    var claim = map[state.claimSlug] || serializeClaim(WORKING_NAME);
    var blob = new Blob([JSON.stringify(claim, null, 2)], { type: 'application/json' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = slugify(claim.name || 'claim') + '.json';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  function importClaimFile(file) {
    var reader = new FileReader();
    reader.onload = function () {
      var raw;
      try { raw = JSON.parse(reader.result); } catch (_) {
        setClaimStatus('Not valid JSON.');
        return;
      }
      if (!raw || typeof raw !== 'object' || raw.arxave_claim !== CLAIM_VERSION) {
        setClaimStatus('Not a claim file this version understands.');
        return;
      }
      var name = (raw.name || 'Imported claim').trim() || 'Imported claim';
      var map = loadClaims();
      var slug = slugify(name), base = slug, n = 2;
      while (map[slug]) { slug = base + '-' + (n++); }
      map[slug] = sanitizeClaim(raw, name);
      writeClaims(map);
      state.claimSlug = slug;
      try { localStorage.setItem(CURRENT_KEY, slug); } catch (_) {}
      applyClaim(map[slug]);
      renderClaimPicker();
      reassay();
      setClaimStatus('Imported “' + name + '”.');
    };
    reader.readAsText(file);
  }

  function renderClaimPicker() {
    var sel = byId('claim-select');
    if (!sel) return;
    var map = loadClaims();
    var slugs = Object.keys(map).sort(function (a, b) {
      if (a === WORKING_SLUG) return -1;
      if (b === WORKING_SLUG) return 1;
      return (map[a].name || a).localeCompare(map[b].name || b);
    });
    sel.innerHTML = slugs.map(function (s) {
      return '<option value="' + escapeHtml(s) + '"' +
        (s === state.claimSlug ? ' selected' : '') + '>' +
        escapeHtml(map[s].name || s) + '</option>';
    }).join('');
    byId('claim-delete').disabled = (state.claimSlug === WORKING_SLUG);
  }

  // ── Relay helper ──────────────────────────────────────────────────
  function relayBase() {
    var custom = byId('cors-proxy').value.trim();
    return custom || RELAY_URL;
  }
  function relayUrl(url) {
    var p = relayBase();
    if (p.endsWith('?') || p.endsWith('=')) return p + encodeURIComponent(url);
    if (p.indexOf('?') === -1) return p + '?url=' + encodeURIComponent(url);
    return p + '&url=' + encodeURIComponent(url);
  }
  /* arXiv's stated rate for the legacy API is one request every three seconds,
     counted per client — and because the relay does the fetching, "the client"
     is the relay, shared by everyone on the page. See supabase/relay-cache.sql
     for the outage that taught us this.

     So the page paces itself. Not blindly, though: the relay reports what a
     response cost with `x-relay-cache`, and a `hit` cost arXiv nothing at all.
     Waiting after one would slow every haul that the cache had just made free,
     which is the wrong lesson to draw from a 429. */
  var RELAY_GAP_MS = 3000;
  var relayLastUpstreamAt = 0;

  function relayCameFromCache(resp) {
    /* A custom proxy in the CORS box sends no such header. Unknown means we
       must assume it went upstream — pacing an already-cheap call is a small
       cost, skipping a pace on an expensive one is the bug we are fixing. */
    try {
      var tag = resp.headers && resp.headers.get('x-relay-cache');
      return tag === 'hit' || tag === 'stale';
    } catch (_) {
      return false;
    }
  }

  function sleep(ms) {
    return new Promise(function (r) { setTimeout(r, ms); });
  }

  /* How long the server asked us to wait, in ms, or 0 if it did not say.
     Retry-After is either seconds or an HTTP date; arXiv's gateway sends
     neither on its 429, which is why there is a backoff to fall back on. */
  function retryAfterMs(resp) {
    var raw = '';
    try { raw = (resp.headers && resp.headers.get('Retry-After')) || ''; } catch (_) { return 0; }
    if (!raw) return 0;
    var secs = Number(raw);
    if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, 30000);
    var when = Date.parse(raw);
    if (!isNaN(when)) return Math.max(0, Math.min(when - Date.now(), 30000));
    return 0;
  }

  /* 429 and the 5xx family are "ask again shortly"; a 403 or a 404 is a verdict
     on the URL and retrying it only wastes the budget we are trying to protect. */
  function relayWorthRetrying(status) {
    return status === 429 || status === 502 || status === 503 || status === 504;
  }

  var RELAY_TRIES = 3;

  async function fetchViaRelay(url, opts) {
    var wait = relayLastUpstreamAt
      ? RELAY_GAP_MS - (Date.now() - relayLastUpstreamAt)
      : 0;
    if (wait > 0) await sleep(wait);

    var resp = null;
    var lastErr = null;
    for (var attempt = 0; attempt < RELAY_TRIES; attempt++) {
      if (attempt > 0) {
        /* Exponential, and it starts above the 3 s arXiv asks for: the whole
           point of a retry here is to come back after the window has moved. */
        var backoff = resp ? retryAfterMs(resp) : 0;
        await sleep(backoff || RELAY_GAP_MS * Math.pow(2, attempt - 1));
      }
      try {
        resp = await fetch(relayUrl(url), opts || {});
      } catch (err) {
        /* A dropped connection is as retryable as a 503, and on the last
           attempt it is the error the caller should see. */
        resp = null;
        lastErr = err;
        continue;
      }
      lastErr = null;
      if (!relayCameFromCache(resp)) relayLastUpstreamAt = Date.now();
      if (resp.ok || !relayWorthRetrying(resp.status)) return resp;
    }
    if (resp) return resp;      // out of attempts: hand back the last refusal
    throw lastErr || new Error('relay unreachable');
  }

  /* A refusal, said in a way that tells you what to do about it.
     "HTTP 429 — Rate exceeded" is arXiv's gateway wording and it reads like the
     *user* did something too fast, which is almost never what happened: the
     relay fetches server-side, so the limit is shared with everyone else on
     the page and one busy morning spends it. */
  async function relayFailure(resp) {
    var body = '';
    try { body = (await resp.text()).substring(0, 200); } catch (_) {}
    if (resp.status === 429) {
      return 'arXiv is throttling the shared relay (HTTP 429). Everyone on this ' +
        'page fetches through one server, so the limit is shared. Wait a minute ' +
        'and haul again — the answer is cached once it comes through.';
    }
    return 'HTTP ' + resp.status + (body ? ' — ' + body : '');
  }

  // ── escapeHtml ────────────────────────────────────────────────────
  function escapeHtml(str) {
    if (!str) return '';
    /* Every replacement but the last had lost its entity somewhere and was
       rewriting a character to itself. Titles and author names go into
       innerHTML and, since the wagon table, into title="…" attributes, so a
       stray < or " from arXiv would rewrite the markup around it. */
    return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  // ── chat-link helpers ───────────────────────────────────────────────
  function chatUrl(stone) {
    var id = stone && stone.arxiv_id ? stone.arxiv_id : '';
    var title = stone && stone.title ? stone.title : id;
    var prompt =
      'Please read the arXiv paper "' + title + '" (https://arxiv.org/abs/' + id + ' ; PDF: https://arxiv.org/pdf/' + id + ').\n\n' +
      '1. Summary: write a short, neutral summary (one paragraph) of what the paper does and how. Methods, setup and experiments belong here, not in the claims.\n' +
      '2. The authors claim: then a numbered list of the paper\'s central claims only (at most 8, fewer if the paper makes fewer; merge related ones; one sentence each). A claim is something the paper asserts as a finding, result, capability or conclusion. Write each item as the assertion itself, without repeating "The authors claim". Do not list as claims: what the authors built, ran or measured; apparatus or method details; background and motivation; limitations; future work.\n' +
      'Be as non-judgmental as possible: no praise, no criticism, no assessment of quality, truth or significance. Only note when something is unclear in the text itself.\n' +
      '3. Finish by asking me: "Do you have any questions about this paper?"';
    return 'https://duckduckgo.com/?ia=chat&q=' + encodeURIComponent(prompt);
  }

  function chatLinkHtml(stone) {
    return '<a class="chat-link" href="' + escapeHtml(chatUrl(stone)) + '" target="_blank" rel="noopener"><span class="chat-icon" aria-hidden="true"></span>Chat</a>';
  }

  /* Author names arrive straight out of the .bbl, so a fair number still wear
     their TeX accents: \'Alvaro, Mois\es, {\o}. Strip the markup down to the
     bare letter — an unaccented A beats a stray backslash in a column this
     narrow. */
  function unTex(name) {
    return String(name)
      /* \'{a}, \"o, \v s … the accent command plus its (maybe braced) letter. */
      .replace(/\\[`'^"~=.uvHrcbdk]\s*\{?([A-Za-z])\}?/g, '$1')
      .replace(/\\ss\b/g, 'ss')
      .replace(/\\(aa|AA|o|O|l|L|ae|AE|oe|OE)\b/g, function (_, c) { return c; })
      .replace(/[{}\\]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  /* "Álvaro Navarrete" → "Á. Navarrete", "Duarte, A. H." → "A. H. Duarte".
     Uniform initials keep the column narrow and scannable; the untouched full
     list stays in the cell's tooltip. */
  function shortAuthor(name) {
    var n = unTex(name);
    if (!n) return '';
    var given, last;
    if (n.indexOf(',') !== -1) {
      var parts = n.split(',');
      last = parts.shift().trim();
      given = parts.join(' ').trim();
    } else {
      var words = n.split(' ');
      last = words.pop();
      /* Keep the particle with the surname: "van Dijk", not "v. Dijk". */
      while (words.length &&
             /^(van|von|der|den|de|del|della|di|da|dos|du|la|le|ter|ten|bin|ibn|al|st\.?)$/i
               .test(words[words.length - 1])) {
        last = words.pop() + ' ' + last;
      }
      given = words.join(' ');
    }
    if (!given) return last;
    var inits = given.split(' ').map(function (w) {
      /* Jean-Pierre → J.-P. */
      return w.split('-').map(function (p) {
        return p ? p.charAt(0).toUpperCase() + '.' : '';
      }).filter(Boolean).join('-');
    }).filter(Boolean).join(' ');
    return inits ? inits + ' ' + last : last;
  }

  function shortAuthors(list) {
    return (list || []).map(shortAuthor).filter(Boolean).join(', ');
  }


  // ═══════════════════════════════════════════════════════════════════
  // Scout (shared between stages)
  // ═══════════════════════════════════════════════════════════════════

  function cutoffDate(onDate, lookbackDays) {
    var cursor = new Date(Date.UTC(onDate.getUTCFullYear(), onDate.getUTCMonth(), onDate.getUTCDate()));
    var remaining = Math.max(lookbackDays, 1);
    while (remaining > 0) {
      cursor.setUTCDate(cursor.getUTCDate() - 1);
      var dow = cursor.getUTCDay();
      if (dow >= 1 && dow <= 5) remaining -= 1;
    }
    return cursor.toISOString().substring(0, 10);
  }

  /* ── LaTeX escapes → Unicode ───────────────────────────────────────────
   *
   * The two scout sources also disagree on how they spell math and accents.
   * The announcement RSS carries the author's LaTeX (`L\"uders`, `$\Omega$`,
   * `1{\deg}`); the search API has already converted it (`Lüders`, `$Ω$`,
   * `1°`). Since the shared cache is keyed on the text, the same paper hashed
   * to two different keys depending on which source it arrived from, so every
   * escape-carrying abstract missed on the lookback pass — measured 2026-08-14
   * across quant-ph, cond-mat.mes-hall, cs.LG and math-ph: 19 of 273 abstracts
   * present in both sources, and the whole of that 19 is this.
   *
   * Normalising towards Unicode rather than towards LaTeX is also the better
   * text to embed: `Lüders` is one token the model has seen, `L\"uders` is
   * four it has not.
   *
   * Anything unrecognised passes through untouched — `\,`, `\mathrm{}`, `$…$`
   * and every unknown command survive, which is what the API does too. THIS
   * MUST STAY BYTE-IDENTICAL TO deLatex() IN scripts/warm-dig.mjs; the parity
   * test in scripts/warm-dig.test.mjs is what holds the two together.
   */
  var GREEK = {
    alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', varepsilon: 'ε',
    zeta: 'ζ', eta: 'η', theta: 'θ', vartheta: 'θ', iota: 'ι', kappa: 'κ',
    lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', varpi: 'π', rho: 'ρ',
    varrho: 'ρ', sigma: 'σ', varsigma: 'ς', tau: 'τ', upsilon: 'υ', phi: 'φ',
    varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
    Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π',
    Sigma: 'Σ', Upsilon: 'Υ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
  };

  var SPECIALS = {
    ss: 'ß', o: 'ø', O: 'Ø', l: 'ł', L: 'Ł', aa: 'å', AA: 'Å',
    ae: 'æ', AE: 'Æ', oe: 'œ', OE: 'Œ', i: 'i', j: 'j',
    deg: '°', degree: '°', textdegree: '°',
  };

  // The accent marks, as the combining codepoint each one adds to its letter.
  var COMBINING = {
    '`': '̀', "'": '́', '^': '̂', '~': '̃', '"': '̈',
    '=': '̄', '.': '̇', c: '̧', v: '̌', u: '̆',
    r: '̊', H: '̋', k: '̨',
  };

  /* \"u, \"{u}, \"\i, \c{c}, \v{s} — and the braced whole, {\"u}. The
     letter-named accents demand their braces, so that \version and \understand
     are not read as one. Both brace positions are matched in full rather than
     as optional halves: `\{?…\}?` would happily eat the closing brace of
     `{-2\Delta}` and leave the group unbalanced. */
  var ACCENT_SRC = '\\\\([`\'"^~=.]|[cvruHk](?=\\{))\\s*(?:\\{\\\\?([A-Za-z])\\}|\\\\?([A-Za-z]))';
  var ACCENT_BARE = new RegExp(ACCENT_SRC, 'g');
  var ACCENT_BRACED = new RegExp('\\{' + ACCENT_SRC + '\\}', 'g');

  function _accent(m, acc, braced, bare) {
    return ((braced || bare) + COMBINING[acc]).normalize('NFC');
  }

  /* The trailing space goes with the command: TeX eats the whitespace that
     terminates a control word, so `$\Delta \approx 8$` reaches the API side as
     `$Δ\approx 8$`. Keep that space and the two spellings still hash apart.
     An unrecognised command is returned whole, space included. */
  function _command(m, cmd) {
    if (Object.prototype.hasOwnProperty.call(GREEK, cmd)) return GREEK[cmd];
    if (Object.prototype.hasOwnProperty.call(SPECIALS, cmd)) return SPECIALS[cmd];
    return m;
  }

  function deLatex(text) {
    var s = String(text || '');
    s = s.replace(ACCENT_BRACED, _accent).replace(ACCENT_BARE, _accent);
    s = s.replace(/\{\\([A-Za-z]+)\}/g, _command).replace(/\\([A-Za-z]+) ?/g, _command);
    return s;
  }

  /* '.../abs/2508.12345v2' → '2508.12345'. The two scout sources disagree on
     the version suffix — the RSS feed drops it, the search API keeps it — so
     dedup only works if both sides are stripped to the same bare id. */
  function bareArxivId(raw) {
    return String(raw || '').trim()
      .replace(/^.*\/abs\//, '')
      .replace(/^arxiv:/i, '')
      .replace(/v\d+$/, '');
  }

  function parseAtomXML(xmlText) {
    var parser = new DOMParser();
    var doc = parser.parseFromString(xmlText, 'application/xml');
    var entries = doc.querySelectorAll('entry');
    var candidates = [];
    entries.forEach(function (entry) {
      var idEl = entry.querySelector('id');
      if (!idEl) return;
      var arxivId = bareArxivId(idEl.textContent);
      var titleEl = entry.querySelector('title');
      var title = titleEl ? titleEl.textContent.replace(/\s+/g, ' ').trim() : '';
      var summaryEl = entry.querySelector('summary');
      var abstract = summaryEl ? deLatex(summaryEl.textContent).replace(/\s+/g, ' ').trim() : '';
      var authorEls = entry.querySelectorAll('author name');
      var authors = [];
      authorEls.forEach(function (a) { var n = a.textContent.trim(); if (n) authors.push(n); });
      var catEl = entry.querySelector('category[term]');
      var primaryCat = catEl ? catEl.getAttribute('term') : '';
      var pubEl = entry.querySelector('published');
      var published = pubEl ? pubEl.textContent.trim().substring(0, 10) : '';
      candidates.push({
        arxiv_id: arxivId, title: title, abstract: abstract, authors: authors,
        primary_category: primaryCat, published: published,
        abs_url: 'https://arxiv.org/abs/' + arxivId,
        pdf_url: 'https://arxiv.org/pdf/' + arxivId,
      });
    });
    return candidates;
  }

  /* One category's announcement feed → stones.
     Measured 2026-08-10 on quant-ph: the feed carries 39 new + 16 cross-listed
     + 48 replacements, and the 55 new+cross are exactly what the listing page
     shows for the day. The search API cannot reproduce that set: it can only
     window on *submission* date, and a cross-list is usually submitted days
     before the archive announces it, so those 16 fall outside any 24-hour
     window. Hence the feed, not the API, is the source for the day. */
  function parseAnnouncementRSS(xmlText, wantedCat) {
    var doc = new DOMParser().parseFromString(xmlText, 'application/xml');
    var items = doc.querySelectorAll('item');
    var out = [];
    items.forEach(function (item) {
      var typeEl = item.getElementsByTagName('arxiv:announce_type')[0];
      var announce = typeEl ? typeEl.textContent.trim() : 'new';
      // Replacements are old papers with a new version — not tonight's haul.
      if (announce !== 'new' && announce !== 'cross') return;

      var linkEl = item.querySelector('link');
      if (!linkEl) return;
      var arxivId = bareArxivId(linkEl.textContent);
      if (!arxivId) return;

      var titleEl = item.querySelector('title');
      var title = titleEl ? titleEl.textContent.replace(/\s+/g, ' ').trim() : '';

      /* description is "arXiv:ID vN Announce Type: new \nAbstract: …" — the
         header is boilerplate and would only add noise to the embedding. */
      var descEl = item.querySelector('description');
      var desc = descEl ? descEl.textContent : '';
      var absMatch = desc.match(/Abstract:\s*([\s\S]*)$/);
      var abstract = deLatex(absMatch ? absMatch[1] : desc).replace(/\s+/g, ' ').trim();

      var authors = [];
      var creators = item.getElementsByTagName('dc:creator');
      for (var c = 0; c < creators.length; c++) {
        creators[c].textContent.split(',').forEach(function (n) {
          var name = n.trim();
          if (name) authors.push(name);
        });
      }

      var catEls = item.querySelectorAll('category');
      var primaryCat = catEls.length ? catEls[0].textContent.trim() : wantedCat;

      var dateEl = item.querySelector('pubDate');
      var announced = '';
      if (dateEl) {
        var d = new Date(dateEl.textContent.trim());
        if (!isNaN(d)) announced = d.toISOString().substring(0, 10);
      }

      out.push({
        arxiv_id: arxivId, title: title, abstract: abstract, authors: authors,
        primary_category: primaryCat, published: announced,
        announce: announce,
        abs_url: 'https://arxiv.org/abs/' + arxivId,
        pdf_url: 'https://arxiv.org/pdf/' + arxivId,
      });
    });
    return out;
  }

  /** Tonight's announcement across every scouted category, deduped by id.
   *
   * One category must never take the others down with it. The try therefore
   * covers the whole per-category leg — the relay call, reading the body and
   * parsing it — not just the fetch: a truncated or non-XML body throws inside
   * parseAnnouncementRSS, and with that outside the try a single bad feed
   * rejected the whole haul and threw away the categories that had already
   * come in (a quant-ph + cond-mat.mes-hall scout lost both).
   *
   * A surviving failure is not silent either: it lands in state.scoutWarnings
   * so the haul can say which archive is missing from the count. */
  async function fetchAnnouncement(cats) {
    var seen = {};
    var stones = [];
    var failures = [];
    for (var i = 0; i < cats.length; i++) {
      var url = 'https://rss.arxiv.org/rss/' + encodeURIComponent(cats[i]);
      try {
        var resp = await fetchViaRelay(url);
        if (!resp.ok) throw new Error(await relayFailure(resp));
        var batch = parseAnnouncementRSS(await resp.text(), cats[i]);
        for (var j = 0; j < batch.length; j++) {
          // A paper announced in two scouted archives is one stone, not two.
          if (seen[batch[j].arxiv_id]) continue;
          seen[batch[j].arxiv_id] = 1;
          stones.push(batch[j]);
        }
      } catch (err) {
        failures.push(cats[i] + ' → ' + (err && err.message ? err.message : String(err)));
      }
    }
    state.scoutWarnings = failures;
    // Every feed failing is an error; some failing is a warning we can survive.
    if (stones.length === 0 && failures.length > 0) {
      throw new Error('arXiv scout failed: ' + failures.join(' | '));
    }
    return stones;
  }

  async function scoutDay() {
    var cats = state.scout.categories.split(',').map(function (c) { return c.trim(); }).filter(Boolean);
    if (cats.length === 0) throw new Error('No arXiv categories configured.');
    var lookback = state.scout.lookback;
    var maxResults = state.scout.max_results;

    var stones = await fetchAnnouncement(cats);
    var seen = {};
    for (var s = 0; s < stones.length; s++) seen[stones[s].arxiv_id] = 1;

    /* Lookback past tonight still goes through the search API — the feed only
       ever carries the latest announcement. Those older days are therefore
       windowed on submission date, and miss their cross-lists the same way
       they always did; tonight, the part people actually read, is exact. */
    if (lookback > 1) {
      var query = cats.map(function (c) { return 'cat:' + c; }).join('+OR+');
      var url = 'https://export.arxiv.org/api/query?' +
        'search_query=' + query +
        '&sortBy=submittedDate&sortOrder=descending' +
        '&max_results=' + maxResults +
        '&start=0';
      var resp = await fetchViaRelay(url);
      if (!resp.ok) throw new Error('arXiv scout failed: ' + await relayFailure(resp));
      var candidates = parseAtomXML(await resp.text());
      var cutoff = cutoffDate(new Date(), lookback);
      for (var i = 0; i < candidates.length; i++) {
        if (candidates[i].published && candidates[i].published < cutoff) break;
        if (seen[candidates[i].arxiv_id]) continue;
        seen[candidates[i].arxiv_id] = 1;
        candidates[i].announce = 'earlier';
        stones.push(candidates[i]);
      }
    }

    if (stones.length === 0) throw new Error('No papers found. Check categories or try a larger lookback.');
    if (stones.length > maxResults) stones = stones.slice(0, maxResults);
    return stones;
  }

  // ═══════════════════════════════════════════════════════════════════
  // Embedding helpers
  // ═══════════════════════════════════════════════════════════════════

  function normalize(v) {
    var sq = 0;
    for (var i = 0; i < v.length; i++) sq += v[i] * v[i];
    var len = Math.sqrt(sq);
    if (len === 0) return v;
    for (var j = 0; j < v.length; j++) v[j] /= len;
    return v;
  }

  /* Hand the main thread back long enough to actually paint a frame. A bare
     setTimeout(0) only promises another task, and the next batch can win the
     race to it — the train then advances in lurches. Waiting for a frame is
     what the train needs, but a backgrounded tab gets one a second, so the
     timeout stays in as a floor and whichever comes first wins. */
  function yieldToPaint() {
    return new Promise(function (res) {
      var done = false;
      function go() { if (!done) { done = true; res(); } }
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(go);
      setTimeout(go, 16);
    });
  }

  /**
   * The pick. Every vector this page uses comes from here or from the cache in
   * front of it, and both are the same model — see MODEL above for why that is
   * not negotiable.
   *
   * THE ENCODER IS NOT IN THIS TAB ANY MORE. It used to be: 32 MB of
   * transformers.js behind a "Sharpen the pick" button, then a minute of WASM
   * per uncached day. What that bought was independence; what it cost was the
   * minute, the download, and a model chosen for having a small ONNX build
   * rather than for knowing anything about papers. This is one HTTP call and no
   * download, and the model on the other end is trained on the citation graph.
   *
   * Unlike the cache, a failure here is a real failure. A missing vector is not
   * a slower haul, it is a paper with no position in the matrix — so this
   * throws, and the callers say so.
   */
  async function embedTexts(texts, statusFn) {
    var vectors = [];
    for (var i = 0; i < texts.length; i += EMBED_CHUNK) {
      var slice = texts.slice(i, i + EMBED_CHUNK);
      var resp;
      try {
        resp = await fetch(EMBED_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ input: slice }),
        });
      } catch (err) {
        throw new Error('Could not reach the pick: ' + ((err && err.message) || err));
      }

      var data = null;
      try { data = await resp.json(); } catch (_) { /* fall through to status */ }

      if (!resp.ok) {
        /* A cold model is a wait, not a fault, and it reads completely
           differently to someone watching a progress bar. The function marks
           it so the page can say how long rather than showing an error for a
           condition that clears itself. */
        if (resp.status === 503 && data && data.warming) {
          throw new Error(
            'The pick is warming up (about ' + (data.retryAfter || 20) +
            's). This happens on the first cut after a quiet spell — press again shortly.'
          );
        }
        throw new Error((data && data.error) || ('The pick answered HTTP ' + resp.status));
      }

      /* Guard BOTH halves of the cache key, and the model half is the one that
         matters. A dimension mismatch is caught by arithmetic soon enough —
         `dot()` throws on unequal lengths. A *same-dimension* answer from a
         different model is caught by nothing: it enters the same matrix as the
         cached vectors, scores plausibly, and ranks the wrong papers first.
         This is the failure §5.6 exists for, and this is the only place the
         page can see it.
         Not hypothetical. This function served `gemini-embedding-001` at 768
         dims immediately before it served SPECTER2 at 768 dims, so a stale
         deployment satisfies the dimension check exactly. */
      if (data && data.model && data.model !== MODEL) {
        throw new Error(
          'The pick is running ' + data.model + ', but this page reads ' + MODEL +
          '. Same-shaped vectors from a different model would score plausibly ' +
          'and rank the wrong papers — refusing rather than guessing. ' +
          'Deploy the matching `embed` function, or point window.ARXAVE_EMBED at one.'
        );
      }
      if (data && data.dim && data.dim !== DIM) {
        throw new Error(
          'The pick returned ' + data.dim + '-dim vectors, but this page reads ' +
          DIM + '. It is running a different model — the scores would be meaningless.'
        );
      }

      var rows = (data && data.data) || [];
      if (rows.length !== slice.length) {
        throw new Error('The pick returned ' + rows.length + ' vectors for ' + slice.length + ' texts.');
      }
      /* `index` is load-bearing, not decoration: an OpenAI-shaped reply is
         allowed to come back out of order, and reading it positionally would
         attach every vector to the wrong abstract with nothing to notice. */
      var ordered = new Array(slice.length);
      for (var r = 0; r < rows.length; r++) {
        var at = typeof rows[r].index === 'number' ? rows[r].index : r;
        if (at < 0 || at >= slice.length || ordered[at]) {
          throw new Error('The pick returned a vector with a bad index.');
        }
        ordered[at] = normalize(rows[r].embedding.slice());
      }
      for (var o = 0; o < ordered.length; o++) vectors.push(ordered[o]);

      /* Report what has actually landed, once the batch is back. The train runs
         on its own clock either way — it is only the stones that wait here, and
         a batch that has not returned has not earned any. */
      if (statusFn) statusFn(vectors.length, texts.length);
    }
    return vectors;
  }

  // ── The shared vector cache ───────────────────────────────────────
  /*
   * A day of abstracts is ~130 texts and ~400 kB of vectors. The cache means
   * the second person to haul a day downloads them instead of paying for the
   * cut, and the warmer means the first person usually does too.
   *
   * The key is the sha256 of the text — never an arXiv id — so one cache
   * serves abstracts, touchstones and core samples alike, and a revised
   * abstract is a *different text* and therefore a miss rather than a stale
   * hit. `model` and `dim` ride in the key for the reason in §5.6 of the spec:
   * two models' vectors for the same text are not interchangeable, and mixing
   * them fails silently — equal dimension included.
   *
   * Every failure here is a miss, never an error. The cache is an
   * optimization; the haul must work with it down, empty, or opted out.
   *
   * ONLY PUBLISHED TEXT IS CACHED HERE, and that is a narrower promise than
   * the page used to make. Abstracts (arXiv) and core-sample abstracts
   * (OpenAlex) are already public. A touchstone is the user's own words, and it
   * is still kept out of this table — reads are public, so a sha256 sitting in
   * a shared cache is one dictionary away from the phrase that made it, and it
   * would stay there for anyone to test against long after the tab closed.
   *
   * What changed is that a touchstone now *is* embedded off-machine, by the
   * hosted pick. The old wording — "nothing you type leaves this tab" — was
   * true when the encoder was in the tab and is not true now, so Stage 2 says
   * what actually happens instead. The distinction that survives is between
   * text that is *sent* to be embedded and discarded, and text that is
   * *stored* under a public key. See maybeEmbedFeatures(), which enforces it.
   */

  /** Collapse exactly as the server does, so both sides hash the same string. */
  function cacheKeyText(text) { return (text || '').replace(/\s+/g, ' ').trim(); }

  async function sha256Hex(text) {
    var bytes = new TextEncoder().encode(cacheKeyText(text));
    var digest = await crypto.subtle.digest('SHA-256', bytes);
    var out = '';
    new Uint8Array(digest).forEach(function (b) {
      out += b.toString(16).padStart(2, '0');
    });
    return out;
  }

  /** base64 of little-endian float32 → a plain Array, L2-normalized. */
  function decodeVector(b64, dim) {
    var binary = atob(b64);
    if (binary.length !== dim * 4) {
      throw new Error('cached vector is ' + binary.length + ' bytes, expected ' + (dim * 4));
    }
    var bytes = new Uint8Array(binary.length);
    for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    var floats = new Float32Array(bytes.buffer);
    var v = Array.prototype.slice.call(floats);
    // The invariant is ours to hold, not the server's — normalize on ingest.
    return normalize(v);
  }

  /** Ask the cache for these texts. Returns {sha: vector}; {} on any failure. */
  async function cacheLookup(texts) {
    if (!CACHE_URL || !texts.length || !(crypto && crypto.subtle)) return { shas: [], hits: {} };
    var shas;
    try {
      shas = await Promise.all(texts.map(sha256Hex));
    } catch (_) {
      return { shas: [], hits: {} };
    }
    var unique = Object.keys(shas.reduce(function (acc, s) { acc[s] = 1; return acc; }, {}));
    var hits = {};
    try {
      /* Chunked: the endpoint caps a read, and "Max results" is a free number
         field, so a wide scout can exceed it. One oversized request would 413
         and drop the whole day back to local embedding — with nothing visibly
         wrong, just slow. */
      for (var c = 0; c < unique.length; c += CACHE_READ_CHUNK) {
        var resp = await fetch(CACHE_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: MODEL, dim: DIM,
            sha: unique.slice(c, c + CACHE_READ_CHUNK),
          }),
        });
        if (!resp.ok) return { shas: shas, hits: {} };
        var data = await resp.json();
        Object.keys(data.hits || {}).forEach(function (sha) {
          try { hits[sha] = decodeVector(data.hits[sha], DIM); } catch (_) {}
        });
      }
    } catch (_) {
      return { shas: shas, hits: {} };
    }
    return { shas: shas, hits: hits };
  }

  /**
   * embedTexts, with the shared cache in front of it. Same contract — one unit
   * vector per input text, in order — plus a `cached` count on the returned
   * array for the status line. Only the misses reach the model.
   */
  async function embedTextsCached(texts, statusFn, onMisses) {
    var look = await cacheLookup(texts);
    var vectors = new Array(texts.length);
    var missIdx = [];
    for (var i = 0; i < texts.length; i++) {
      var hit = look.shas.length ? look.hits[look.shas[i]] : null;
      if (hit) vectors[i] = hit.slice();
      else missIdx.push(i);
    }
    var nCached = texts.length - missIdx.length;
    if (statusFn) statusFn(nCached, texts.length);
    /* Announced before embedding starts, because this is the moment the page
       is about to wait on somebody else's CPU. A caller that stalls silently
       here reads as a hang; one that says "12 stones need cutting" reads as
       work. Much shorter a wait than it used to be — this is a round trip now,
       not a 32 MB download and a minute of WASM — but not instant. */
    if (onMisses) onMisses(missIdx.length, texts.length);
    if (missIdx.length) {
      var missed = await embedTexts(
        missIdx.map(function (i) { return texts[i]; }),
        statusFn && function (done, total) { statusFn(nCached + done, texts.length); }
      );
      for (var m = 0; m < missIdx.length; m++) vectors[missIdx[m]] = missed[m];
    }
    vectors.cached = nCached;
    return vectors;
  }

  function dot(a, b) {
    if (a.length !== b.length) throw new Error('Dimension mismatch: ' + a.length + ' vs ' + b.length);
    var s = 0;
    for (var i = 0; i < a.length; i++) s += a[i] * b[i];
    return s;
  }

  /**
   * Move a vector out of SPECTER2's cone: subtract the corpus centroid, then
   * renormalize so the result is a unit vector again and `cosine` still means
   * cosine. See CORPUS_CENTROID.
   *
   * APPLIED ONCE, WHERE THE WORKING ARRAYS ARE BUILT — `state.A` in runHaul()
   * and the rows in buildFeatureVectors() — and nowhere else. Not inside
   * `cosine`, which the coupling map calls O(N²) times and which would then
   * re-centre the same vector nine hundred times a row. Not at cache ingest
   * either: `decodeVector` and the core-sample localStorage both hold what the
   * model returned, so a re-measured centroid changes the reading of stored
   * vectors rather than silently invalidating them.
   */
  function center(v) {
    if (!v) return v;
    var u = normalize(v.slice());
    for (var i = 0; i < u.length; i++) u[i] -= CORPUS_CENTROID[i];
    return normalize(u);
  }

  function cosine(a, b) {
    var d = dot(a, b);
    // Defensive: re-normalize in case of drift
    var na = 0, nb = 0;
    for (var i = 0; i < a.length; i++) { na += a[i] * a[i]; nb += b[i] * b[i]; }
    na = Math.sqrt(na); nb = Math.sqrt(nb);
    if (na === 0 || nb === 0) return 0;
    /* NO FLOOR AT ZERO. This used to `return cos < 0 ? 0 : cos`, which was
       harmless while every vector sat in the cone — nothing was ever negative,
       so the clamp never fired. Centred, the median pair scores about -0.03
       and a p5 pair scores -0.30: roughly half of every coupling map is now
       negative, and clamping would flatten "unrelated" and "opposite" into one
       value, throwing away half the separation this branch just bought. */
    return d / (na * nb);
  }

  // ═══════════════════════════════════════════════════════════════════
  // STAGE 1 — Haul the stones
  // ═══════════════════════════════════════════════════════════════════

  function computeWagonMap(A) {
    var N = A.length;
    var S = new Array(N);
    for (var i = 0; i < N; i++) {
      S[i] = new Float32Array(N);
      S[i][i] = 1.0;
    }
    // Upper triangle only (i < j)
    for (var i = 0; i < N; i++) {
      for (var j = i + 1; j < N; j++) {
        var c = cosine(A[i], A[j]);
        S[i][j] = c;
        S[j][i] = c;
      }
    }
    return S;
  }

  /* Merge threshold and minimum wagon size — shared by the matrix ordering
     and the graph view so both draw the same grouping.

     MEASURED THREE TIMES NOW, and the number moved each time for a different
     reason. 0.75 came from `bge-small-en-v1.5`. #75 re-measured it to 0.93 for
     SPECTER2's raw space. #77 centred that space and it became 0.63. This one
     is not a re-measurement of the same quantity: wagons are average-linkage
     groups now rather than connected components (see buildDendrogram), and a
     mean similarity between groups is simply a different number from an edge
     weight between stones.

     Measured 2026-08-20 across three hauls, sweeping the cut:

         cut    89 stones   336 stones   631 stones      (wagons)
         0.30       7           34           56
         0.40       8           42           69
         0.45       9           43           84
         0.46      11           45           89   <- where the sweep lands
         0.50      10           37           75
         0.60       3           11           28
         0.65       1            3           16

     0.46 is the default because it is where the sweep lands on all three. The
     readable band is about 0.35-0.55; below 0.25 the groups start swallowing
     each other and above 0.60 they crumble.

     None of these numbers transfer if the pick, the centroid, or the linkage
     changes. Re-measure. */
  var WAGON_THRESH = 0.46;
  var WAGON_MIN_SIZE = 3;

  /* ── Average linkage, and why the wagons stopped being one wagon ──────
   *
   * Wagons used to be connected components at a threshold, which is single
   * linkage, and single linkage chains: one stone sitting between two topics
   * joins them, so A-B-C is one wagon even when A and C share nothing. #78
   * capped how big the resulting blob was allowed to be, which stopped the
   * sweep *selecting* a blob but could not stop one forming — on a narrow
   * scout there was nothing else to select.
   *
   * Measured 2026-08-20, cond-mat.mes-hall + quant-ph, one night, 89 stones —
   * a two-category scout of one field, which is the shape that broke:
   *
   *     single linkage: 1 wagon holding all 89, at 58 of the slider's 101
   *                     positions. The best any threshold could do was 4
   *                     wagons holding 26 stones.
   *     average linkage: 11 wagons holding 63, largest 13.
   *
   * Average linkage merges on the *mean* similarity between two groups, so a
   * single bridging paper cannot pull two topics together — it is outvoted by
   * every pair that is not adjacent to it. That is the whole difference, and
   * it is why this is a change of method rather than another constant.
   *
   * Across the other hauls, same objective, single -> average:
   *
   *     haul                    n    wagons      clustered (share of night)
   *     mes-hall + quant-ph    89    4 -> 11      26 -> 63   (29% -> 71%)
   *     four categories       336   13 -> 45      88 -> 210  (26% -> 63%)
   *     four categories       631   26 -> 89     176 -> 422  (28% -> 67%)
   *
   * More wagons AND more of the night placed, which is the tell that the old
   * clustering was not trading coverage for purity — it was chaining.
   *
   * THE DENDROGRAM IS BUILT ONCE PER HAUL. Agglomerating is O(N^2) with a
   * per-row best cache; cutting it at a threshold is O(N). Rebuilding per
   * threshold would make the sweep a hundred agglomerations and the slider a
   * fresh one on every nudge — 7 ms each at 631 stones, which is fine once and
   * not fine a hundred times a drag. So the merge order is computed on the
   * haul and every threshold after that is a cheap cut.
   */
  function buildDendrogram(S, N) {
    /* Working copy: Lance-Williams updates the merged row in place, and the
       coupling map is the page's own and must survive this. */
    var D = new Array(N);
    for (var i = 0; i < N; i++) D[i] = Float64Array.from(S[i]);

    var size = new Int32Array(N);
    var alive = new Uint8Array(N);
    for (var a = 0; a < N; a++) { size[a] = 1; alive[a] = 1; }
    /* bestJ/bestV make the global argmax O(K) instead of O(K^2). Without it
       this is O(N^3) and a 900-stone night stops being interactive. */
    var bestJ = new Int32Array(N), bestV = new Float64Array(N);

    function rescan(i) {
      var bv = -Infinity, bj = -1;
      for (var j = 0; j < N; j++) {
        if (!alive[j] || j === i) continue;
        if (D[i][j] > bv) { bv = D[i][j]; bj = j; }
      }
      bestJ[i] = bj; bestV[i] = bv;
    }
    for (var r = 0; r < N; r++) rescan(r);

    /* Each entry is one merge: the two live representatives joined, and the
       mean similarity they were joined at. Similarity falls as merging goes
       on, so a cut at t is "replay every merge whose similarity >= t". */
    var merges = [];
    for (;;) {
      var gv = -Infinity, gi = -1;
      for (var k = 0; k < N; k++) {
        if (alive[k] && bestV[k] > gv) { gv = bestV[k]; gi = k; }
      }
      if (gi < 0) break;
      var b = bestJ[gi];
      if (b < 0) break;
      merges.push({ a: gi, b: b, sim: gv });

      var na = size[gi], nb = size[b];
      for (var m = 0; m < N; m++) {
        if (!alive[m] || m === gi || m === b) continue;
        var v = (na * D[gi][m] + nb * D[b][m]) / (na + nb);
        D[gi][m] = v; D[m][gi] = v;
      }
      alive[b] = 0;
      size[gi] = na + nb;
      rescan(gi);
      /* Only rows whose favourite just died or just changed need rescanning. */
      for (var q = 0; q < N; q++) {
        if (alive[q] && q !== gi && (bestJ[q] === b || bestJ[q] === gi)) rescan(q);
      }
    }
    return merges;
  }

  /** Cut a dendrogram at `thresh`: union-find over the merges at or above it.
   *  Returns an array of member-index arrays, largest first. */
  function cutDendrogram(merges, N, thresh) {
    var parent = new Int32Array(N);
    for (var i = 0; i < N; i++) parent[i] = i;
    function find(x) { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; }
    for (var m = 0; m < merges.length; m++) {
      if (merges[m].sim < thresh) continue;
      var ra = find(merges[m].a), rb = find(merges[m].b);
      if (ra !== rb) parent[rb] = ra;
    }
    var byRoot = {};
    for (var n = 0; n < N; n++) {
      var root = find(n);
      (byRoot[root] || (byRoot[root] = [])).push(n);
    }
    var out = [];
    for (var key in byRoot) if (byRoot.hasOwnProperty(key)) out.push(byRoot[key]);
    out.sort(function (x, y) { return y.length - x.length; });
    return out;
  }

  /** Wagons ≥ WAGON_MIN_SIZE at one threshold, how many stones they hold, and
   *  the largest component. A cut of the prebuilt dendrogram — no graph walk,
   *  because the sweep runs this a hundred times and the merge order is
   *  already known. */
  function countWagons(merges, N, thresh) {
    var groups = cutDendrogram(merges, N, thresh);
    var wagons = 0, clustered = 0, largest = 0;
    for (var g = 0; g < groups.length; g++) {
      var size = groups[g].length;
      if (size >= WAGON_MIN_SIZE) { wagons++; clustered += size; }
      /* The biggest component, counted whether or not it is a wagon, because
         the thing this guards against is one component swallowing the night —
         and at a low threshold that component is the only one there is. */
      if (size > largest) largest = size;
    }
    return { wagons: wagons, clustered: clustered, largest: largest };
  }

  /**
   * Pick the threshold that splits the haul into the most distinct wagons.
   * Too low and everything fuses into one blob; too high and every stone is
   * lone — the count peaks in between, and that peak is the interesting cut.
   * Ties go to the threshold that leaves more stones inside a wagon.
   */
  /* No wagon may hold more than this share of the night, and the reason is a
     property of the clustering rather than of the data.

     WAGON COUNT ALONE IS THE WRONG OBJECTIVE. Wagons are connected components
     under single linkage, so one stone sitting between two topics joins them:
     A-B-C is one wagon even when A and C have nothing to do with each other.
     Chaining like that does not reduce the wagon *count* — it produces one
     swollen component alongside all the genuine small ones — so a sweep that
     maximises the count actively prefers the threshold just before the blob
     breaks up. It was choosing the blob on purpose.

     Measured 2026-08-20 over one announcement day, 336 stones across the four
     warmed categories:

         objective                        thresh  wagons  clustered  largest
         max wagons (what shipped)         0.565      13        176      104   <- 31% of the night
         max wagons, largest <= 20%        0.615      13         88       17   <-  5%

     Same thirteen wagons, and the blob is gone. It costs coverage — 88 stones
     placed rather than 176 — which is the honest trade: the 88 extra were
     never really in that wagon, they were chained into it.

     20% BECAUSE IT IS A NO-OP WHEN NOTHING IS WRONG. The previous day's haul
     (631 stones, largest wagon 6% of the night) picks exactly the threshold it
     picked before, as does a cs.AI-only scout. The cap only speaks when one
     component has swallowed the night, which is the only case anyone wanted it
     to speak in.

     The floor of 12 keeps it quiet on small hauls, where 20% is a handful of
     stones and every threshold would fail it. If nothing clears the cap the
     sweep falls back to the uncapped answer — a blob is a bad train, but no
     train at all is worse. */
  var WAGON_MAX_SHARE = 0.20;
  var WAGON_MAX_SHARE_FLOOR = 12;

  function bestWagonThresh(merges, N) {
    /* 0.40 to 0.75 in 0.005 steps — the centred band. The previous sweep ran
       0.80-0.99, which in the centred space is entirely past the point where
       the last wagon has already shattered: it would have returned its own
       floor on every haul, silently, and the train would have looked broken
       rather than mis-swept. The step stays 0.005 because the peak is sharp —
       0.60 and 0.63 are 21 wagons and 26. */
    var cap = Math.max(WAGON_MAX_SHARE_FLOOR, Math.round(WAGON_MAX_SHARE * N));
    var best = -1, bestWagons = -1, bestClustered = -1;
    var loose = WAGON_THRESH, looseWagons = -1, looseClustered = -1;

    for (var k = 40; k <= 140; k++) {
      var t = k / 200;
      var r = countWagons(merges, N, t);
      /* Tracked in parallel rather than in a second sweep: countWagons is the
         expensive part and this way it runs once per threshold, not twice. */
      if (r.wagons > looseWagons ||
          (r.wagons === looseWagons && r.clustered > looseClustered)) {
        loose = t; looseWagons = r.wagons; looseClustered = r.clustered;
      }
      if (r.largest > cap) continue;
      if (r.wagons > bestWagons ||
          (r.wagons === bestWagons && r.clustered > bestClustered)) {
        best = t; bestWagons = r.wagons; bestClustered = r.clustered;
      }
    }
    return best >= 0 ? best : loose;
  }

  /**
   * Cluster order: cut the dendrogram at `thresh` (default WAGON_THRESH),
   * keeping groups ≥ WAGON_MIN_SIZE.
   * Returns [order: [indices], components: [{indices:[], centralTitle:string}]]
   */
  function clusterOrder(stones, S, merges, thresh) {
    var N = stones.length;
    var THRESH = thresh === undefined ? WAGON_THRESH : thresh;

    /* Average-linkage groups, largest first — see buildDendrogram. The
       coupling map `S` is still needed below to pick each wagon's central
       stone, which is a question about the stones themselves and not about
       how they were grouped. */
    var groups = cutDendrogram(merges, N, THRESH);
    var components = [];
    for (var g = 0; g < groups.length; g++) {
      if (groups[g].length >= WAGON_MIN_SIZE) components.push(groups[g]);
    }

    // Find central member by max sum of within-component similarities
    var compInfo = [];
    for (var c = 0; c < components.length; c++) {
      var members = components[c];
      var bestIdx = members[0];
      var bestSum = -Infinity;
      for (var mi = 0; mi < members.length; mi++) {
        var sum = 0;
        for (var mj = 0; mj < members.length; mj++) {
          if (mi !== mj) sum += S[members[mi]][members[mj]];
        }
        if (sum > bestSum) { bestSum = sum; bestIdx = members[mi]; }
      }
      compInfo.push({ indices: members, centralTitle: stones[bestIdx].title });
    }

    // Build order: clustered stones first, then remainder
    var clustered = [];
    var seen = new Set();
    for (var c2 = 0; c2 < components.length; c2++) {
      for (var m2 = 0; m2 < components[c2].length; m2++) {
        var idx = components[c2][m2];
        if (!seen.has(idx)) { seen.add(idx); clustered.push(idx); }
      }
    }
    var remainder = [];
    for (var r = 0; r < N; r++) {
      if (!seen.has(r)) remainder.push(r);
    }
    return { order: clustered.concat(remainder), components: compInfo };
  }

  /* ── Naming the wagons ─────────────────────────────────────────────
   *
   * A wagon knows what it contains and not what it is about. `centralTitle`
   * is the closest the clustering alone can get: the most central paper, which
   * is one paper's phrasing standing in for a dozen. Naming asks a model to
   * read the titles and say what they share.
   *
   * ON A BUTTON, NOT ON EVERY RECOMPUTE, and that is the whole cost design.
   * The threshold slider re-derives components on every input event, so wiring
   * naming into clusterOrder would turn one drag into dozens of call-sets
   * against a metered API. The user settles the threshold, then asks.
   *
   * Names are kept in `state.wagonNames`, keyed by membership rather than by
   * wagon number — so dragging the threshold away and back re-attaches the
   * names already paid for, with no request at all, and a wagon that survives
   * a small threshold change unchanged keeps its name.
   */

  /**
   * The wagon's cache key. MUST MATCH `wagonKey` in the function's naming.ts.
   *
   * A divergence here does not throw and does not look like anything: it files
   * every name under a hash the server never looks up, so naming silently stops
   * hitting cache and starts paying full price on every haul. The agreement is
   * pinned by a golden digest — these two stones, with exactly this dirty
   * whitespace, hash to
   *
   *   0cf357c0a944ef663d75fd37e3acd4fc8978aa386e05f90ea2a33e3725b578fb
   *
   *     {2608.01234, 'Valley  splitting in\nSi/SiGe quantum wells '}
   *     {2608.05678, 'Charge noise in silicon double quantum dots'}
   *
   * and `deno test supabase/functions/wagon-name/` asserts the same value from
   * the other side.
   */
  async function wagonKeyLocal(members) {
    var stones = state.stones;
    var lines = members.map(function (i) {
      var st = stones[i] || {};
      return String(st.arxiv_id || '').trim() + '\t' +
        String(st.title || '').replace(/\s+/g, ' ').trim().slice(0, 400);
    }).sort();
    var bytes = new TextEncoder().encode(lines.join('\n'));
    var digest = await crypto.subtle.digest('SHA-256', bytes);
    return Array.prototype.map.call(new Uint8Array(digest), function (b) {
      return ('0' + b.toString(16)).slice(-2);
    }).join('');
  }

  /**
   * Give every current component its key, and any name already known for it.
   * Returns true if a name got attached, so the caller knows to redraw.
   *
   * Silent on failure: no crypto.subtle (an http:// origin, say) means no
   * keys, which means no names and a train that reads exactly as it did
   * before naming existed.
   */
  async function attachWagonNames() {
    var comps = state.wagonComponents || [];
    if (!comps.length || !(crypto && crypto.subtle)) return false;
    var changed = false;
    for (var c = 0; c < comps.length; c++) {
      try {
        var key = await wagonKeyLocal(comps[c].indices);
        comps[c].key = key;
        var known = state.wagonNames[key];
        if (known && comps[c].name !== known.name) {
          comps[c].name = known.name;
          comps[c].gloss = known.gloss;
          changed = true;
        }
      } catch (_) {
        return false;
      }
    }
    return changed;
  }

  /**
   * Fire-and-forget re-attach after a re-cluster, redrawing only if something
   * actually got a name.
   *
   * Generation-guarded because the threshold slider fires on every input event
   * and hashing is async: without the guard, a slow hash from a threshold the
   * user has already dragged past would land late and repaint the train with a
   * stale set of names. `clusterOrder` itself is synchronous and always wins;
   * this only ever decorates whatever it left behind.
   */
  var wagonNameGen = 0;
  function reattachWagonNames() {
    var gen = ++wagonNameGen;
    attachWagonNames().then(function (changed) {
      if (changed && gen === wagonNameGen) renderWagonPanel();
    }).catch(function () { /* no names is the pre-naming train, which is fine */ });
  }

  /** The label a wagon goes by: its name once it has one, its number until then. */
  function wagonLabel(c) {
    var comp = (state.wagonComponents || [])[c];
    return (comp && comp.name) ? comp.name : 'Wagon ' + (c + 1);
  }

  function setNameStatus(msg, isError) {
    var el = byId('wagon-name-status');
    if (!el) return;
    el.textContent = msg || '';
    el.classList.toggle('is-error', !!isError);
  }

  /**
   * Ask the endpoint to name every wagon that has no name yet.
   *
   * One request for the whole train, not one per wagon: the endpoint reads its
   * cache in a single query and only the genuine misses cost anything, so
   * batching is both faster and cheaper. A failure of any kind leaves the
   * numbered wagons in place and says so in the status line — a name is a
   * garnish on a clustering that already happened locally, and it must never
   * be the reason a haul looks broken.
   */
  async function nameWagons() {
    var comps = state.wagonComponents || [];
    if (!NAME_URL || !comps.length || state.wagonNaming) return;

    await attachWagonNames();
    var pending = [];
    for (var c = 0; c < comps.length; c++) if (!comps[c].name) pending.push(c);
    if (!pending.length) {
      setNameStatus('Every wagon is named.');
      renderWagonPanel();
      return;
    }

    /* The endpoint refuses a request carrying more wagons than it will name,
       and refuses the *whole* request — so a low threshold that splits the haul
       into thirty components would otherwise name none of them. Send the
       biggest it will take and say what was left over.
       Sorted here rather than assumed: clusterOrder emits components in the
       order its DFS reached them, which is arXiv-listing order and has nothing
       to do with size. */
    var overflow = 0;
    if (pending.length > NAME_MAX_WAGONS) {
      pending.sort(function (a, b) {
        return comps[b].indices.length - comps[a].indices.length;
      });
      overflow = pending.length - NAME_MAX_WAGONS;
      pending = pending.slice(0, NAME_MAX_WAGONS);
    }

    state.wagonNaming = true;
    var btn = byId('wagon-name-btn');
    if (btn) btn.disabled = true;
    setNameStatus('Naming ' + pending.length + ' wagon' + (pending.length === 1 ? '' : 's') + '…');

    try {
      var payload = pending.map(function (c) {
        return {
          members: comps[c].indices.map(function (i) {
            var st = state.stones[i] || {};
            return { id: String(st.arxiv_id || ''), title: String(st.title || '') };
          }),
        };
      });
      var resp = await fetch(NAME_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ wagons: payload }),
      });
      if (!resp.ok) {
        var detail = '';
        try { detail = (await resp.json()).error || ''; } catch (_) {}
        setNameStatus(detail || ('Naming failed (HTTP ' + resp.status + ').'), true);
        return;
      }
      var data = await resp.json();
      var names = data.names || {};
      Object.keys(names).forEach(function (k) { state.wagonNames[k] = names[k]; });

      await attachWagonNames();
      var named = 0;
      for (var i = 0; i < comps.length; i++) if (comps[i].name) named++;

      var tail = overflow
        ? ' The ' + overflow + ' smallest went unasked — name them by raising the threshold.'
        : '';

      /* A rate limit outranks the budget message: it clears in about a minute,
         and the names already generated are cached, so pressing again picks up
         exactly where this stopped. Telling someone to come back tomorrow when
         they could press again shortly is the worse of the two errors.
         "Every model" rather than "the model", because the endpoint only
         reports a wait once it has fallen through its whole ladder of them. */
      if (data.retryAfter) {
        setNameStatus(named + ' of ' + comps.length + ' named — every model is rate-limited. ' +
          'Press again in about ' + Math.ceil(data.retryAfter) + 's to name the rest.');
      /* `capped` is the one thing the page cannot work out for itself, and the
         one worth saying plainly: the missing names are a budget, not a bug,
         and they come back tomorrow. */
      } else if (data.capped) {
        setNameStatus(named + ' of ' + comps.length +
          ' named — the shared daily limit is spent. The rest keep their numbers.' + tail);
      } else if (!named) {
        /* Nothing named, nothing capped: the endpoint is up but has no key
           behind it. Saying "0 of 9 named" would read as a failure the user
           could retry, and it is not one. */
        setNameStatus('Naming is not configured on this deployment.', true);
      } else if (data.unnamed) {
        setNameStatus(named + ' of ' + comps.length + ' named.' + tail);
      } else {
        setNameStatus('Named ' + named + ' wagon' + (named === 1 ? '' : 's') +
          (data.generated ? '' : ' — all from cache') + '.' + tail);
      }
    } catch (err) {
      setNameStatus('Naming is unavailable right now.', true);
    } finally {
      state.wagonNaming = false;
      if (btn) btn.disabled = false;
      renderWagonPanel();
    }
  }

  // Pre-resolved ramp hexes — canvas can't resolve CSS var() strings.
  var ORE_HEX = [
    '#2b2620', '#45371c', '#5d4a1a', '#785f16',
    '#94760f', '#b18f08', '#d0a504', '#f5b301'
  ];

  /** Map cosine value to ore ramp hex. Normalized by [minOff, maxOff]
   *  so the weakest correlation gets the dimmest yellowish step
   *  and the strongest gets the brightest. */
  function wagonColor(val, minOff, maxOff) {
    var span = maxOff - minOff;
    if (span <= 0.001) return ORE_HEX[3];
    var norm = (val - minOff) / span;   // minOff→0, maxOff→1
    if (norm < 0) norm = 0; if (norm > 1) norm = 1;
    var idx = 3 + Math.round(norm * 4);
    if (idx > 7) idx = 7;
    return ORE_HEX[idx];
  }

  function drawWagonMap(canvas, S, order, stones, components, readoutFn) {
    var N = order.length;
    var cellSize = Math.max(3, Math.floor(240 / N));
    var width = N * cellSize;
    var height = N * cellSize;

    canvas.width = width;
    canvas.height = height;
    canvas.style.width = width + 'px';
    canvas.style.height = height + 'px';

    var ctx = canvas.getContext('2d');
    ctx.fillStyle = getComputedStyle(canvas).getPropertyValue('--rock').trim() || '#21262e';
    ctx.fillRect(0, 0, width, height);

    // Find min/max off-diagonal — skip the 1.0 diagonal entries
    var minOff = Infinity, maxOff = 0;
    for (var oi = 0; oi < N; oi++) {
      for (var oj = oi + 1; oj < N; oj++) {
        var v = S[order[oi]][order[oj]];
        if (v < minOff) minOff = v;
        if (v > maxOff) maxOff = v;
      }
    }
    if (!isFinite(minOff)) minOff = 0;

    // Draw upper triangle in clustered order
    for (var oi = 0; oi < N; oi++) {
      for (var oj = oi + 1; oj < N; oj++) {
        var i = order[oi];
        var j = order[oj];
        var val = S[i][j];
        ctx.fillStyle = wagonColor(val, minOff, maxOff);
        ctx.fillRect(oi * cellSize, oj * cellSize, cellSize, cellSize);
      }
    }

    // Diagonal — same as background so it disappears
    ctx.fillStyle = getComputedStyle(canvas).getPropertyValue('--rock').trim() || '#21262e';
    for (var d = 0; d < N; d++) {
      ctx.fillRect(d * cellSize, d * cellSize, cellSize, cellSize);
    }

    // Mouse tracking. Hover previews; a click pins the readout so its two
    // links can actually be clicked (hover-only readouts vanish on the way there).
    var pinned = null;   // {row, col} or null

    function cellAt(e) {
      var rect = canvas.getBoundingClientRect();
      var col = Math.floor((e.clientX - rect.left) / cellSize);
      var row = Math.floor((e.clientY - rect.top) / cellSize);
      if (col < 0 || col >= N || row < 0 || row >= N) return null;
      return { row: row, col: col };
    }

    function emit(cell, isPinned) {
      if (!readoutFn) return;
      if (!cell) { readoutFn('', '', false); return; }
      var si = order[cell.row];
      var sj = order[cell.col];
      var val = cell.row === cell.col ? 1.0 : S[si][sj];
      var same = false;
      for (var c = 0; c < components.length; c++) {
        var members = new Set(components[c].indices);
        if (members.has(si) && members.has(sj)) { same = true; break; }
      }
      readoutFn(
        '<a href="' + stones[si].abs_url + '" target="_blank" rel="noopener">' +
          escapeHtml(stones[si].title) + '</a> — ' +
        '<a href="' + stones[sj].abs_url + '" target="_blank" rel="noopener">' +
          escapeHtml(stones[sj].title) + '</a>',
        val.toFixed(2) + (same ? ' · same wagon' : '') +
          (isPinned ? '  ·  <span class="wagon-pin-hint">pinned — click cell again to release</span>'
                    : '  ·  <span class="wagon-pin-hint">click to pin</span>'),
        !!isPinned
      );
    }

    canvas.onmousemove = function (e) {
      if (pinned) return;              // locked until the cell is clicked again
      emit(cellAt(e), false);
    };
    canvas.onmouseleave = function () {
      if (!pinned) emit(null, false);
    };
    canvas.onclick = function (e) {
      var cell = cellAt(e);
      if (!cell) return;
      if (pinned && pinned.row === cell.row && pinned.col === cell.col) {
        pinned = null;
        emit(cell, false);
      } else {
        pinned = cell;
        emit(cell, true);
      }
    };
    canvas.style.cursor = 'pointer';
  }

  // ── Wagon graph ──────────────────────────────────────────────────
  // The coupling map is an adjacency matrix, so it is also a graph: one node
  // per stone, an edge wherever cosine ≥ WAGON_THRESH. Same clustering,
  // drawn as a force-directed layout with one colour per wagon.

  // One hue per wagon, cycled if there are more wagons than colours.
  var WAGON_COLORS = [
    '#f5b301', '#5fb3a1', '#c96f4a', '#8f7fd4',
    '#7fa650', '#d98cb3', '#4f9ad6', '#c9a227',
    '#a8705a', '#6fbf73'
  ];
  var LONE_COLOR = '#6c6355';   // stones that joined no wagon

  /** [N] array of cluster ids, -1 for stones outside every wagon. */
  function clusterIds(n, components) {
    var cid = new Array(n).fill(-1);
    for (var c = 0; c < components.length; c++) {
      var members = components[c].indices;
      for (var m = 0; m < members.length; m++) cid[members[m]] = c;
    }
    return cid;
  }

  /**
   * Force-directed wagon graph on a canvas. Nodes are draggable, the view
   * pans and zooms, hover previews and click pins the readout.
   * Returns a handle with .stop() — call it when the canvas goes away.
   */
  function drawWagonGraph(canvas, S, stones, components, readoutFn, opts) {
    opts = opts || {};
    var N = stones.length;
    var W = opts.width || 640;
    var H = opts.height || 420;
    var THRESH = opts.thresh === undefined ? WAGON_THRESH : opts.thresh;
    var dpr = window.devicePixelRatio || 1;

    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    canvas.style.width = W + 'px';
    canvas.style.height = H + 'px';
    var ctx = canvas.getContext('2d');

    var cid = clusterIds(N, components);

    // Edges + degrees
    var edges = [];
    var deg = new Array(N).fill(0);
    var nbrs = new Array(N);
    for (var i = 0; i < N; i++) nbrs[i] = [];
    for (i = 0; i < N; i++) {
      for (var j = i + 1; j < N; j++) {
        var w = S[i][j];
        if (w >= THRESH) {
          edges.push({ a: i, b: j, w: w });
          deg[i]++; deg[j]++;
          nbrs[i].push(j); nbrs[j].push(i);
        }
      }
    }

    // Seed positions: each wagon on its own arc, lone stones on an outer ring.
    // A same-size ring left a fifteen-stone wagon squeezed into the same
    // angular slice as a three-stone one, and its own internal repulsion —
    // summed over fourteen neighbors — easily outran the anchor's pull and
    // bled it into whatever sat next door. The anchor ring below is sized and
    // ordered from each wagon's own footprint, and a hard radius clamp in the
    // tick loop backs it up so no wagon can drift past its own slice no
    // matter how its internal forces balance.
    var nodes = new Array(N);
    var nComp = components.length;
    var compSize = new Array(nComp);
    for (var cs = 0; cs < nComp; cs++) compSize[cs] = components[cs].indices.length;
    function wagonFootprint(sz) { return 34 + 24 * Math.sqrt(sz); }
    var clusterCap = new Array(nComp);
    for (var cc = 0; cc < nComp; cc++) clusterCap[cc] = wagonFootprint(compSize[cc]) * 1.15;

    // Largest wagons first, then alternate to the smallest and back — spreads
    // the big wagons apart around the ring instead of leaving them adjacent.
    var bySize = [];
    for (var oi = 0; oi < nComp; oi++) bySize.push(oi);
    bySize.sort(function (a, b) { return compSize[b] - compSize[a]; });
    var ring = new Array(nComp);
    var lo = 0, hi = nComp - 1, pos = 0, front = true;
    while (lo <= hi) {
      ring[pos++] = front ? bySize[lo++] : bySize[hi--];
      front = !front;
    }
    var slotOf = new Array(nComp);
    for (var s = 0; s < nComp; s++) slotOf[ring[s]] = s;

    // Anchor radius: big enough that the worst adjacent pair of clamp radii
    // (by ring order, not by index) still clears with a pad between them.
    var maxAdjSum = 0;
    for (var a1 = 0; a1 < nComp; a1++) {
      var pairSum = clusterCap[ring[a1]] + clusterCap[ring[(a1 + 1) % nComp]];
      if (pairSum > maxAdjSum) maxAdjSum = pairSum;
    }
    var ANCHOR_R = nComp > 1
      ? Math.max(200, (maxAdjSum + 40) / (2 * Math.sin(Math.PI / nComp)))
      : 0;
    var maxCap = 0;
    for (var mc = 0; mc < nComp; mc++) if (clusterCap[mc] > maxCap) maxCap = clusterCap[mc];
    var LONE_R = Math.max(200, ANCHOR_R + maxCap + 70);

    var clusterAnchor = new Array(nComp);
    for (var ci = 0; ci < nComp; ci++) {
      var cbase = (slotOf[ci] / Math.max(1, nComp)) * Math.PI * 2;
      clusterAnchor[ci] = { x: Math.cos(cbase) * ANCHOR_R, y: Math.sin(cbase) * ANCHOR_R };
    }
    // Hub marker position: the wagon's live centroid, recomputed every tick
    // in the simulation loop below. Anchor gravity keeps a wagon's stones
    // near clusterAnchor, but cross-wagon repulsion skews the actual blob
    // off that point — tracking the centroid keeps the diamond marker inside
    // the cloud of dots it names instead of pinned to one edge of it.
    var hubPos = new Array(nComp);
    var hubSumX = new Array(nComp), hubSumY = new Array(nComp), hubSumN = new Array(nComp);
    for (var hp = 0; hp < nComp; hp++) hubPos[hp] = { x: clusterAnchor[hp].x, y: clusterAnchor[hp].y };

    // A wagon's stones are PLACED, not relaxed into position.
    //
    // Every attempt to get a round blob out of the force balance failed, and
    // the reason is structural: a wagon is a near-complete graph whose spring
    // lengths encode the cosines between its stones, so the layout faithfully
    // reproduces whatever geometry those cosines have. A tight topical cluster
    // sits along a gradient in embedding space — one dominant direction — so
    // the honest 2D answer for it really is close to a line, and no amount of
    // reweighting the forces argues with that. Meanwhile the intra-wagon
    // distances carry nothing a reader can use: membership is already the
    // whole message, and the exact spacing inside a wagon is noise.
    //
    // So each stone gets a fixed slot on a Vogel (sunflower) spiral around its
    // wagon's anchor — radius from sqrt(k/n), angle stepped by the golden
    // angle — which fills a disk evenly by construction. The slots are laid
    // over an annulus rather than a full disk, leaving a hole at the centre so
    // the wagon's diamond stays visible on top of its own stones.
    var GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));
    var wagonCount = {};
    var loneAngle = new Array(N);
    for (i = 0; i < N; i++) {
      var c = cid[i];
      var r, ang, ox, oy, tgx = 0, tgy = 0;
      if (c >= 0) {
        wagonCount[c] = (wagonCount[c] || 0) + 1;
        var k = wagonCount[c];
        var n2 = Math.max(1, compSize[c]);
        // Jitter keeps the spiral from reading as a manufactured pattern
        // without letting any stone drift far enough to reopen a void.
        ang = k * GOLDEN_ANGLE + (Math.random() - 0.5) * 0.35;
        // Uniform over the annulus [rHole, rOuter]: equal area per stone.
        var rOuter = clusterCap[c] * 0.82;
        // 14 ≈ HUB_R * 2.8, spelled out because HUB_R is declared further down.
        var rHole = Math.min(14, rOuter * 0.45);
        r = Math.sqrt(rHole * rHole
          + (rOuter * rOuter - rHole * rHole) * ((k - 0.5) / n2))
          * (0.94 + Math.random() * 0.12);
        tgx = Math.cos(ang) * r; tgy = Math.sin(ang) * r;
        ox = clusterAnchor[c].x; oy = clusterAnchor[c].y;
      } else {
        ang = Math.random() * Math.PI * 2;
        loneAngle[i] = ang;
        r = LONE_R + Math.random() * 90;
        ox = 0; oy = 0;
      }
      nodes[i] = {
        i: i,
        x: ox + Math.cos(ang) * r,
        y: oy + Math.sin(ang) * r,
        tx: tgx,
        ty: tgy,
        vx: 0, vy: 0,
        r: 2.5 + Math.min(3.5, Math.sqrt(deg[i]) * 0.7)
      };
    }

    // ── Simulation ──
    var alpha = 1.0;
    var raf = null;
    var stopped = false;

    function tick() {
      if (alpha < 0.004) return false;
      var REP = 3200;
      var K = 0.045;

      // Repulsion — O(N²), fine for a day's haul (a few hundred stones).
      // Only pairs with a loose stone in them matter now: two clustered stones
      // are both pinned to slots, so a force between them would be discarded.
      for (var a = 0; a < N; a++) {
        var na = nodes[a];
        if (cid[a] >= 0) continue;              // clustered: takes no forces
        for (var b = 0; b < N; b++) {
          if (b === a) continue;
          var nb = nodes[b];
          var dx = na.x - nb.x, dy = na.y - nb.y;
          var d2 = dx * dx + dy * dy;
          if (d2 < 0.01) { dx = Math.random() - 0.5; dy = Math.random() - 0.5; d2 = 0.01; }
          if (d2 > 160000) continue;            // ignore far pairs
          var f = REP / d2;
          if (cid[b] >= 0) f *= 2.8;            // keep loose stones off the wagons
          // Cap any single pair's force. Without this, a dense knot's summed
          // repulsion threw nodes across the canvas each frame — visible as
          // jiggle that took many seconds to damp out instead of settling.
          if (f > 260) f = 260;
          var d = Math.sqrt(d2);
          na.vx += (dx / d) * f; na.vy += (dy / d) * f;
        }
      }

      // Springs — stronger, shorter for higher cosine. These now only act on
      // edges with a loose stone at one end: an edge inside a wagon joins two
      // pinned stones, and it was exactly those springs, reconstructing the
      // cosine geometry of a topical cluster, that drew each wagon as a line.
      for (var e = 0; e < edges.length; e++) {
        var ed = edges[e];
        if (cid[ed.a] >= 0 && cid[ed.b] >= 0) continue;
        var p = nodes[ed.a], q = nodes[ed.b];
        var t = (ed.w - THRESH) / Math.max(0.001, 1 - THRESH);
        var L = 92 - 46 * t;
        var ddx = q.x - p.x, ddy = q.y - p.y;
        var dd = Math.sqrt(ddx * ddx + ddy * ddy) || 0.01;
        var force = (dd - L) * K * (0.4 + t);
        var fx = (ddx / dd) * force, fy = (ddy / dd) * force;
        if (cid[ed.a] < 0) { p.vx += fx; p.vy += fy; }
        if (cid[ed.b] < 0) { q.vx -= fx; q.vy -= fy; }
      }

      // Gravity, for the loose stones only — the clustered ones are carried to
      // their slots by the integrator below.
      for (var g = 0; g < N; g++) {
        var ndg = nodes[g];
        var cg = cid[g];
        if (cg < 0) {
          // Lone stones keep their own seeded angle and sit past every wagon's
          // clamp radius — pulling them toward the origin instead put them
          // inside the wagon ring, not outside it.
          var lx = Math.cos(loneAngle[g]) * LONE_R, ly = Math.sin(loneAngle[g]) * LONE_R;
          ndg.vx += (lx - ndg.x) * 0.01;
          ndg.vy += (ly - ndg.y) * 0.01;
        }
      }

      // Integrate, with a speed cap — uncapped, a dense wagon's summed
      // repulsion throws nodes across the canvas and the layout flickers
      // instead of relaxing.
      //
      // Clustered stones do not integrate at all: they ease straight to their
      // slot. Easing toward a fixed point cannot oscillate and cannot fold up
      // into a ring, so the wagon holds the disk the slots describe however
      // the forces happen to balance — and it settles without the jiggle a
      // dense wagon used to show. They still repel the loose stones around
      // them, they just no longer take forces themselves.
      var MAX_STEP = 14;
      for (var m = 0; m < N; m++) {
        var nd = nodes[m];
        if (nd === dragNode) { nd.vx = 0; nd.vy = 0; continue; }
        var mc = cid[m];
        if (mc >= 0) {
          var ma = clusterAnchor[mc];
          nd.x += (ma.x + nd.tx - nd.x) * 0.14;
          nd.y += (ma.y + nd.ty - nd.y) * 0.14;
          nd.vx = 0; nd.vy = 0;
          continue;
        }
        nd.vx *= 0.82; nd.vy *= 0.82;
        var sx = nd.vx * alpha, sy = nd.vy * alpha;
        var sp = Math.sqrt(sx * sx + sy * sy);
        if (sp > MAX_STEP) { sx = sx / sp * MAX_STEP; sy = sy / sp * MAX_STEP; }
        nd.x += sx;
        nd.y += sy;
      }

      // The containment clamp that used to live here is gone. It projected
      // onto a circle, so whatever it caught every tick got laid out along
      // that circle — and since repulsion pushed the stones straight at it,
      // it was drawing the arcs itself. Slots sit at 0.82 of the cap and
      // nothing pushes a clustered stone off its slot, so containment is now
      // a property of the placement rather than a correction applied after it.

      for (var hc0 = 0; hc0 < nComp; hc0++) { hubSumX[hc0] = 0; hubSumY[hc0] = 0; hubSumN[hc0] = 0; }
      for (var hi = 0; hi < N; hi++) {
        var hcid = cid[hi];
        if (hcid >= 0) { hubSumX[hcid] += nodes[hi].x; hubSumY[hcid] += nodes[hi].y; hubSumN[hcid]++; }
      }
      for (var hc1 = 0; hc1 < nComp; hc1++) {
        if (hubSumN[hc1] > 0) { hubPos[hc1].x = hubSumX[hc1] / hubSumN[hc1]; hubPos[hc1].y = hubSumY[hc1] / hubSumN[hc1]; }
      }

      alpha *= 0.985;
      return true;
    }

    // ── View transform ──
    var view = { k: 1, tx: W / 2, ty: H / 2 };
    function toScreen(n) { return { x: n.x * view.k + view.tx, y: n.y * view.k + view.ty }; }
    function toWorld(sx, sy) { return { x: (sx - view.tx) / view.k, y: (sy - view.ty) / view.k }; }

    /** Transform that would frame the whole layout right now. */
    function fitTarget() {
      var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (var i2 = 0; i2 < N; i2++) {
        if (nodes[i2].x < minX) minX = nodes[i2].x;
        if (nodes[i2].x > maxX) maxX = nodes[i2].x;
        if (nodes[i2].y < minY) minY = nodes[i2].y;
        if (nodes[i2].y > maxY) maxY = nodes[i2].y;
      }
      var pad = 34;
      var spanX = Math.max(1, maxX - minX), spanY = Math.max(1, maxY - minY);
      var k = Math.min((W - 2 * pad) / spanX, (H - 2 * pad) / spanY);
      if (k > 2) k = 2;
      return {
        k: k,
        tx: W / 2 - ((minX + maxX) / 2) * k,
        ty: H / 2 - ((minY + maxY) / 2) * k
      };
    }

    // The view tracks the layout while it relaxes — a one-shot fit snaps and
    // then lets the graph drift out of frame. Any manual pan/zoom stops it.
    var autoFit = true;
    function stepFit(ease) {
      if (!autoFit) return;
      var t = fitTarget();
      view.k += (t.k - view.k) * ease;
      view.tx += (t.tx - view.tx) * ease;
      view.ty += (t.ty - view.ty) * ease;
    }
    function snapFit() {
      var t = fitTarget();
      view.k = t.k; view.tx = t.tx; view.ty = t.ty;
    }

    // ── Interaction state ──
    var hoverNode = null;
    var hoverAnchor = null;   // index into components — wagon hub under the cursor
    var HUB_R = 5;
    var pinnedNode = null;
    var dragNode = null;
    var panning = null;

    // Assay overlay — set once stage 3 has graded the stones. The layout never
    // changes with it: wagons come from the stones themselves, grades come from
    // the touchstones, and you want to see one against the other.
    var grades = null;      // Float32Array [N] or null
    var rank = null;        // [N] position in the grade order, 0 = best
    var payDirt = null;     // Set of indices in the pay-dirt cut

    function nodeColor(idx) {
      return cid[idx] >= 0 ? WAGON_COLORS[cid[idx] % WAGON_COLORS.length] : LONE_COLOR;
    }

    function draw() {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, W, H);
      ctx.fillStyle = getComputedStyle(canvas).getPropertyValue('--rock').trim() || '#21262e';
      ctx.fillRect(0, 0, W, H);

      var focus = pinnedNode !== null ? pinnedNode : hoverNode;
      // With a node pinned, hovering one of its own wagon-mates compares
      // against the pin. Unconnected stones don't react — the pin only
      // reads out against stones it actually shares a wagon with.
      var compareNode = (pinnedNode !== null && hoverNode !== null && hoverNode !== pinnedNode
        && nbrs[pinnedNode].indexOf(hoverNode) !== -1)
        ? hoverNode : null;
      var lit = null;
      if (focus !== null) {
        lit = new Set(nbrs[focus]);
        lit.add(focus);
        if (compareNode !== null) lit.add(compareNode);
      } else if (hoverAnchor !== null) {
        lit = new Set(components[hoverAnchor].indices);
      }
      var anyFocus = focus !== null || hoverAnchor !== null;

      // Edges
      for (var e = 0; e < edges.length; e++) {
        var ed = edges[e];
        var p = toScreen(nodes[ed.a]), q = toScreen(nodes[ed.b]);
        var touched = focus !== null && (ed.a === focus || ed.b === focus);
        var t = (ed.w - THRESH) / Math.max(0.001, 1 - THRESH);
        var alphaE = 0.12 + 0.5 * t;
        if (anyFocus) alphaE = touched ? 0.95 : alphaE * 0.25;
        ctx.globalAlpha = alphaE;
        ctx.strokeStyle = cid[ed.a] >= 0 && cid[ed.a] === cid[ed.b]
          ? nodeColor(ed.a) : '#7c7364';
        ctx.lineWidth = touched ? 1.6 : 0.8;
        ctx.beginPath();
        ctx.moveTo(p.x, p.y);
        ctx.lineTo(q.x, q.y);
        ctx.stroke();
      }

      // Compare line: pin ↔ hovered wagon-mate.
      if (compareNode !== null) {
        var cp = toScreen(nodes[pinnedNode]), cq = toScreen(nodes[compareNode]);
        ctx.globalAlpha = 0.9;
        ctx.strokeStyle = '#f2ede3';
        ctx.lineWidth = 1.8;
        ctx.setLineDash([5, 4]);
        ctx.beginPath();
        ctx.moveTo(cp.x, cp.y);
        ctx.lineTo(cq.x, cq.y);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      // Nodes. Radius follows the zoom a little, so a tight wagon stays a
      // cloud of dots when zoomed out instead of one solid blob.
      var rScale = Math.min(1.3, Math.max(0.5, view.k));

      // Wagon hubs: one small marker at each wagon's anchor point, hoverable
      // to name the group and light up every stone it holds.
      for (var ci3 = 0; ci3 < nComp; ci3++) {
        var hs = toScreen(hubPos[ci3]);
        var isHubFocus = hoverAnchor === ci3;
        if (isHubFocus) {
          for (var hm = 0; hm < components[ci3].indices.length; hm++) {
            var ms = toScreen(nodes[components[ci3].indices[hm]]);
            ctx.globalAlpha = 0.55;
            ctx.strokeStyle = '#f2ede3';
            ctx.lineWidth = 1;
            ctx.setLineDash([2, 3]);
            ctx.beginPath();
            ctx.moveTo(hs.x, hs.y);
            ctx.lineTo(ms.x, ms.y);
            ctx.stroke();
          }
          ctx.setLineDash([]);
        }
        ctx.globalAlpha = anyFocus && !isHubFocus ? 0.25 : 1;
        // Hub size is fixed in SCREEN pixels, not scaled with the zoom: a
        // wagon marker that shrank with its stones vanished into the cloud
        // exactly when you needed it, on a zoomed-out AI-sized graph.
        var hr = isHubFocus ? HUB_R * 1.5 : HUB_R;
        ctx.save();
        ctx.translate(hs.x, hs.y);
        ctx.rotate(Math.PI / 4);
        // Dark envelope first, then a pale rim, so the diamond reads against
        // both the stone cloud and the edge haze behind it.
        ctx.fillStyle = '#12151a';
        ctx.fillRect(-hr - 2, -hr - 2, (hr + 2) * 2, (hr + 2) * 2);
        ctx.fillStyle = WAGON_COLORS[ci3 % WAGON_COLORS.length];
        ctx.fillRect(-hr, -hr, hr * 2, hr * 2);
        ctx.strokeStyle = '#f2ede3';
        ctx.lineWidth = isHubFocus ? 1.6 : 1.1;
        ctx.strokeRect(-hr - 1, -hr - 1, (hr + 1) * 2, (hr + 1) * 2);
        ctx.restore();
      }
      ctx.globalAlpha = 1;

      for (var n = 0; n < N; n++) {
        var s = toScreen(nodes[n]);
        var dim = anyFocus && !lit.has(n);
        ctx.globalAlpha = dim ? 0.18 : 1;
        ctx.fillStyle = nodeColor(n);
        ctx.beginPath();
        var rr = nodes[n].r * rScale * (n === focus ? 1.8 : 1);
        ctx.arc(s.x, s.y, rr, 0, Math.PI * 2);
        ctx.fill();
        if (payDirt && payDirt.has(n)) {
          // Pay dirt: gold ring, so the assay's picks are findable in the wagons
          ctx.globalAlpha = dim ? 0.35 : 1;
          ctx.strokeStyle = '#f5b301';
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.arc(s.x, s.y, rr + 3, 0, Math.PI * 2);
          ctx.stroke();
        }
        if (n === focus) {
          ctx.globalAlpha = 1;
          ctx.strokeStyle = '#f2ede3';
          ctx.lineWidth = 1.4;
          ctx.beginPath();
          ctx.arc(s.x, s.y, rr, 0, Math.PI * 2);
          ctx.stroke();
        }
      }
      ctx.globalAlpha = 1;
    }

    function loop() {
      if (stopped) return;
      var moving = tick();
      stepFit(0.12);
      draw();
      if (moving || dragNode !== null) raf = requestAnimationFrame(loop);
      else raf = null;
    }

    function wake(a) {
      if (a > alpha) alpha = a;
      if (raf === null && !stopped) raf = requestAnimationFrame(loop);
    }

    // ── Readout ── a tooltip naming the stone under the cursor. While it
    // trails the cursor its link can't be clicked, so a pinned stone parks
    // its tooltip on the node instead and lets the pointer reach the link.
    function tipHtml(idx) {
      var authors = (stones[idx].authors || []).join(', ');
      return '<div class="tt-title"><a href="' + stones[idx].abs_url +
        '" target="_blank" rel="noopener">' + escapeHtml(stones[idx].title) + '</a></div>' +
        /* Smaller than the title: who wrote it is the second question, and a
           twenty-author collaboration must not push the title off the node. */
        (authors ? '<div class="tt-authors">' + escapeHtml(authors) + '</div>' : '');
    }

    function emit(idx, isPinned, evt) {
      if (!readoutFn) return;
      if (idx === null) { readoutFn('', false, null); return; }
      readoutFn(tipHtml(idx), !!isPinned, evt);
    }

    /** Readout for a hovered wagon hub: its name and how many stones it holds. */
    function emitWagon(ci4, evt) {
      if (!readoutFn) return;
      var n = components[ci4].indices.length;
      readoutFn('<div class="tt-title">' + escapeHtml(wagonLabel(ci4)) + '</div>' +
        '<div class="tt-authors">' + n + ' stone' + (n === 1 ? '' : 's') + '</div>', false, evt);
    }

    /** Park the tooltip on the pinned node, clickable, wherever it has drifted. */
    function emitPinnedAnchor() {
      if (!readoutFn || pinnedNode === null) return;
      var rect = canvas.getBoundingClientRect();
      var s = toScreen(nodes[pinnedNode]);
      readoutFn(tipHtml(pinnedNode), true,
        { clientX: rect.left + s.x, clientY: rect.top + s.y });
    }

    // ── Mouse ──
    function pick(e) {
      var rect = canvas.getBoundingClientRect();
      var mx = e.clientX - rect.left, my = e.clientY - rect.top;
      var best = null, bestD = Infinity;
      var rScale = Math.min(1.3, Math.max(0.5, view.k));
      for (var n = 0; n < N; n++) {
        var s = toScreen(nodes[n]);
        var dx = s.x - mx, dy = s.y - my;
        var d = dx * dx + dy * dy;
        var hitR = nodes[n].r * rScale + 5;
        var hit = hitR * hitR;
        if (d < hit && d < bestD) { bestD = d; best = n; }
      }
      var bestAnchor = null, bestAnchorD = Infinity;
      for (var ci5 = 0; ci5 < nComp; ci5++) {
        var hs = toScreen(hubPos[ci5]);
        var hdx = hs.x - mx, hdy = hs.y - my;
        var hd = hdx * hdx + hdy * hdy;
        var hHit = (HUB_R + 6) * (HUB_R + 6);
        if (hd < hHit && hd < bestAnchorD) { bestAnchorD = hd; bestAnchor = ci5; }
      }
      var node = null, anchor = null;
      if (best !== null && (bestAnchor === null || bestD <= bestAnchorD)) node = best;
      else if (bestAnchor !== null) anchor = bestAnchor;
      return { node: node, anchor: anchor, mx: mx, my: my };
    }

    canvas.onmousedown = function (e) {
      var p = pick(e);
      if (p.node !== null) {
        dragNode = nodes[p.node];
        dragNode.moved = false;
      } else {
        panning = { x: p.mx, y: p.my, tx: view.tx, ty: view.ty };
        autoFit = false;          // hands on the view: stop chasing the layout
      }
      wake(0.3);
    };

    canvas.onmousemove = function (e) {
      var rect = canvas.getBoundingClientRect();
      var mx = e.clientX - rect.left, my = e.clientY - rect.top;
      if (dragNode) {
        var wpt = toWorld(mx, my);
        dragNode.x = wpt.x; dragNode.y = wpt.y;
        dragNode.moved = true;
        wake(0.35);
        return;
      }
      if (panning) {
        view.tx = panning.tx + (mx - panning.x);
        view.ty = panning.ty + (my - panning.y);
        draw();
        return;
      }
      var p = pick(e);
      canvas.style.cursor = (p.node !== null || p.anchor !== null) ? 'pointer' : 'grab';
      if (p.node !== hoverNode || p.anchor !== hoverAnchor) {
        hoverNode = p.node;
        hoverAnchor = p.anchor;
        if (hoverAnchor !== null) emitWagon(hoverAnchor, e);
        // Off every node with something pinned: hand the tooltip back to the
        // pin, parked and clickable, so the pointer can walk over to its link.
        else if (hoverNode === null && pinnedNode !== null) emitPinnedAnchor();
        else if (hoverNode !== null && hoverNode === pinnedNode) emitPinnedAnchor();
        else emit(hoverNode, false, e);
        draw();
      } else if (hoverAnchor !== null) {
        readoutFn(null, false, e);   // reposition only
      } else if (hoverNode !== null && hoverNode !== pinnedNode) {
        readoutFn(null, false, e);   // reposition only
      }
    };

    canvas.onmouseup = function (e) {
      if (dragNode && !dragNode.moved) {
        var idx = dragNode.i;
        if (pinnedNode === idx) { pinnedNode = null; emit(idx, false, e); }
        else { pinnedNode = idx; emitPinnedAnchor(); }
        draw();
      }
      dragNode = null;
      panning = null;
    };

    canvas.onmouseleave = function () {
      dragNode = null;
      panning = null;
      hoverNode = null;
      hoverAnchor = null;
      // A pinned tooltip has to survive the cursor leaving the canvas — that
      // is exactly the trip the pointer makes to reach its link.
      if (pinnedNode !== null) emitPinnedAnchor();
      else emit(null, false, null);
      draw();
    };

    canvas.onwheel = function (e) {
      e.preventDefault();
      autoFit = false;
      var rect = canvas.getBoundingClientRect();
      var mx = e.clientX - rect.left, my = e.clientY - rect.top;
      var before = toWorld(mx, my);
      var factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
      view.k = Math.max(0.02, Math.min(6, view.k * factor));
      var after = toWorld(mx, my);
      view.tx += (after.x - before.x) * view.k;
      view.ty += (after.y - before.y) * view.k;
      draw();
    };

    canvas.style.cursor = 'grab';

    // Warm up before the first paint. The opening frames are the ones where
    // wagons are still tearing themselves apart; showing them reads as flicker,
    // so run them silently and start the animation from a rough shape.
    var WARMUP = 90;
    for (var wu = 0; wu < WARMUP; wu++) {
      if (!tick()) break;
    }
    snapFit();
    draw();
    raf = requestAnimationFrame(loop);

    return {
      stop: function () {
        stopped = true;
        if (raf !== null) cancelAnimationFrame(raf);
        raf = null;
        canvas.onmousedown = canvas.onmousemove = canvas.onmouseup = null;
        canvas.onmouseleave = canvas.onwheel = null;
        pinnedNode = null;
        hoverNode = null;
        hoverAnchor = null;
        emit(null, false, null);
      },
      reheat: function () { autoFit = true; wake(1); },
      /** Drop the pin without touching the tooltip — the caller owns that. */
      unpin: function () {
        if (stopped) return;
        pinnedNode = null;
        draw();
      },
      /** Overlay the assay: gold rings on the pay-dirt cut, grades in the
       *  readout. Redraw only — the layout is left alone. */
      setAssay: function (g, order, topN) {
        if (!g || !order) { grades = null; rank = null; payDirt = null; }
        else {
          grades = g;
          rank = new Array(N);
          for (var o = 0; o < order.length; o++) rank[order[o]] = o;
          payDirt = new Set(order.slice(0, topN));
        }
        draw();
        var focus = pinnedNode !== null ? pinnedNode : hoverNode;
        if (focus !== null) emit(focus, pinnedNode !== null, null);
      }
    };
  }

  /** Wire a readout element to drawWagonMap's readoutFn contract. */
  function wagonReadoutSink(elId) {
    return function (full, detail, isPinned) {
      var el = byId(elId);
      el.innerHTML = full ? full + '  ·  ' + detail : '';
      el.classList.toggle('pinned', !!isPinned);
    };
  }

  /** Floating-tooltip sink for the wagon graph: (html, isPinned, evt).
   *  html === null repositions the open tooltip without rebuilding it. */
  function wagonTooltipSink() {
    var tip = byId('wagon-tooltip');
    return function (html, isPinned, evt) {
      if (html === null) {
        if (tip.style.display === 'block' && evt) positionTooltip(evt, tip);
        return;
      }
      if (!html) { tip.style.display = 'none'; tip.classList.remove('pinned'); return; }
      tip.innerHTML = html;
      // Only a pinned tooltip takes the pointer: a trailing one would sit
      // between the cursor and the canvas and swallow the next hover.
      tip.classList.toggle('pinned', !!isPinned);
      tip.style.display = 'block';
      if (evt) positionTooltip(evt, tip);
    };
  }

  /** Current matrix order, honouring the Clustered toggle. */
  function currentWagonOrder() {
    return byId('wagon-sort-toggle').checked
      ? state.wagonOrder
      : state.stones.map(function (_, i) { return i; });
  }

  var WAGON_GRAPH_HINT = 'drag a stone to move it · drag the rock to pan · ' +
    'scroll to zoom · click to pin, then hover its wagon-mates to compare';

  /** Wagon count and how many stones fell outside every wagon. Kept short —
   *  it shares the header row with the view switch and the threshold. */
  function updateWagonStats() {
    var comps = state.wagonComponents || [];
    var inWagon = 0;
    for (var c = 0; c < comps.length; c++) inWagon += comps[c].indices.length;
    var lone = state.stones.length - inWagon;
    byId('wagon-stats').innerHTML = comps.length
      ? '<strong>' + comps.length + '</strong> wagons · <strong>' + lone + '</strong> lone'
      : 'no wagons · <strong>' + state.stones.length + '</strong> lone';
  }

  /** Push the current grades onto any live wagon graph. No-op before stage 3. */
  function applyWagonAssay() {
    var topN = state.blend.paydirt_n;
    var hint = byId('wagon-graph-hint');
    if (hint) {
      hint.innerHTML = WAGON_GRAPH_HINT +
        (state.grades ? ' · <span class="wagon-paydirt-tag">gold ring</span> = pay dirt' : '');
    }
    var graphs = [state.wagonGraph, state.wagonModalGraph];
    for (var i = 0; i < graphs.length; i++) {
      if (!graphs[i]) continue;
      graphs[i].setAssay(state.grades, state.order, topN);
    }
    // The tables carry a Grade column that only exists once stage 3 has run.
    if (state.wagonView === 'table' && state.wagonMap) renderWagonTables();
  }

  /**
   * Table view: one table per wagon, plus a closing table of the lone stones.
   * Within a wagon, stones are ordered by centrality — the stone most like the
   * rest of its wagon first, so the head of each table reads as its subject.
   */
  function renderWagonTables() {
    var wrap = byId('wagon-table-wrap');
    var stones = state.stones;
    var S = state.wagonMap;
    var comps = state.wagonComponents || [];
    var colors = WAGON_COLORS;

    var inWagon = new Set();
    var html = '';

    for (var c = 0; c < comps.length; c++) {
      var members = comps[c].indices.slice();
      for (var m = 0; m < members.length; m++) inWagon.add(members[m]);

      // Centrality: mean similarity to the rest of the wagon.
      var central = {};
      for (var a = 0; a < members.length; a++) {
        var sum = 0;
        for (var b = 0; b < members.length; b++) {
          if (a !== b) sum += S[members[a]][members[b]];
        }
        central[members[a]] = members.length > 1 ? sum / (members.length - 1) : 1;
      }
      members.sort(function (x, y) { return central[y] - central[x]; });

      html += '<div class="wagon-table-block" id="wagon-block-' + c + '">' +
        '<div class="wagon-table-head">' +
          '<span class="wagon-swatch" style="background:' + colors[c % colors.length] + '"></span>' +
          '<span class="wagon-table-name">' + escapeHtml(wagonLabel(c)) + '</span>' +
          '<span class="wagon-table-count">' + members.length + ' stones</span>' +
          (comps[c].gloss
            ? '<span class="wagon-table-gloss">' + escapeHtml(comps[c].gloss) + '</span>'
            : '') +
        '</div>' +
        wagonTableRows(members, central);
      html += '</div>';
    }

    var lone = [];
    for (var i = 0; i < stones.length; i++) if (!inWagon.has(i)) lone.push(i);
    if (lone.length) {
      html += '<div class="wagon-table-block" id="wagon-block-lone">' +
        '<div class="wagon-table-head">' +
          '<span class="wagon-swatch" style="background:' + LONE_COLOR + '"></span>' +
          '<span class="wagon-table-name">Lone stones</span>' +
          '<span class="wagon-table-count">' + lone.length + ' stones</span>' +
        '</div>' +
        wagonTableRows(lone, null);
      html += '</div>';
    }

    wrap.innerHTML = html || '<p class="hint">No stones to show.</p>';
  }

  /** Rows for one wagon table. `central` null means the lone-stone table. */
  function wagonTableRows(members, central) {
    var stones = state.stones;
    var grades = state.grades;
    /* No arXiv-ID column: the title is the link to the abstract page, so the
       id was a second copy of the same click eating the width the title and
       the authors want. */
    var out = '<table class="wagon-table"><thead><tr>' +
      '<th>Title</th><th>Authors</th><th>Category</th>' +
      (central ? '<th>Centrality</th>' : '') +
      (grades ? '<th>Grade</th>' : '') +
      '</tr></thead><tbody>';
    for (var i = 0; i < members.length; i++) {
      var si = members[i];
      var st = stones[si];
      var authors = shortAuthors(st.authors);
      var authorsFull = (st.authors || []).map(unTex).join(', ');
      out += '<tr>' +
        /* One line, clipped, with the whole title in the native tooltip: a
           wrapped title makes rows of different heights and the table stops
           being scannable, which is the only thing it is for. */
        '<td class="wagon-td-title-cell"><a class="wagon-td-title" href="' + st.abs_url +
          '" target="_blank" rel="noopener" title="' + escapeHtml(st.title) + '">' +
          escapeHtml(st.title) + '</a></td>' +
        /* The scroller has to be a div: a td is a table-cell box and ignores
           overflow, so the names used to spill over the next column. */
        '<td class="wagon-td-authors" title="' + escapeHtml(authorsFull) + '">' +
          '<div class="wagon-authors-scroll">' + escapeHtml(authors) + '</div></td>' +
        '<td class="wagon-td-cat">' + escapeHtml(st.primary_category || '') + '</td>' +
        (central ? '<td class="num">' + central[si].toFixed(3) + '</td>' : '') +
        (grades ? '<td class="num">' + grades[si].toFixed(3) + '</td>' : '') +
        '</tr>';
    }
    return out + '</tbody></table>';
  }

  /* ── The train strip ───────────────────────────────────────────────
     One wagon per cluster, sitting above whichever view is selected. A
     wagon's width is its share of the haul — eight stones next to five
     draw 8:5 — so the shape of the night reads before a single table
     does, and dragging the threshold is watching wagons couple and split.
     Stones in no wagon ride the flatcar at the tail, which keeps the
     strip's full width equal to the whole haul. */

  /** Most common primary category among `members`, '' if none carry one. */
  function topCategory(members) {
    var stones = state.stones, counts = {}, best = '', bestN = 0;
    for (var i = 0; i < members.length; i++) {
      var cat = stones[members[i]].primary_category;
      if (!cat) continue;
      counts[cat] = (counts[cat] || 0) + 1;
      if (counts[cat] > bestN) { bestN = counts[cat]; best = cat; }
    }
    return best;
  }

  /** Tooltip body for one wagon. `central` null means the lone flatcar. */
  function wagonTipHtml(name, members, central, total, gloss) {
    var pct = total ? Math.round((members.length / total) * 100) : 0;
    var cat = topCategory(members);
    return '<div class="tt-title">' + escapeHtml(name) + '</div>' +
      '<div class="tt-row">' + members.length + ' stones · ' + pct + '% of the haul' +
        (cat ? ' · mostly ' + escapeHtml(cat) : '') + '</div>' +
      (gloss ? '<div class="tt-row tt-gloss">' + escapeHtml(gloss) + '</div>' : '') +
      (central ? '<div class="tt-row tt-central">' + escapeHtml(central) + '</div>' : '');
  }

  /**
   * Rebuild the strip from the current components. Cheap enough to run on
   * every slider input — it is a handful of divs, no canvas and no layout
   * of its own beyond flex.
   */
  function renderTrainStrip() {
    var strip = byId('train-strip');
    if (!strip) return;
    var comps = state.wagonComponents || [];
    var stones = state.stones || [];
    if (!stones.length) { strip.innerHTML = ''; return; }

    var inWagon = 0;
    for (var c = 0; c < comps.length; c++) inWagon += comps[c].indices.length;
    var lone = stones.length - inWagon;

    var html = '<span class="train-loco" aria-hidden="true"></span>';
    for (var w = 0; w < comps.length; w++) {
      var n = comps[w].indices.length;
      /* flex-grow carries the ratio and flex-basis is 0, so widths are the
         counts themselves rather than counts plus some content width. */
      html += '<button type="button" class="train-wagon" data-wagon="' + w + '"' +
        ' style="flex-grow:' + n + ';background:' +
        WAGON_COLORS[w % WAGON_COLORS.length] + '"' +
        /* aria-label, not title: the rich hover card already says all of this,
           and the native tooltip drew on top of it. */
        ' aria-label="' + escapeHtml(wagonLabel(w)) + ' — ' + n + ' stones">' +
        '<span class="train-wagon-n">' + n + '</span></button>';
    }
    if (lone) {
      html += '<button type="button" class="train-wagon is-lone" data-wagon="lone"' +
        ' style="flex-grow:' + lone + ';background:' + LONE_COLOR + '"' +
        ' aria-label="Lone stones — ' + lone + ' stones">' +
        '<span class="train-wagon-n">' + lone + '</span></button>';
    }
    strip.innerHTML = html;
  }

  /** Wagon under the pointer, or null. */
  function stripWagonAt(target) {
    return target && target.closest ? target.closest('.train-wagon') : null;
  }

  /* Hover reads the wagon out into its own floating tooltip — the graph's
     tooltip is tied up in that view's pin state, so the strip keeps a
     separate one and never fights it. */
  function wireTrainStrip() {
    var strip = byId('train-strip');
    var tip = byId('train-strip-tip');
    if (!strip || !tip) return;

    function hide() { tip.style.display = 'none'; }

    strip.addEventListener('mousemove', function (e) {
      var el = stripWagonAt(e.target);
      if (!el) { hide(); return; }
      var key = el.getAttribute('data-wagon');
      var comps = state.wagonComponents || [];
      var members, name, central, gloss = '';
      if (key === 'lone') {
        var inWagon = new Set();
        for (var c = 0; c < comps.length; c++) {
          for (var m = 0; m < comps[c].indices.length; m++) inWagon.add(comps[c].indices[m]);
        }
        members = [];
        for (var i = 0; i < state.stones.length; i++) if (!inWagon.has(i)) members.push(i);
        name = 'Lone stones';
        central = null;
      } else {
        var comp = comps[+key];
        if (!comp) { hide(); return; }
        members = comp.indices;
        name = wagonLabel(+key);
        central = comp.centralTitle;
        gloss = comp.gloss || '';
      }
      tip.innerHTML = wagonTipHtml(name, members, central, state.stones.length, gloss);
      tip.style.display = '';
      /* Clamp to the viewport so the last wagon's tooltip does not hang off
         the right edge of a narrow window. */
      var w = tip.offsetWidth || 260;
      var x = Math.min(e.clientX + 14, window.innerWidth - w - 8);
      tip.style.left = Math.max(8, x) + 'px';
      tip.style.top = (e.clientY + 16) + 'px';
    });
    strip.addEventListener('mouseleave', hide);

    /* A wagon is also a jump: click it and the table view opens on that
       wagon's own table. */
    strip.addEventListener('click', function (e) {
      var el = stripWagonAt(e.target);
      if (!el) return;
      hide();
      var key = el.getAttribute('data-wagon');
      if (state.wagonView !== 'table') {
        var btn = byId('wagon-view-switch').querySelector('.wagon-view-btn[data-view="table"]');
        if (btn) btn.click();
      }
      var block = byId('wagon-block-' + key);
      if (block && block.scrollIntoView) {
        block.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    });
  }

  /** Render the inline wagon panel in whichever view is selected. */
  function renderWagonPanel() {
    if (!state.wagonMap || !state.stones.length) return;
    var view = state.wagonView;
    var isGraph = view === 'graph';
    var isTable = view === 'table';
    var isMatrix = view === 'matrix';

    // The strip stands whichever view is showing: it is the overview the
    // three views are details of.
    renderTrainStrip();

    byId('wagon-matrix-wrap').style.display = isMatrix ? '' : 'none';
    byId('wagon-graph-wrap').style.display = isGraph ? '' : 'none';
    byId('wagon-table-wrap').style.display = isTable ? '' : 'none';
    byId('wagon-sort-label').style.display = isMatrix ? '' : 'none';
    // Nothing to blow up about a table — it already uses the full width.
    byId('wagon-expand-btn').style.display = isTable ? 'none' : '';
    // Only the matrix reads out into the bar below it: the graph has its own
    // floating tooltip and the table says everything on its face.
    byId('wagon-readout').style.display = isMatrix ? '' : 'none';
    byId('wagon-readout').innerHTML = '';
    byId('wagon-readout').classList.remove('pinned');
    releaseWagonPin();

    if (state.wagonGraph) { state.wagonGraph.stop(); state.wagonGraph = null; }

    if (isGraph) {
      var wrap = byId('wagon-graph-wrap');
      var w = Math.max(320, wrap.clientWidth || 640);
      state.wagonGraph = drawWagonGraph(
        byId('wagon-graph-canvas'), state.wagonMap, state.stones, state.wagonComponents,
        wagonTooltipSink(), { width: w, height: 420, thresh: state.wagonThresh });
      applyWagonAssay();
    } else if (isTable) {
      renderWagonTables();
    } else {
      drawWagonMap(byId('wagon-canvas'), state.wagonMap, currentWagonOrder(), state.stones,
        state.wagonComponents, wagonReadoutSink('wagon-readout'));
    }
  }

  /* ── The haul train ────────────────────────────────────────────────
     Stage 1's progress read-out is a pixel-art mine train instead of a bar.
     A bar says how far along the haul is; the train says that and two
     things a bar cannot — how big the night is (one cart per six papers, so
     a fat announcement pulls a longer train) and how much of it is worth
     carrying up (stones drop in as the abstracts come back, mostly dull
     rock, gold now and then).

     Drawn on an integer art grid so it is as blocky as the cave walls in
     the gutters: the canvas transform is set to `scale` art-pixels per CSS
     pixel and every rect below is in whole art pixels. */
  var TRAIN = {
    ART_H: 26,       // art rows: chimney smoke at the top, sleepers at the bottom
    RAIL_Y: 21,      // the row the wheels rest on
    ENG_W: 20,
    CART_W: 14,      // 12 of body + 2 of coupling gap
    CART_CAP: 6,     // stones per cart: 3 across, 2 deep
    MIN_CARTS: 3,
    SCROLL: 15,      // art px/s the track slides under a standing train
  };

  // Cave palette, pre-resolved — canvas can't read var().
  var TRAIN_C = {
    tie: '#2a3038', rail: '#4a525e',
    iron: '#39414d', ironLit: '#525c6a', ironDark: '#1b1f26',
    wheel: '#2b313a', hub: '#6d7682',
    glass: '#b98a08', lamp: '#f5b301',
    hold: '#15181d',                        // unlit cart interior
    rock: '#3f3a33', rockLit: '#5e564a',    // dull stone, warm against the iron
    gold: '#f5b301', goldLit: '#ffd45e',
  };

  /* Which stones came up gold. Hashed off the slot index rather than rolled,
     so a stone keeps its colour across sixty redraws a second. */
  function trainStoneGold(i) {
    return (((i + 1) * 2654435761) >>> 0) % 100 < 22;
  }

  /**
   * Mount the train on `canvas`. Returns a handle:
   *   .set(done, total)  — done abstracts of total; relays the train when
   *                        the total changes, then fills toward done/total
   *   .stop()            — cancel the animation frame; call when the wrap hides
   * Returns null where there is no canvas to draw on (the test DOM shim).
   */
  function startHaulTrain(canvas) {
    if (!canvas || typeof canvas.getContext !== 'function') return null;
    var ctx = canvas.getContext('2d');
    if (!ctx) return null;

    var dpr = window.devicePixelRatio || 1;
    var still = !!(window.matchMedia &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches);

    var scale = 3, artW = 0, carts = TRAIN.MIN_CARTS, capacity = carts * TRAIN.CART_CAP;
    var laidOutFor = -1; // the total the current train length was built for
    var target = 0;      // stones the haul has earned
    var shown = 0;       // stones drawn, chasing target so they land one by one
    var shownF = 0;      // …carried as a float, so a slow frame still lands the tail
    var lastDrop = -99;  // when the newest stone started falling
    var t = 0, prev = 0, raf = 0, alive = true;
    var puffs = [];
    var nextPuff = 0;

    function now() { return (window.performance || Date).now() / 1000; }

    /* Cart count follows the day's size, but the train has to fit the column:
       chunky 3× pixels first, 2× only when that is what buys the full train. */
    function relayout(total) {
      /* Measure the wrap, not the canvas: relayout pins the canvas to an
         exact pixel width, so measuring itself would ratchet the train
         shorter every time it is called. */
      var avail = Math.max(200,
        (canvas.parentNode && canvas.parentNode.clientWidth) || canvas.clientWidth || 480);
      var want = Math.max(TRAIN.MIN_CARTS, Math.ceil(total / TRAIN.CART_CAP));
      function fits(s) {
        return Math.floor((avail / s - TRAIN.ENG_W) / TRAIN.CART_W);
      }
      scale = (fits(3) < want && fits(2) >= want) ? 2 : 3;
      carts = Math.max(TRAIN.MIN_CARTS, Math.min(want, Math.max(TRAIN.MIN_CARTS, fits(scale))));
      capacity = carts * TRAIN.CART_CAP;
      artW = TRAIN.ENG_W + carts * TRAIN.CART_W;

      canvas.width = Math.round(artW * scale * dpr);
      canvas.height = Math.round(TRAIN.ART_H * scale * dpr);
      canvas.style.width = (artW * scale) + 'px';
      canvas.style.height = (TRAIN.ART_H * scale) + 'px';
      ctx.setTransform(scale * dpr, 0, 0, scale * dpr, 0, 0);
      ctx.imageSmoothingEnabled = false;
    }

    function px(x, y, w, h, color) {
      ctx.fillStyle = color;
      ctx.fillRect(x, y, w, h);
    }

    /* A dark tyre with a lit rim, and one spoke pixel walking around the hub
       — at four pixels across that is the whole vocabulary a wheel gets, and
       the walking pixel is what makes it read as turning rather than sliding. */
    function wheel(x, y, size, phase) {
      var e = size - 1;
      px(x, y, size, size, TRAIN_C.wheel);
      px(x + 1, y, e - 1, 1, TRAIN_C.rail);
      px(x + 1, y + e, e - 1, 1, TRAIN_C.rail);
      px(x, y + 1, 1, e - 1, TRAIN_C.rail);
      px(x + e, y + 1, 1, e - 1, TRAIN_C.rail);
      var spoke = size > 3
        ? [[1, 1], [2, 1], [2, 2], [1, 2]]
        : [[1, 0], [2, 1], [1, 2], [0, 1]];
      var s = spoke[Math.floor(phase * 4) % 4];
      px(x + s[0], y + s[1], 1, 1, TRAIN_C.hub);
    }

    function drawEngine(ex, yb, phase) {
      wheel(ex + 2, yb - 3, 4, phase);
      wheel(ex + 9, yb - 3, 4, phase);
      px(ex, yb - 5, 19, 2, TRAIN_C.iron);            // chassis
      px(ex + 1, yb - 12, 12, 7, TRAIN_C.iron);       // boiler
      px(ex + 1, yb - 12, 12, 1, TRAIN_C.ironLit);
      px(ex, yb - 11, 1, 5, TRAIN_C.ironLit);         // front plate
      px(ex + 2, yb - 16, 3, 4, TRAIN_C.iron);        // chimney
      px(ex + 1, yb - 16, 5, 1, TRAIN_C.ironLit);
      px(ex + 8, yb - 14, 2, 2, TRAIN_C.ironLit);     // steam dome
      px(ex + 13, yb - 15, 6, 10, TRAIN_C.iron);      // cab
      px(ex + 12, yb - 16, 8, 1, TRAIN_C.ironLit);    // roof
      px(ex + 15, yb - 13, 3, 3, TRAIN_C.glass);      // lit window
      px(ex - 1, yb - 10, 2, 2, TRAIN_C.lamp);        // headlamp
    }

    function drawCart(cx, yb, phase, firstSlot) {
      wheel(cx + 2, yb - 2, 3, phase);
      wheel(cx + 7, yb - 2, 3, phase);
      px(cx, yb - 11, 12, 9, TRAIN_C.iron);           // tub
      px(cx, yb - 11, 12, 1, TRAIN_C.ironLit);        // lit rim
      px(cx + 1, yb - 10, 10, 7, TRAIN_C.hold);       // the hold itself
      px(cx + 12, yb - 7, 2, 1, TRAIN_C.iron);        // coupling

      for (var s = 0; s < TRAIN.CART_CAP; s++) {
        var idx = firstSlot + s;
        if (idx >= shown) break;
        var col = [2, 5, 8][s % 3];
        var row = s < 3 ? yb - 5 : yb - 8;            // bottom row loads first
        /* The newest stone falls the last few pixels into its slot — from the
           rim, not above it, so it never reads as floating beside the cart. */
        var drop = 0;
        if (idx === shown - 1) {
          var p = (t - lastDrop) / 0.18;
          if (p < 1) drop = -Math.round((1 - Math.max(0, p)) * (row - (yb - 10)));
        }
        var gold = trainStoneGold(idx);
        px(cx + col, row + drop, 2, 2, gold ? TRAIN_C.gold : TRAIN_C.rock);
        px(cx + col, row + drop, 1, 1, gold ? TRAIN_C.goldLit : TRAIN_C.rockLit);
      }
    }

    function frame() {
      if (!alive) return;
      var n = now();
      var elapsed = prev ? n - prev : 0.016;
      // The wheels and the scrolling track want a clamped step, or a frame the
      // browser skipped turns into a jump. The load does not — see below.
      var dt = Math.min(0.05, elapsed);
      prev = n;
      t += dt;

      /* Stones land at a readable rate rather than snapping to the count, but
         the rate is per second, not per frame: the gap decays by a fixed
         factor of e⁻⁷ per second whatever the frame delivery. Frames are
         exactly what goes short here — the main thread is busy embedding while
         the haul runs, and a backgrounded tab gets a frame a second — and a
         per-frame step left the train stuck at a third of a load it had
         already earned. */
      if (shownF < target) {
        shownF = still ? target : target - (target - shownF) * Math.exp(-7 * elapsed);
        if (target - shownF < 0.5) shownF = target;
        var next = Math.min(target, Math.ceil(shownF));
        if (next !== shown) { shown = next; lastDrop = t; }
      } else if (shownF > target) {
        shownF = shown = target;   // a re-haul empties the carts
      }

      var moving = shown < capacity;
      var yb = TRAIN.RAIL_Y;
      var bob = moving && !still && Math.floor(t * 5) % 2 ? 1 : 0;
      var phase = still ? 0 : (moving ? t * 1.6 : 0);

      ctx.clearRect(0, 0, artW, TRAIN.ART_H);

      // Track. The train stands still and the sleepers run under it — the
      // alternative is a train that leaves the canvas.
      px(0, yb + 1, artW, 1, TRAIN_C.rail);
      var off = still || !moving ? 0 : Math.floor(t * TRAIN.SCROLL) % 7;
      for (var x = -7 + (7 - off); x < artW; x += 7) px(x, yb + 3, 4, 2, TRAIN_C.tie);

      // Smoke, only while there is still coal to burn.
      if (moving && !still) {
        if (t > nextPuff) {
          puffs.push({ x: TRAIN.ENG_W - 16, y: yb - 17, age: 0 });
          nextPuff = t + 0.42;
        }
        for (var i = puffs.length - 1; i >= 0; i--) {
          var p = puffs[i];
          p.age += dt;
          p.x -= 5 * dt; p.y -= 4.5 * dt;
          if (p.age > 1.4 || p.y < -3) { puffs.splice(i, 1); continue; }
          var size = 1 + Math.floor(p.age * 2.2);
          ctx.fillStyle = 'rgba(153,161,173,' + (0.42 * (1 - p.age / 1.4)).toFixed(3) + ')';
          ctx.fillRect(Math.round(p.x), Math.round(p.y), size, size);
        }
      }

      drawEngine(2, yb - bob, phase);
      for (var c = 0; c < carts; c++) {
        drawCart(TRAIN.ENG_W + c * TRAIN.CART_W, yb - bob, phase, c * TRAIN.CART_CAP);
      }

      // A loaded train stands still, and so does a reduced-motion one: stop
      // asking for frames rather than repainting an unchanging picture.
      if ((still || !moving) && shown === target) { raf = 0; return; }
      raf = requestAnimationFrame(frame);
    }

    function set(done, total) {
      total = total || 0;
      if (total !== laidOutFor) {
        laidOutFor = total;
        relayout(total);              // relayout clamps the length to the column
        if (shown > capacity) shownF = shown = capacity;
      }
      target = total > 0 ? Math.min(capacity, Math.round((done / total) * capacity)) : 0;
      if (!raf) { prev = 0; raf = requestAnimationFrame(frame); }
    }

    relayout(0);
    raf = requestAnimationFrame(frame);
    return {
      set: set,
      stop: function () { alive = false; if (raf) cancelAnimationFrame(raf); raf = 0; }
    };
  }

  async function runHaul() {
    var btn = byId('haul-btn');
    var statusEl = byId('haul-status');
    var progWrap = byId('haul-progress-wrap');
    var progLabel = byId('haul-label');
    var wagonPanel = byId('wagon-panel');

    btn.disabled = true;
    btn.classList.remove('is-done');
    btn.textContent = '🪨 Haul the stones';
    progWrap.style.display = 'flex';
    // Wrap has to be visible first: the train measures the column to decide
    // how chunky its pixels can be.
    if (state.haulTrain) state.haulTrain.stop();
    state.haulTrain = startHaulTrain(byId('haul-train'));
    progLabel.textContent = 'Scouting...';
    state.hauledFromCache = 0;
    state.scoutWarnings = [];
    statusEl.textContent = '';
    statusEl.style.color = '';
    wagonPanel.style.display = 'none';

    /* Last haul's assay is indexed by last haul's stones. A new haul with a
       different count would read past the end of it — drop it here and let
       computeGrades() below put a matching one back. */
    state.grades = null;
    state.order = null;
    byId('assay-table-wrap').style.display = 'none';
    byId('stage-3').style.display = 'none';

    try {
      // Scout
      statusEl.textContent = 'Scouting arXiv...';
      var stones = await scoutDay();
      state.stones = stones;
      /* Ticks are indices into the old stones and mean nothing against the new
         ones. A stale pick would quietly put last night's paper in tonight's
         report, so a fresh haul drops them. */
      state.picked = null;

      // Embed abstracts
      statusEl.textContent = 'Embedding ' + stones.length + ' abstracts...';
      var texts = stones.map(function (s) { return s.abstract; });
      var vectors = await embedTextsCached(texts, function (done, total) {
        if (state.haulTrain) state.haulTrain.set(done, total);
        progLabel.textContent = 'Stones hauled: ' + done + ' / ' + total;
      }, function (misses, total) {
        statusEl.textContent = misses === 0
          ? 'All ' + total + ' stones already cut — no cutting needed.'
          : 'Cutting ' + misses + ' of ' + total + ' stones...';
      });
      /* Centred here, once, and every cosine downstream reads the centred
         space — the coupling map, the grades, the matrix cells. The cache and
         `vectors` itself keep what the model returned. */
      state.A = vectors.map(center);
      state.hauledFromCache = vectors.cached || 0;

      // Compute coupling map
      statusEl.textContent = 'Computing coupling map...';
      var S = computeWagonMap(state.A);
      state.wagonMap = S;

      // Start from the threshold that splits this haul into the most wagons,
      // rather than a fixed cut that suits one day's papers and not the next.
      /* Built once, here: every threshold from now on — the sweep just below
         and every nudge of the slider — is a cheap cut of this. */
      state.wagonMerges = buildDendrogram(S, stones.length);
      state.wagonThresh = bestWagonThresh(state.wagonMerges, stones.length);
      byId('wagon-thresh-slider').value = state.wagonThresh;
      byId('wagon-thresh-value').textContent = state.wagonThresh.toFixed(2);

      var cluster = clusterOrder(stones, S, state.wagonMerges, state.wagonThresh);
      state.wagonOrder = cluster.order;
      state.wagonComponents = cluster.components;
      reattachWagonNames();

      updateWagonStats();
      byId('wagon-sort-toggle').checked = true;
      wagonPanel.style.display = '';

      // Draw whichever view is selected (panel must be visible first, so the
      // graph canvas can measure its own width)
      renderWagonPanel();

      // Mark done. The breakdown is worth showing: "why 55 and not 43" is the
      // cross-lists, and the number only makes sense next to the listing page
      // if the split is visible.
      var nNew = 0, nCross = 0, nEarlier = 0;
      stones.forEach(function (st) {
        if (st.announce === 'cross') nCross++;
        else if (st.announce === 'earlier') nEarlier++;
        else nNew++;
      });
      var parts = [nNew + ' new'];
      if (nCross) parts.push(nCross + ' cross-listed');
      if (nEarlier) parts.push(nEarlier + ' from earlier days');
      /* Say how many came down the shaft already cut. It is the difference
         between a minute and a second, and the user should be able to see
         which one they just got. */
      if (state.hauledFromCache) {
        parts.push(state.hauledFromCache + ' already cut (cached)');
      }
      var line = stones.length + ' stones hauled — ' + parts.join(', ') + '.';
      /* A category whose feed failed is missing from that count. Say so —
         a short haul with no explanation reads as a quiet day. */
      if (state.scoutWarnings.length) {
        line += ' No stones from ' + state.scoutWarnings.join(' | ') + '.';
      }
      statusEl.textContent = line;
      statusEl.style.color = state.scoutWarnings.length ? 'var(--ember)' : 'var(--moss)';
      /* The loaded train stays on the page — it is the picture of the day's
         take, and the count next to the button reads as its caption. */
      if (state.haulTrain) state.haulTrain.set(stones.length, stones.length);
      progLabel.textContent = '';
      /* Stays clickable: a haul is a snapshot of one scout setting, and the
         scout is editable right above it, so re-hauling has to be possible. */
      btn.textContent = '✓ Hauled';
      btn.classList.add('is-done');
      btn.disabled = false;

      // If touchstones already exist from localStorage, embed them and show assay
      if (state.touchstones.length > 0 || state.cores.length > 0) {
        await maybeEmbedFeatures();
        computeGrades();
        renderAssay();
      }

    } catch (err) {
      statusEl.textContent = err.message;
      statusEl.style.color = 'var(--ember)';
      if (state.haulTrain) { state.haulTrain.stop(); state.haulTrain = null; }
      progWrap.style.display = 'none';
      btn.disabled = false;
    }
  }

  // ═══════════════════════════════════════════════════════════════════
  // STAGE 2 — Filter (touchstones + core samples)
  // ═══════════════════════════════════════════════════════════════════

  // Touchstone row management
  function findTouchstone(id) {
    for (var i = 0; i < state.touchstones.length; i++) {
      if (state.touchstones[i].id === id) return state.touchstones[i];
    }
    return null;
  }

  /* Render one existing record. The record already lives in state.touchstones
     — this only draws it and wires the inputs back to it. Nothing downstream
     ever reads these inputs; getWeights() reads the records. */
  function renderTouchstoneRow(t) {
    var list = byId('touchstones-list');
    var div = document.createElement('div');
    div.className = 'touchstone-row';
    div.dataset.id = t.id;
    div.innerHTML =
      '<input type="text" class="ts-text" value="' + escapeHtml(t.text || '') + '" placeholder="silicon spin qubits and exchange gates">' +
      '<button type="button" class="row-remove" title="Remove">×</button>';
    list.appendChild(div);

    div.querySelector('.row-remove').addEventListener('click', function () {
      div.remove();
      removeTouchstone(t.id);
    });
    div.querySelector('.ts-text').addEventListener('input', function () {
      onTouchstoneChanged(t.id, this.value);
    });
  }

  function addTouchstone(text, weight) {
    var rec = {
      id: 'ts-' + (++touchstoneCounter),
      text: text || '',
      weight: isFinite(weight) ? weight : 1.0,
      vector: null,
    };
    state.touchstones.push(rec);
    renderTouchstoneRow(rec);
    // A row with no provenance joins a loaded preset: that preset is now edited.
    syncPresetSelection();
    autosave();
    return rec;
  }

  function removeTouchstone(id) {
    state.touchstones = state.touchstones.filter(function (t) { return t.id !== id; });
    syncPresetSelection();
    autosave();
    reassay();
  }

  function onTouchstoneChanged(id, text) {
    var rec = findTouchstone(id);
    if (!rec) return;
    rec.text = text;
    rec.vector = null; // force re-embed
    /* The edited phrase is the user's now, whatever it started as, so it loses
       the preset's provenance and goes back down the local path. Dropped here,
       on the first keystroke, rather than on blur or on assay: between those
       moments is exactly where a typed phrase could reach the shared cache. */
    rec.preset = null;
    syncPresetSelection();
    autosave();
    reassay();
  }

  function onWeightChanged() {
    autosave();
    if (state.A && state.A.length > 0 && state.featureVectors) {
      computeGrades();
      renderAssay();
    }
  }

  // Core sample management
  function findCore(id) {
    for (var i = 0; i < state.cores.length; i++) {
      if (state.cores[i].id === id) return state.cores[i];
    }
    return null;
  }

  function coreRowEl(id) {
    return byId('cores-list').querySelector('.core-row[data-id="' + id + '"]');
  }

  function renderCoreRow(c) {
    var list = byId('cores-list');
    var div = document.createElement('div');
    div.className = 'core-row';
    div.dataset.id = c.id;
    div.innerHTML =
      '<input type="text" class="core-doi" value="' + escapeHtml(c.doi || '') + '" placeholder="10.1103/RevModPhys.95.025003">' +
      '<span class="row-status">' + escapeHtml(c.status || '') + '</span>' +
      '<button type="button" class="row-remove" title="Remove">×</button>';
    list.appendChild(div);

    div.querySelector('.row-remove').addEventListener('click', function () {
      div.remove();
      removeCore(c.id);
    });
    var input = div.querySelector('.core-doi');
    input.addEventListener('change', function () {
      var rec = findCore(c.id);
      if (!rec) return;
      rec.doi = this.value.trim();
      rec.title = '';
      rec.vector = null;
      delete this.dataset.doi;
      autosave();
      resolveCore(c.id);
    });
    /* The field shows the title once the paper is found, but the DOI is still
       what the field means — put it back while the cursor is in there, and
       show the title again on the way out if nothing was typed. */
    input.addEventListener('focus', function () {
      if (this.dataset.doi) this.value = this.dataset.doi;
    });
    input.addEventListener('blur', function () {
      var rec = findCore(c.id);
      if (rec && this.dataset.doi && this.value.trim() === rec.doi) {
        showCoreTitle(rec, this);
      }
    });
    if (c.title) showCoreTitle(c, input);
  }

  /* A DOI is a label nobody reads. Once the paper behind it is known, the row
     wears the title and keeps the DOI on the element, so the field still edits
     as a DOI and a claim still saves one. */
  function showCoreTitle(rec, input) {
    var el = input || (coreRowEl(rec.id) ? coreRowEl(rec.id).querySelector('.core-doi') : null);
    if (!el || !rec.title) return;
    if (document.activeElement === el) { el.dataset.doi = rec.doi; return; }
    el.dataset.doi = rec.doi;
    el.value = rec.title;
    el.title = rec.doi;
  }

  function addCore(doi, weight) {
    var rec = {
      id: 'core-' + (++coreCounter),
      doi: doi || '',
      weight: isFinite(weight) ? weight : 1.0,
      title: '', abstract: '', vector: null, status: '', weak: false,
    };
    state.cores.push(rec);
    renderCoreRow(rec);
    autosave();
    if (rec.doi) resolveCore(rec.id);
    return rec;
  }

  function removeCore(id) {
    state.cores = state.cores.filter(function (c) { return c.id !== id; });
    autosave();
    reassay();
  }

  /* OpenAlex 404s on a bare DOI — `/works/10.1038/nature02693` is not found,
     `/works/doi:10.1038/nature02693` is. The bare form is what everyone types
     and what every corpus record stores, so every core sample entered that way
     failed to resolve. Mirrored in scripts/warm-dig.mjs, which has the tests. */
  function doiKey(doi) {
    var bare = String(doi || '').trim()
      .replace(/^https?:\/\/(dx\.)?doi\.org\//i, '')
      .replace(/^doi:/i, '');
    return bare ? 'doi:' + bare.toLowerCase() : '';
  }

  async function fetchCoreFromOpenAlex(doi) {
    var cacheKey = coreCacheKey(doi);
    if (state._coreCache && state._coreCache[cacheKey]) {
      return state._coreCache[cacheKey];
    }

    var url = 'https://api.openalex.org/works/' + encodeURIComponent(doiKey(doi)) + '?mailto=' + encodeURIComponent(OPENALEX_MAILTO);
    var resp = await fetch(url);
    if (!resp.ok) throw new Error('OpenAlex returned HTTP ' + resp.status);

    var data = await resp.json();
    var title = data.title || '';
    var abstract = '';
    var weak = false;

    var invIdx = data.abstract_inverted_index;
    if (invIdx) {
      // Reconstruct abstract from inverted index
      var posToWord = {};
      for (var word in invIdx) {
        if (invIdx.hasOwnProperty(word)) {
          var positions = invIdx[word];
          for (var p = 0; p < positions.length; p++) {
            posToWord[positions[p]] = word;
          }
        }
      }
      var words = [];
      for (var pos = 0; posToWord[pos] !== undefined; pos++) {
        words.push(posToWord[pos]);
      }
      abstract = words.join(' ');
    }

    if (!abstract) {
      abstract = title; // fallback
      weak = true;
    }

    // Embed title + abstract together
    var embedText = title + ' ' + abstract;
    /* Through the shared cache: a core sample is a paper other people keep
       too, so its vector is the most re-fetched text in the whole app. */
    var vectors = await embedTextsCached([embedText.trim()], null);
    var vector = vectors[0];

    var entry = { doi: doi, title: title, abstract: abstract, vector: vector, weak: weak };
    if (!state._coreCache) state._coreCache = {};
    state._coreCache[cacheKey] = entry;
    saveCoreCache();
    return entry;
  }

  /* Fill in a core sample's title/abstract/vector from its DOI. Runtime only —
     none of what this writes is saved in the claim, which is why loading a
     claim has to call it for every row that carries a DOI. */
  function coreCacheKey(doi) { return doi + '|' + MODEL + '|' + DIM; }

  async function resolveCore(id) {
    var rec = findCore(id);
    if (!rec || !rec.doi) return;
    var row = coreRowEl(id);
    var statusEl = row ? row.querySelector('.row-status') : null;

    /* Core samples used to park here on a fresh page load, because a claim
       restoring ten of them would otherwise trigger a 32 MB download nobody
       asked for. The pick is hosted now, so resolving one costs a round trip
       and there is nothing left to protect the user from — they resolve
       straight away, which is what "waiting for the pick" was always standing
       in for. */
    rec.status = 'loading...';
    rec.vector = null;
    if (statusEl) statusEl.textContent = rec.status;

    try {
      var fetched = await fetchCoreFromOpenAlex(rec.doi);
      // The row may have been removed or re-pointed while the fetch was in
      // flight; drop a stale response rather than reviving a dead record.
      if (findCore(id) !== rec || rec.doi !== fetched.doi) return;
      rec.title = fetched.title;
      rec.abstract = fetched.abstract;
      rec.vector = fetched.vector;
      rec.weak = fetched.weak;
      /* Title moves into the field; the status keeps the DOI, so the row still
         says which record it resolved to. */
      showCoreTitle(rec, row ? row.querySelector('.core-doi') : null);
      rec.status = '✓ ' + rec.doi + (rec.weak ? ' (title only)' : '');
      if (statusEl) statusEl.textContent = rec.status;
    } catch (err) {
      if (findCore(id) !== rec) return;
      rec.status = '✗ ' + err.message;
      rec.weak = true;
      if (statusEl) statusEl.textContent = rec.status;
    }

    await reassay();
  }

  async function maybeEmbedFeatures() {
    var kk = state.touchstones.length;
    var kp = state.cores.length;

    // Collect texts that need embedding
    var textsToEmbed = [];
    var embedMap = []; // array of {type: 'touchstone'|'core', idx: number}

    for (var ti = 0; ti < state.touchstones.length; ti++) {
      var t = state.touchstones[ti];
      if (!t.vector && t.text.trim()) {
        t.vector = null; // mark for embedding
        textsToEmbed.push(t.text.trim());
        embedMap.push({ type: 'touchstone', idx: ti });
      }
    }
    for (var ci = 0; ci < state.cores.length; ci++) {
      var c = state.cores[ci];
      if (!c.vector && c.abstract) {
        textsToEmbed.push(c.abstract);
        embedMap.push({ type: 'core', idx: ci });
      }
    }
    if (state.cores.length > 0) {
      // check for cores that have vectors already
      for (var cj = 0; cj < state.cores.length; cj++) {
        if (state.cores[cj].vector && !textsToEmbed.length) break; // already embedded
      }
    }

    if (textsToEmbed.length === 0) {
      // Build featureVectors from existing vectors
      buildFeatureVectors();
      return;
    }

    /* Split by provenance, not by convenience — but the split now decides
       whether a text is *stored*, not where it is *embedded*. Every text below
       goes to the same hosted pick; the question here is only which of them may
       be written into a cache whose reads are public.
       A core sample's abstract is a published paper's text, and a preset
       touchstone is a phrase this repo published — both are already public, so
       caching them is free and helps the next person. A touchstone the user
       typed is not: its sha256 would sit in a public table indefinitely, one
       dictionary lookup from the phrase that made it, long after the tab
       closed. So it is embedded and discarded, never keyed.
       See docs/dig-spec.md §6c.2. */
    var newVectors = new Array(textsToEmbed.length);
    var privateIdx = [], sharedIdx = [];
    for (var p = 0; p < embedMap.length; p++) {
      var cacheable = embedMap[p].type !== 'touchstone' ||
        !!state.touchstones[embedMap[p].idx].preset;
      (cacheable ? sharedIdx : privateIdx).push(p);
    }
    function textAt(i) { return textsToEmbed[i]; }
    if (sharedIdx.length) {
      var shared = await embedTextsCached(sharedIdx.map(textAt), null);
      for (var s = 0; s < sharedIdx.length; s++) newVectors[sharedIdx[s]] = shared[s];
    }
    if (privateIdx.length) {
      // Straight to the pick, around the cache: embedded, returned, not stored.
      var priv = await embedTexts(privateIdx.map(textAt), null);
      for (var l = 0; l < privateIdx.length; l++) newVectors[privateIdx[l]] = priv[l];
    }

    for (var e = 0; e < embedMap.length; e++) {
      var em = embedMap[e];
      if (em.type === 'touchstone') {
        state.touchstones[em.idx].vector = newVectors[e];
      } else {
        state.cores[em.idx].vector = newVectors[e];
      }
    }
    buildFeatureVectors();
  }

  /* Feature rows are centred to match `state.A` — the two are compared against
     each other and a raw row against a centred stone is a cosine between two
     different spaces. The records keep their raw `.vector`: that is what the
     claim was saved with and what the cache holds. */
  function buildFeatureVectors() {
    var rows = [];
    for (var ti = 0; ti < state.touchstones.length; ti++) {
      /* Always push — null for touchstones with no vector, so row indices stay
         aligned with getWeights() which reads every DOM row. */
      rows.push(state.touchstones[ti].vector ? center(state.touchstones[ti].vector) : null);
    }
    for (var ci = 0; ci < state.cores.length; ci++) {
      rows.push(state.cores[ci].vector ? center(state.cores[ci].vector) : null);
    }
    // Rush row: null (inactive)
    rows.push(null);
    state.featureVectors = rows;
  }

  // ═══════════════════════════════════════════════════════════════════
  // STAGE 3 — Assay (compute grades + render matrix)
  // ═══════════════════════════════════════════════════════════════════

  /* Weights come from the records, in record order — the same order
     buildFeatureVectors() walks. Reading the DOM here used to make that
     alignment an accident of render order; now it is the same array twice. */
  function getWeights() {
    var w = [];
    for (var r = 0; r < state.touchstones.length; r++) {
      var rw = state.touchstones[r].weight;
      w.push(isFinite(rw) ? rw : 1.0);
    }
    for (var c = 0; c < state.cores.length; c++) {
      var cw = state.cores[c].weight;
      w.push(isFinite(cw) ? cw : 1.0);
    }
    // Rush: null (inactive)
    w.push(null);
    return w;
  }

  function computeGrades() {
    var N = state.A.length;
    var F = state.featureVectors;
    if (!F || F.length === 0) return;

    var weights = getWeights();
    var grades = new Float32Array(N);

    for (var n = 0; n < N; n++) {
      var num = 0;
      var den = 0;
      for (var r = 0; r < F.length; r++) {
        var fv = F[r];
        var w = weights[r];
        if (fv === null || w === null || w <= 0) continue;
        var c = cosine(state.A[n], fv);
        num += w * c;
        den += w;
      }
      grades[n] = den > 0 ? num / den : 0;
    }

    state.grades = grades;

    // Build order: sorted by grade descending
    var indices = new Array(N);
    for (var i = 0; i < N; i++) indices[i] = i;
    indices.sort(function (a, b) { return grades[b] - grades[a]; });
    state.order = indices;
  }

  /* ── Ramp domains ──────────────────────────────────────────────────
   *
   * Both ramps used to map [0.5, 1], which was right for a raw cosine and is
   * wrong for a centred one — and wrong in the way that hides itself. Every
   * raw feature cosine landed in 0.78-0.90, i.e. norm 0.56-0.80, i.e. ramp
   * steps 4 through 6 out of 7: the matrix came out a uniform sheet of gold
   * whatever the paper, and the reader could not see a difference the numbers
   * did contain.
   *
   * Measured 2026-08-19, centred, over one 631-stone day with the spin-qubits
   * preset:
   *
   *     feature cosine   p5 -0.256   p50  0.014   p95 0.348   p99.9 0.641
   *     blended grade    p5 -0.266   p50 -0.136   p95 0.294   max   0.465
   *
   * So 0.55 as the feature ramp's top, and zero as its floor. Zero is the honest
   * floor rather than the minimum: centred, a negative cosine means "points away
   * from this feature", and there is no reader question that distinguishing
   * -0.05 from -0.25 answers. Everything unrelated is one dark cell, and the
   * ramp spends all seven of its steps on the range where papers actually differ.
   *
   * LAMP_MAX is the same idea for grades, and is now only the fallback top: the
   * grade ramp measures its domain per night, for the reason set out above
   * getLampColor. A fixed [0, 0.45] there flattened the whole row.
   *
   * A CONSEQUENCE WORTH EXPECTING: on a night with nothing for your preset, the
   * feature cells are mostly dark. That is the truth about the night, and it is
   * the same class of thing as the train showing one wagon — the previous ramp
   * reported every night as a good one. */
  const ORE_MAX = 0.55;
  const LAMP_MAX = 0.45;

  function getOreColor(val) {
    // Map [0, ORE_MAX] to ore ramp steps 0..7. At or below 0 = step 0.
    var norm = val / ORE_MAX;
    if (norm < 0) norm = 0; if (norm > 1) norm = 1;
    var idx = Math.round(norm * 7);
    return 'var(--ore-' + idx + ')';
  }

  /* ── The grade ramp reads the night, the feature ramp does not ─────
   *
   * A grade is a weighted MEAN of the feature cosines, and a mean of a dozen
   * features has nothing like the spread of any one of them: averaging pulls
   * every stone toward the middle. Handing the grade row a domain the width of
   * the feature ramp's therefore spent almost all of its steps on values no
   * paper ever takes, and the whole row landed inside one or two adjacent
   * steps — a flat blue bar that said nothing, whatever the numbers underneath
   * it did. This was visible as a grade row of one colour while the feature
   * cells above it were plainly varied.
   *
   * So the grade ramp's domain is measured per render: the fifth percentile of
   * tonight's grades to the best of them, which is where the row's variation
   * actually lives. The two guards keep that from becoming a lie:
   *
   *   - LAMP_MIN_SPAN, a noise floor. A night whose grades all sit within a hair
   *     of each other has no structure in this row, and stretching a 0.002
   *     spread across eleven steps would draw eleven steps of noise. Under the
   *     floor the row falls back to the absolute [0, LAMP_MAX] domain and reads
   *     flat, at whatever level those grades actually are.
   *   - The legend prints the computed ends (renderLampLegend), so the bar is
   *     always labelled with the numbers it is actually showing. Colour here is
   *     structure within one night; the absolute judgement — is any of this
   *     worth shipping — is the gate's z line above, which does not move.
   */
  const LAMP_MIN_SPAN = 0.03;

  /** Domain for the grade ramp, measured over tonight's grades. */
  function lampDomain(grades) {
    if (!grades || grades.length === 0) return { lo: 0, hi: LAMP_MAX };
    var sorted = Array.prototype.slice.call(grades).sort(function (a, b) { return a - b; });
    var lo = sorted[Math.floor(0.05 * (sorted.length - 1))];
    var hi = sorted[sorted.length - 1];
    /* Too narrow to be structure — hand the row back to the absolute domain, so
       a night of identical grades reads at the level those grades actually are
       rather than being stretched into a rainbow, or parked at the middle of a
       ramp it never earned. */
    if (!(hi - lo >= LAMP_MIN_SPAN)) return { lo: 0, hi: LAMP_MAX };
    return { lo: lo, hi: hi };
  }

  function getLampColor(val, dom) {
    // Map [dom.lo, dom.hi] to lamp ramp steps 0..10. At or below lo = step 0.
    var d = dom || state.lampDomain || { lo: 0, hi: LAMP_MAX };
    var norm = (val - d.lo) / (d.hi - d.lo);
    if (norm < 0) norm = 0; if (norm > 1) norm = 1;
    var idx = Math.round(norm * 10);
    return 'var(--lamp-' + idx + ')';
  }

  /** Print the grade legend's ends, so the bar names its own domain. */
  function renderLampLegend(dom) {
    var lo = byId('lamp-legend-lo');
    var hi = byId('lamp-legend-hi');
    if (lo) lo.textContent = dom.lo.toFixed(2);
    if (hi) hi.textContent = dom.hi.toFixed(2);
  }

  // ═══════════════════════════════════════════════════════════════════
  // The gate — how much of tonight would actually ship
  // ═══════════════════════════════════════════════════════════════════
  /*
   * The cut scripts/preset-feed.mjs makes when it builds a feed (`selectItems`
   * there), run here against the night already on screen. So the number beside
   * the slider is not a forecast: it is the same rule over the same grades, and
   * moving the slider says exactly how many papers a feed built from this claim
   * would have carried this morning.
   *
   * The cut is on z — grade minus the night's median, over 1.4826·MAD — and not
   * on grade, because grades are only comparable within one announcement. A
   * quiet night's best paper scores like a busy night's tenth, and a fixed
   * grade bar would either drown you on Tuesday or starve you on Friday.
   *
   * THE SHIP LINE IS NOT THE PAY-DIRT LINE. A feed ships everything above
   * `soft_z` and bands it by `min_z`: pay dirt above the line, worth a look
   * between the two, long shot below. `min_z` still names the papers the assay
   * stood behind — it just no longer decides alone who travels, because an
   * empty feed is what a prospective subscriber sees when they click the link.
   * `min_items` is the floor under all of it and reaches down to `long_z`.
   *
   * TWO IMPLEMENTATIONS OF ONE RULE, on purpose: the builder is a Node module
   * and this is a browser IIFE with no bundler, so sharing the code means
   * adding a build step to a site that has none. tests/js/gate.test.js runs
   * both over the same inputs and fails when they disagree — that test is what
   * makes this a promise instead of a resemblance.
   */

  /**
   * @returns null when there is nothing to gate, else
   *   {n, keptCount, hard, z, median, mad, degenerate, floored, shipBar, opt}
   *   where `z` is indexed by stone, like state.grades, and `hard` is how many
   *   of the kept items are pay dirt.
   */
  function gateReport() {
    return gateOver(state.grades, state.order, state.select);
  }

  /* Mirrors bandOf() in scripts/preset-feed.mjs. A null z is the no-spread
     night: no baseline, so no confidence to claim. */
  function bandOf(z, opt) {
    var minZ = isFinite(opt.min_z) ? opt.min_z : GATE_DEFAULTS.min_z;
    var softZ = isFinite(opt.soft_z) ? opt.soft_z : GATE_DEFAULTS.soft_z;
    if (z === null || !isFinite(z)) return 'longshot';
    if (z >= minZ) return 'paydirt';
    if (z >= Math.min(softZ, minZ)) return 'look';
    return 'longshot';
  }

  /* Pure, and kept that way so tests/js/gate.test.js can hand it the same
     grades it hands selectItems and compare the two answers. */
  function gateOver(g, order, opt) {
    if (!g || !order || !order.length) return null;
    var n = order.length;

    var sorted = Array.prototype.slice.call(g).sort(function (a, b) { return a - b; });
    var median = sorted[Math.floor(n / 2)];
    var devs = sorted.map(function (x) { return Math.abs(x - median); })
      .sort(function (a, b) { return a - b; });
    var mad = devs[Math.floor(n / 2)];

    /* No spread — every paper alike, or too few to have one. There is no
       baseline to be above, so the gate stands down to a plain top-N rather
       than shipping nothing or shipping everything. */
    if (!(mad > 0)) {
      return {
        n: n, keptCount: Math.min(opt.max_items, n), hard: 0, z: null,
        median: median, mad: 0, degenerate: true, floored: false,
        shipBar: opt.soft_z, opt: opt,
      };
    }

    var scale = 1.4826 * mad;
    var z = new Float64Array(g.length);
    for (var i = 0; i < g.length; i++) z[i] = (g[i] - median) / scale;

    /* z is monotone in grade, so whatever clears a bar is a prefix of `order`.
       Counting the prefix is the same answer as filtering, without the copy. */
    function clearing(bar) {
      var c = 0;
      while (c < n && z[order[c]] >= bar) c++;
      return c;
    }

    /* The ship line never rises above the pay-dirt line: setting min_z under
       soft_z is a stricter feed, not a band nothing can reach. */
    var shipBar = Math.min(opt.soft_z, opt.min_z);
    var longZ = isFinite(opt.long_z) ? opt.long_z : GATE_DEFAULTS.long_z;
    var hard = clearing(opt.min_z);
    var ship = clearing(shipBar);
    var floorN = Math.min(opt.min_items, opt.max_items);
    var floored = false;
    if (ship < floorN) {
      /* The floor reaches past the ship line and no further than long z, so a
         night with nothing on it produces a few admitted long shots rather than
         a feed that reads as broken. */
      ship = Math.min(clearing(Math.min(longZ, shipBar)), floorN);
      floored = true;
    }
    var keptCount = Math.min(ship, opt.max_items);
    return {
      n: n, keptCount: keptCount, hard: Math.min(hard, keptCount), z: z,
      median: median, mad: mad, degenerate: false, floored: floored,
      shipBar: shipBar, opt: opt,
    };
  }

  function fmtZ(v) { return (Math.round(v * 100) / 100).toString(); }

  /* The load slider and the ceiling are one number seen twice, and the tick-box
     is the floor being zero. Neither control adds state: a claim saved before
     they existed opens with the slider where its ceiling already was. */
  function renderGateInputs() {
    var s = state.select;
    if (byId('gate-z')) byId('gate-z').value = s.min_z;
    if (byId('gate-max-items')) byId('gate-max-items').value = s.max_items;
    if (byId('gate-min-items')) byId('gate-min-items').value = s.min_items;
    if (byId('gate-soft-z')) byId('gate-soft-z').value = s.soft_z;
    if (byId('gate-long-z')) byId('gate-long-z').value = s.long_z;
    if (byId('gate-load')) byId('gate-load').value = Math.min(s.max_items, LOAD_MAX);
    if (byId('gate-strict')) byId('gate-strict').checked = s.min_items === 0;
    renderLoadLabel();
    renderGatePresets();
  }

  /* Which of the three lines, if any, the numbers on screen currently match.
     Typing a field by hand is what breaks the match — there is no fourth
     "custom" button, the highlight just goes dark, same as a save slot with
     unsaved edits. */
  function currentGatePreset() {
    var s = state.select;
    for (var name in GATE_PRESETS) {
      var p = GATE_PRESETS[name];
      var minItems = p.min_items === null ? s.max_items : p.min_items;
      if (s.min_z === p.min_z && s.soft_z === p.soft_z &&
          s.long_z === p.long_z && s.min_items === minItems) {
        return name;
      }
    }
    return null;
  }

  function renderGatePresets() {
    var active = currentGatePreset();
    for (var name in GATE_PRESETS) {
      var btn = byId('gate-preset-' + name);
      if (btn) btn.classList.toggle('is-active', name === active);
    }
  }

  function applyGatePreset(name) {
    var p = GATE_PRESETS[name];
    if (!p) return;
    state.select.min_z = p.min_z;
    state.select.soft_z = p.soft_z;
    state.select.long_z = p.long_z;
    state.select.min_items = p.min_items === null
      ? state.select.max_items : p.min_items;
    state.select = parseSelect(state.select);
    renderGateInputs();
    autosave();
    if (state.order !== null) renderAssay(); else renderGate();
  }

  /* The slider tops out below the ceiling's own limit, so a claim carrying a
     larger ceiling says the number rather than lying at the right-hand end. */
  function renderLoadLabel() {
    var el = byId('gate-load-value');
    if (!el) return;
    var n = state.select.max_items;
    el.textContent = n + ' a night' + (n > LOAD_MAX ? ' (set below)' : '');
  }

  function renderGate() {
    var block = byId('gate-block');
    var out = byId('gate-readout');
    if (!block || !out) return null;
    /* The load label, not the inputs: renderGate runs on every keystroke, and
       writing a sanitized number back into the field someone is halfway
       through typing takes the field away from them. renderGateInputs is for
       the claim-load path, where nobody is typing. */
    renderLoadLabel();
    var r = gateReport();
    if (!r) { block.style.display = 'none'; out.textContent = ''; return null; }
    block.style.display = '';

    var msg;
    if (r.degenerate) {
      msg = 'No spread tonight — nothing to be an outlier against, so the gate ' +
        'stands down and the top ' + r.keptCount + ' by grade ship, all as long shots.';
    } else if (r.keptCount === 0) {
      msg = 'Nothing on the night reaches z ' + fmtZ(Math.min(r.opt.long_z, r.shipBar)) +
        ' — this feed is empty today. Best is z ' + fmtZ(r.z[state.order[0]]) + '.';
    } else {
      /* The counts, not just the total: "7 would ship" and "7 would ship, 1 of
         them pay dirt" are different mornings, and the second is the one the
         reader is actually being promised. */
      var counts = bandCounts(r);
      msg = r.keptCount + ' of ' + r.n + ' would ship — ' +
        (counts.paydirt ? counts.paydirt + ' pay dirt' : 'no pay dirt');
      if (counts.look) msg += ' · ' + counts.look + ' worth a look';
      if (counts.longshot) {
        msg += ' · ' + counts.longshot + ' long shot' + (counts.longshot === 1 ? '' : 's');
      }
      var cut = state.order[r.keptCount - 1];
      msg += ' · last in at z ' + fmtZ(r.z[cut]) +
        ' (grade ' + state.grades[cut].toFixed(3) + ')' +
        ' · best z ' + fmtZ(r.z[state.order[0]]);
      /* Why a weak night still arrived full. Without this the floor is
         invisible and the long shots read as the gate having gone soft. */
      if (r.floored) {
        msg += ' — thin night, the floor reached down to z ' +
          fmtZ(Math.min(r.opt.long_z, r.shipBar)) + ' to fill it.';
      }
    }
    out.textContent = msg;
    out.classList.toggle('is-empty', !r.degenerate && r.keptCount === 0);
    return r;
  }

  /** How the shipped set splits across the bands. */
  function bandCounts(r) {
    var n = { paydirt: 0, look: 0, longshot: 0 };
    for (var i = 0; i < r.keptCount; i++) {
      var si = state.order[i];
      n[bandOf(r.z ? r.z[si] : null, r.opt)]++;
    }
    return n;
  }

  function renderAssay() {
    var F = state.featureVectors;
    if (!F || state.order === null || state.grades === null) return;

    /* Nothing to rank against. Grades computed over no features are all zero
       and their order is arbitrary, so an assay here would be a matrix of
       noise — say nothing instead. This is the state Clear leaves behind. */
    if (!state.touchstones.length && !state.cores.length) {
      byId('stage-3').style.display = 'none';
      return;
    }

    var N = state.stones.length;
    var order = state.order;
    var grades = state.grades;
    var topN = state.blend.paydirt_n;

    /* Measured before the row is drawn, and cached on state so the tooltip and
       any later redraw colour a grade the same way this render did. */
    state.lampDomain = lampDomain(grades);
    renderLampLegend(state.lampDomain);

    // Stage 1's graph gains a gold ring per pay-dirt stone, so a re-blend
    // shows immediately which wagons the touchstones are actually picking from
    applyWagonAssay();

    // Show assay section
    byId('stage-3').style.display = '';
    /* Drawn before the matrix: the column marking the cut reads off it. */
    var gate = renderGate();
    var gateN = gate ? gate.keptCount : 0;
    renderReportBar();
    byId('assay-stats').textContent =
      state.stones.length + ' stones · ' + (F.length - 1) + ' features (1 inactive)';

    // ── Matrix view ──
    var grid = byId('assay-grid');
    var rail = byId('assay-rail');
    var colTitles = byId('assay-column-titles');

    // Cell size shrinks as N grows: 18px at N≤90, down to 12px at N≥200
    var cellW = N <= 90 ? 18 : N <= 120 ? 16 : N <= 160 ? 14 : 12;
    // Rail row height floor — rows grow past it if the label needs the room,
    // and the cells follow, so the labels stay legible at any N
    var rowH = cellW; // matrix-cell has aspect-ratio: 1
    var colTitleHTML = '';
    for (var c = 0; c < N; c++) {
      var si = order[c];
      var cls = c < topN ? ' paydirt' : '';
      /* One line, on the last column the gate keeps — the feed's edge drawn
         where it falls, rather than a second highlight competing with pay dirt. */
      if (gateN > 0 && c === gateN - 1) cls += ' gate-cut';
      colTitleHTML += '<div class="col-title' + cls + '" style="width:' + cellW + 'px" title="' +
        escapeHtml(state.stones[si].title) + '">' +
        ((c % 10 === 0 || c < topN) ? (c + 1) : '') +
        '</div>';
    }
    colTitles.innerHTML = colTitleHTML;
    colTitles.style.display = 'flex';

    // Set grid columns
    grid.style.setProperty('--assay-cols', N);
    grid.style.gridTemplateColumns = 'repeat(' + N + ', ' + cellW + 'px)';

    // Rail. First row is a spacer for the column-number bar that sits above
    // the grid — without it every rail row is off by one against its cells.
    var railHTML = '<div class="rail-row rail-head-spacer"></div>';
    var rowIdx = 0;
    var kk = state.touchstones.length;
    var kp = state.cores.length;

    // Touchstones group header
    if (kk > 0) {
      railHTML += '<div class="rail-row group-header">Touchstones</div>';
    }
    for (var ti = 0; ti < kk; ti++) {
      var t = state.touchstones[ti];
      var tLabel = t.text || 'touchstone ' + (ti + 1);
      railHTML += '<div class="rail-row">' +
        '<span class="rail-label" title="' + escapeHtml(tLabel) + '">' + escapeHtml(tLabel.substring(0, 20)) + '</span>' +
        '<span class="rail-weight">' + t.weight.toFixed(2) + '</span>' +
        '<input type="range" class="rail-weight-slider" min="0" max="1" step="0.01" value="' + t.weight +
        '" data-kind="touchstone" data-id="' + t.id + '">' +
        '</div>';
      rowIdx++;
    }

    // Core samples group header (skip if empty)
    if (kp > 0) {
      railHTML += '<div class="rail-row group-header">Core samples</div>';
    }
    for (var ci = 0; ci < kp; ci++) {
      var c = state.cores[ci];
      var cLabel = c.title || c.doi || 'core sample ' + (ci + 1);
      railHTML += '<div class="rail-row">' +
        '<span class="rail-label" title="' + escapeHtml(cLabel) + '">' + escapeHtml(cLabel.substring(0, 20)) + '</span>' +
        '<span class="rail-weight">' + c.weight.toFixed(2) + '</span>' +
        '<input type="range" class="rail-weight-slider" min="0" max="1" step="0.01" value="' + c.weight +
        '" data-kind="core" data-id="' + c.id + '">' +
        '</div>';
      rowIdx++;
    }

    // The rush — sits right before GRADE, no separate header
    railHTML += '<div class="rail-row" style="opacity:0.4; border-bottom:none">' +
      '<span class="rail-label">Scirate scites (inactive)</span>' +
      '<span class="rail-weight">—</span>' +
      '</div>';
    rowIdx++;

    // Grade row — right after rush
    railHTML += '<div class="rail-row grade-row">' +
      '<span class="rail-label">GRADE</span>' +
      '</div>';

    rail.innerHTML = railHTML;
    attachRailWeightSliders(rail);

    // Grid cells — must match rail rows exactly, including group-header spacers
    var gridHTML = '';

    // Spacer row matching "Touchstones" group header
    if (kk > 0) {
      gridHTML += '<div class="matrix-row">';
      for (var c = 0; c < N; c++) {
        gridHTML += '<div class="matrix-cell null-cell" style="opacity:0" data-val="null"></div>';
      }
      gridHTML += '</div>';
    }

    // Touchstone rows
    for (var ti = 0; ti < kk; ti++) {
      gridHTML += '<div class="matrix-row">';
      for (var c = 0; c < N; c++) {
        var si = order[c];
        var fv = F[ti];
        var val, isNull = false;
        if (fv === null) { isNull = true; val = null; }
        else val = cosine(state.A[si], fv);
        var cellCls = 'matrix-cell';
        if (isNull) cellCls += ' null-cell';
        if (c < topN) cellCls += ' paydirt-col';
        gridHTML += '<div class="' + cellCls + '" style="background:' + (isNull ? '' : getOreColor(val)) +
          '" data-row="' + ti + '" data-col="' + c +
          '" data-val="' + (val !== null ? val.toFixed(3) : 'null') + '" tabindex="0"></div>';
      }
      gridHTML += '</div>';
    }

    // Spacer row matching "Core samples" group header
    if (kp > 0) {
      gridHTML += '<div class="matrix-row">';
      for (var c = 0; c < N; c++) {
        gridHTML += '<div class="matrix-cell null-cell" style="opacity:0" data-val="null"></div>';
      }
      gridHTML += '</div>';
    }

    // Core sample rows
    var coreBase = kk;
    for (var ci = 0; ci < kp; ci++) {
      gridHTML += '<div class="matrix-row">';
      for (var c = 0; c < N; c++) {
        var si = order[c];
        var fv = F[coreBase + ci];
        var val, isNull = false;
        if (fv === null) { isNull = true; val = null; }
        else val = cosine(state.A[si], fv);
        var cellCls = 'matrix-cell';
        if (isNull) cellCls += ' null-cell';
        if (c < topN) cellCls += ' paydirt-col';
        gridHTML += '<div class="' + cellCls + '" style="background:' + (isNull ? '' : getOreColor(val)) +
          '" data-row="' + (coreBase + ci) + '" data-col="' + c +
          '" data-val="' + (val !== null ? val.toFixed(3) : 'null') + '" tabindex="0"></div>';
      }
      gridHTML += '</div>';
    }

    // Rush row — null cells, right before grade
    gridHTML += '<div class="matrix-row">';
    for (var c = 0; c < N; c++) {
      var cellCls = 'matrix-cell null-cell';
      if (c < topN) cellCls += ' paydirt-col';
      gridHTML += '<div class="' + cellCls + '" data-row="rush" data-col="' + c +
        '" data-val="null" tabindex="0"></div>';
    }
    gridHTML += '</div>';

    // Grade row
    gridHTML += '<div class="matrix-row">';
    for (var gc = 0; gc < N; gc++) {
      var gsi = order[gc];
      var gv = grades[gsi];
      var gCls = 'matrix-cell grade-cell';
      if (gc < topN) gCls += ' paydirt-col';
      gridHTML += '<div class="' + gCls + '" style="background:' + getLampColor(gv, state.lampDomain) +
        '" data-row="grade" data-col="' + gc +
        '" data-val="' + gv.toFixed(3) + '" tabindex="0"></div>';
    }
    gridHTML += '</div>';

    grid.innerHTML = gridHTML;

    // Rail rows and grid rows are separate DOM trees, so alignment can only be
    // guaranteed by measuring: spacer takes the column-bar height, then every
    // grid row is forced to its rail row's measured height.
    syncRailToGrid(rail, grid, colTitles, rowH);

    // Attach hover/focus handlers
    attachCellHandlers(order, kk, kp, topN);

    // ── Table view (update if visible) ──
    if (byId('table-view-toggle').checked) {
      renderTable(order, kk, kp, topN);
    }

    // ── Papers list (always on, alongside whichever view above is showing) ──
    renderAssayList(order);
  }

  /** Wire the per-row weight sliders in the assay rail. `input` just updates
   *  the live readout (cheap — no rerender, or dragging would lose its own
   *  DOM node mid-drag); `change` (drag end / arrow key) commits the weight
   *  and re-blends, which does rerender the rail from scratch. */
  function attachRailWeightSliders(rail) {
    rail.querySelectorAll('.rail-weight-slider').forEach(function (slider) {
      var readout = slider.previousElementSibling;
      slider.addEventListener('input', function () {
        if (readout && readout.classList.contains('rail-weight')) {
          readout.textContent = parseFloat(this.value).toFixed(2);
        }
      });
      slider.addEventListener('change', function () {
        var rec = this.dataset.kind === 'touchstone' ? findTouchstone(this.dataset.id) : findCore(this.dataset.id);
        if (rec) rec.weight = parseFloat(this.value);
        onWeightChanged();
      });
    });
  }

  /** Make rail row i line up with grid row i.
   *  rail children: [head-spacer, ...rows]   grid children: [...rows]  */
  function syncRailToGrid(rail, grid, colTitles, rowH) {
    var spacer = rail.querySelector('.rail-head-spacer');
    if (spacer) spacer.style.height = colTitles.getBoundingClientRect().height + 'px';

    var railRows = rail.querySelectorAll('.rail-row');
    var gridRows = grid.querySelectorAll('.matrix-row');

    // Data rows get the cell height as a floor; header rows and any label that
    // needs more than rowH keep their natural (text) height. The grid rows are
    // pushed to whatever the rail actually measures, below, so they stay aligned.
    for (var i = 1; i < railRows.length; i++) {
      if (!railRows[i].classList.contains('group-header')) {
        railRows[i].style.minHeight = rowH + 'px';
      }
    }

    // Then push each measured rail height onto the matching grid row's cells
    for (var r = 0; r < gridRows.length; r++) {
      var railRow = railRows[r + 1];
      if (!railRow) break;
      var h = railRow.getBoundingClientRect().height;
      var cells = gridRows[r].children;
      for (var c = 0; c < cells.length; c++) {
        cells[c].style.height = h + 'px';
      }
    }
  }

  // Pin survives re-renders' worth of listeners: document-level wiring happens once
  var pinnedCell = null;
  var cellDismissWired = false;

  function attachCellHandlers(order, kk, kp, topN) {
    var grid = byId('assay-grid');
    var tooltip = byId('cell-tooltip');

    pinnedCell = null;
    tooltip.classList.remove('pinned');
    tooltip.style.display = 'none';

    function showTooltip(e, cell, isPinned) {
      var col = parseInt(cell.dataset.col, 10);
      var si = order[col];
      var stone = state.stones[si];
      var val = cell.dataset.val;

      tooltip.innerHTML =
        '<div class="tt-value">' + (val === 'null' ? '—' : parseFloat(val).toFixed(2)) + '</div>' +
        '<div class="tt-title">' + escapeHtml(stone.title) + '</div>' +
        '<div class="tt-row"><a href="' + stone.abs_url + '" target="_blank" rel="noopener">open on arXiv →</a> · ' +
          chatLinkHtml(stone) + '</div>' +
        '<div class="tt-pin-hint">' + (isPinned ? 'pinned — click the cell again to release' : 'click to pin') + '</div>';
      // pointer-events only while pinned, so an unpinned tooltip never eats hovers
      tooltip.classList.toggle('pinned', !!isPinned);
      tooltip.style.display = 'block';
      positionTooltip(e, tooltip);
    }

    grid.querySelectorAll('.matrix-cell').forEach(function (cell) {
      cell.addEventListener('mouseenter', function (e) {
        if (pinnedCell) return; // locked on a cell until click elsewhere
        showTooltip(e, cell, false);
      });

      cell.addEventListener('click', function (e) {
        if (pinnedCell === cell) {
          // unpin
          pinnedCell = null;
          tooltip.classList.remove('pinned');
          tooltip.style.display = 'none';
        } else {
          pinnedCell = cell;
          showTooltip(e, cell, true);
        }
        e.stopPropagation();
      });
    });

    if (!cellDismissWired) {
      cellDismissWired = true;

      // Click outside grid and tooltip dismisses the pin — clicks *inside* the
      // tooltip must survive or its arXiv link never fires
      document.addEventListener('click', function (e) {
        if (!grid.contains(e.target) && !tooltip.contains(e.target)) {
          pinnedCell = null;
          tooltip.classList.remove('pinned');
          tooltip.style.display = 'none';
        }
      });

      document.addEventListener('keydown', function (e) {
        if (e.key === 'Escape' && pinnedCell) {
          pinnedCell = null;
          tooltip.classList.remove('pinned');
          tooltip.style.display = 'none';
        }
      });

      grid.addEventListener('mouseleave', function () {
        if (!pinnedCell) tooltip.style.display = 'none';
      });
    }
  }

  function positionTooltip(e, tooltip) {
    var x = e.clientX + 12;
    var y = e.clientY - 10;
    if (x + 330 > window.innerWidth) x = x - 340;
    if (y + 80 > window.innerHeight) y = y - 80;
    tooltip.style.left = x + 'px';
    tooltip.style.top = y + 'px';
  }

  function renderTable(order, kk, kp, topN) {
    var F = state.featureVectors;
    var grades = state.grades;
    var N = state.stones.length;
    var weights = getWeights();

    var head = byId('assay-table-head');
    var body = byId('assay-table-body');

    // Header. The tick column leads: it is the only cell you act on.
    var headHTML = '<tr><th class="pick-col" title="Tick to hand-pick for a report">✓</th>' +
      '<th>Rank</th><th>Title</th>';
    for (var f = 0; f < kk + kp + 1; f++) {
      var flabel;
      if (f >= kk + kp) flabel = 'Rush';
      else if (f >= kk) flabel = 'Core ' + (f - kk + 1);
      else flabel = 'TS ' + (f + 1);
      headHTML += '<th>' + escapeHtml(flabel) + '</th>';
    }
    headHTML += '<th>Grade</th><th title="Grades above the night\'s median, in MAD units — what the gate cuts on">z</th><th>arXiv ID</th></tr>';
    head.innerHTML = headHTML;

    /* The gate, again from state — the table is drawn on its own on the view
       toggle, not only from renderAssay, so it cannot take the value by argument. */
    var gate = gateReport();
    var gateN = gate ? gate.keptCount : 0;

    // Body
    var bodyHTML = '';
    for (var n = 0; n < N; n++) {
      var si = order[n];
      var stone = state.stones[si];
      var rowClasses = [];
      if (n < topN) rowClasses.push('paydirt-row');
      if (gateN > 0 && n === gateN - 1) rowClasses.push('gate-cut-row');
      var rowCls = rowClasses.length ? ' class="' + rowClasses.join(' ') + '"' : '';
      bodyHTML += '<tr' + rowCls + '>';
      bodyHTML += '<td class="pick-col"><input type="checkbox" class="pick-box" ' +
        'data-stone="' + si + '"' + (isPicked(si) ? ' checked' : '') +
        ' aria-label="Hand-pick this paper for a report"></td>';
      bodyHTML += '<td>' + (n + 1) + '</td>';
      bodyHTML += '<td>' + escapeHtml(stone.title) + '</td>';
      for (var fr = 0; fr < kk + kp + 1; fr++) {
        var fv = F[fr];
        if (fv === null) {
          bodyHTML += '<td>—</td>';
        } else {
          var cv = cosine(state.A[si], fv);
          bodyHTML += '<td>' + cv.toFixed(2) + '</td>';
        }
      }
      bodyHTML += '<td>' + grades[si].toFixed(2) + '</td>';
      bodyHTML += '<td>' + (gate && gate.z ? gate.z[si].toFixed(2) : '—') + '</td>';
      bodyHTML += '<td>' + escapeHtml(stone.arxiv_id) + '</td>';
      bodyHTML += '</tr>';
    }
    body.innerHTML = bodyHTML;

    /* Delegated, and rebound each render because the tbody's contents are
       replaced wholesale. One listener on the container, not one per row. */
    body.onchange = function (e) {
      var box = e && e.target;
      if (!box || !box.className || box.className.indexOf('pick-box') === -1) return;
      var si = parseInt(box.getAttribute('data-stone'), 10);
      if (!isFinite(si)) return;
      if (!state.picked) state.picked = {};
      if (box.checked) state.picked[si] = true; else delete state.picked[si];
      renderReportBar();
    };

    byId('assay-table-wrap').style.display = '';
  }

  /* The plain read: one row per stone in grade order, full width, clicking a
     row opens it in place. No fetch — a hauled stone already carries its own
     arXiv abstract, so "enrich" here just reveals what is already in state. */
  var assayListWired = false;

  function renderAssayList(order) {
    var wrap = byId('assay-list');
    if (!wrap || !order) return;

    var gate = gateReport();
    var openId = wrap.dataset.openSi;

    var html = '';
    for (var n = 0; n < order.length; n++) {
      var si = order[n];
      var stone = state.stones[si];
      var z = gate && gate.z ? gate.z[si] : null;
      var band = gate ? bandOf(z, state.select) : null;
      var isOpen = String(si) === openId;

      html += '<div class="assay-list-row' + (isOpen ? ' is-open' : '') +
        '" data-si="' + si + '">' +
        '<span class="assay-list-rank">' + (n + 1) + '</span>' +
        (band ? bandChipHtml(band) : '') +
        '<span class="assay-list-title">' + escapeHtml(stone.title) + '</span>' +
        '<span class="assay-list-z">' + (z !== null && isFinite(z) ? fmtZ(z) : '—') + '</span>' +
        '<span class="assay-list-caret" aria-hidden="true">▸</span>' +
        '</div>';
      html += '<div class="assay-list-detail">' + (isOpen ? assayListDetailHtml(si) : '') + '</div>';
    }
    wrap.innerHTML = html;

    if (!assayListWired) {
      assayListWired = true;
      wrap.addEventListener('click', function (e) {
        var row = e.target.closest('.assay-list-row');
        if (!row) return;
        var si = row.getAttribute('data-si');
        wrap.dataset.openSi = (wrap.dataset.openSi === si) ? '' : si;
        renderAssayList(state.order);
      });
    }
  }

  function assayListDetailHtml(si) {
    var stone = state.stones[si];
    if (!stone) return '';
    var match = bestRowFor(si);
    var out = '';
    var authors = authorLine(stone);
    if (authors) out += '<div class="assay-list-authors">' + authors + '</div>';
    if (stone.abstract) out += '<div>' + escapeHtml(stone.abstract) + '</div>';
    if (match) {
      out += '<div class="assay-list-match">Best match: “' + escapeHtml(clipLabel(match.label)) +
        '” (' + match.cosine.toFixed(2) + ')</div>';
    }
    if (stone.abs_url) {
      out += '<div><a href="' + stone.abs_url + '" target="_blank" rel="noopener">open on arXiv →</a> · ' +
        chatLinkHtml(stone) + '</div>';
    }
    return out;
  }

  function isPicked(si) {
    return !!(state.picked && state.picked[si]);
  }

  function pickedIndices() {
    if (!state.picked || !state.order) return [];
    var out = [];
    for (var i = 0; i < state.order.length; i++) {
      if (isPicked(state.order[i])) out.push(state.order[i]);
    }
    return out;   // in grade order, like everything else the page hands out
  }

  // ═══════════════════════════════════════════════════════════════════
  // The report — a feed you asked for
  // ═══════════════════════════════════════════════════════════════════
  /*
   * A feed arrives unasked, at the preset's own weights, once a morning. A
   * report is the other half: this night, these weights, this selection, on
   * demand. They share a card shape on purpose — a report and a feed item are
   * recognisably one thing, so nobody has to learn two readings.
   *
   * THE BAND RULE HOLDS HERE TOO, and one case matters. A band is the assay's
   * confidence; a hand-picked paper is the reader's opinion. A hand pick that
   * clears a band wears that band, and one that clears nothing is marked
   * `Hand-picked` rather than given a floor-level chip. Dressing an opinion as
   * a measurement is the one thing this page must not do — a report gets read
   * by someone who did not set the thresholds, so the header prints them.
   *
   * No enrichment: verdict, so-what and caveat come from Gemini in the nightly
   * job, and nothing on this page calls a model. A report carries what the
   * browser actually knows — band, z, grade, the row that earned it, abstract.
   */

  /** Label for feature row `r`: a touchstone's own words, or a core's title. */
  function featureRowLabel(r) {
    var kk = state.touchstones.length;
    if (r < kk) return (state.touchstones[r].text || '').trim();
    var c = state.cores[r - kk];
    if (!c) return '';
    return (c.title || c.doi || '').trim();
  }

  /**
   * The feature row this stone matched hardest.
   *
   * Mirrors bestRow() in scripts/preset-feed.mjs: the grade alone is a bare
   * number, and this is what turns 0.612 into a reason — and tells someone
   * whose setup has drifted which row to go and edit.
   */
  function bestRowFor(si) {
    var F = state.featureVectors;
    var weights = getWeights();
    if (!F) return null;
    var best = null;
    for (var r = 0; r < F.length; r++) {
      if (F[r] === null || weights[r] === null || weights[r] <= 0) continue;
      var c = cosine(state.A[si], F[r]);
      if (!best || c > best.cosine) best = { label: featureRowLabel(r), cosine: c };
    }
    return best && best.label ? best : null;
  }

  /** Escaped author line for a stone, whose `authors` is a list, not a string. */
  function authorLine(stone) {
    var names = shortAuthors(stone && stone.authors);
    return names ? escapeHtml(names) : '';
  }

  var REPORT_LABEL_MAX = 80;
  function clipLabel(s) {
    s = String(s || '').replace(/\s+/g, ' ').trim();
    if (s.length <= REPORT_LABEL_MAX) return s;
    return s.slice(0, REPORT_LABEL_MAX - 1).replace(/\s+$/, '') + '…';
  }

  /**
   * Which stones a report covers, and what band each one wears.
   *
   * Pure, and kept that way for the same reason `gateOver` is: it is the rule
   * the report makes a promise about, and tests/js/report.test.js drives it
   * directly rather than through a matrix nobody rendered.
   *
   * @param source 'gate' | 'paydirt' | 'picked'
   * @param order  stone indices, grade descending
   * @param gate   a gateOver report, or null
   * @param opt    the claim's `select` block
   * @param picked map of stone index → true
   * @returns [{si, z, band}] in grade order
   */
  function selectForReport(source, order, gate, opt, paydirtN, picked) {
    if (!order || !order.length) return [];
    var idx;
    if (source === 'picked') {
      idx = order.filter(function (si) { return !!(picked && picked[si]); });
    } else if (source === 'paydirt') {
      idx = order.slice(0, Math.min(paydirtN, order.length));
    } else {
      idx = gate ? order.slice(0, gate.keptCount) : [];
    }
    return idx.map(function (si) {
      var z = gate && gate.z ? gate.z[si] : null;
      var band = bandOf(z, opt);
      /* Only a hand pick can be an opinion, so only a hand pick can lose its
         band — everything in the other two selections got there by measurement
         and keeps whatever the measurement says. A pick that does clear a band
         keeps it: the reader agreeing with the assay is not a demotion. */
      if (source === 'picked' && band === 'longshot') band = 'picked';
      return { si: si, z: z, band: band };
    });
  }

  /**
   * What a report would contain, for the selected source.
   *
   * @returns {items, source, gate} or null when there is nothing to report on.
   */
  function reportItems() {
    if (!state.order || !state.grades || !state.stones.length) return null;
    var sel = byId('report-source');
    var source = sel ? sel.value : 'gate';
    var r = gateReport();
    var items = selectForReport(source, state.order, r, state.select,
      state.blend.paydirt_n, state.picked).map(function (p) {
      return {
        si: p.si, stone: state.stones[p.si], grade: state.grades[p.si],
        z: p.z, band: p.band, matched: bestRowFor(p.si),
      };
    });
    return { items: items, source: source, gate: r };
  }

  function renderReportBar() {
    var bar = byId('report-bar');
    var note = byId('report-note');
    var btn = byId('report-btn');
    if (!bar || !btn) return;
    var have = !!(state.order && state.grades &&
      (state.touchstones.length || state.cores.length));
    bar.style.display = have ? '' : 'none';
    if (!have) return;
    var rep = reportItems();
    var n = rep ? rep.items.length : 0;
    btn.disabled = n === 0;
    if (note) {
      var picks = pickedIndices().length;
      note.textContent = n === 0
        ? (rep && rep.source === 'picked'
          ? 'Nothing ticked yet — tick papers in the table view.'
          : 'Nothing in this selection tonight.')
        : n + ' paper' + (n === 1 ? '' : 's') +
          (rep.source !== 'picked' && picks ? ' · ' + picks + ' ticked' : '');
    }
  }

  function bandChipHtml(band) {
    return '<span class="band band-' + band + '">' +
      escapeHtml(BAND_LABEL[band] || band) + '</span>';
  }

  /* What the report was cut with, printed rather than assumed. A report is read
     by someone who did not move these sliders, and "pay dirt" has to mean a
     number they can see. */
  function reportThresholdLine(source) {
    var s = state.select;
    if (source === 'paydirt') {
      return 'Top ' + state.blend.paydirt_n + ' by grade · bands at z ≥ ' +
        fmtZ(s.min_z) + ' (pay dirt) and z ≥ ' + fmtZ(Math.min(s.soft_z, s.min_z)) +
        ' (worth a look)';
    }
    if (source === 'picked') {
      return 'Hand-picked · bands at z ≥ ' + fmtZ(s.min_z) + ' (pay dirt) and z ≥ ' +
        fmtZ(Math.min(s.soft_z, s.min_z)) + ' (worth a look)';
    }
    return 'Ship line z ≥ ' + fmtZ(Math.min(s.soft_z, s.min_z)) +
      ' · pay dirt z ≥ ' + fmtZ(s.min_z) +
      ' · floor ' + s.min_items + ' down to z ' + fmtZ(s.long_z) +
      ' · ceiling ' + s.max_items;
  }

  function reportTally(items) {
    var n = { paydirt: 0, look: 0, longshot: 0, picked: 0 };
    for (var i = 0; i < items.length; i++) n[items[i].band]++;
    var rest = [
      n.look ? n.look + ' worth a look' : '',
      n.longshot ? n.longshot + ' long shot' + (n.longshot === 1 ? '' : 's') : '',
      n.picked ? n.picked + ' hand-picked' : '',
    ].filter(Boolean).join(' · ');
    if (!n.paydirt) return 'No pay dirt' + (rest ? ' — ' + rest : '') + '.';
    return [n.paydirt + ' pay dirt', rest].filter(Boolean).join(' · ') + '.';
  }

  function claimName() {
    var map = loadClaims();
    return (map[state.claimSlug] || {}).name || WORKING_NAME;
  }

  function reportCardsHtml(items) {
    var out = '';
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      var s = it.stone;
      var prov = [
        '<strong>Grade ' + it.grade.toFixed(3) + '</strong>',
        it.z !== null && isFinite(it.z)
          ? fmtZ(it.z) + 'σ above the night\'s baseline' : '',
        it.matched ? 'matched “' + escapeHtml(clipLabel(it.matched.label)) + '”' : '',
        /* stone.authors is an array (parseAtomXML builds it that way), so it
           goes through shortAuthors like every other author list on the page.
           Handing the array to escapeHtml throws on .replace, which is what
           made the button do nothing at all. */
        authorLine(s),
      ].filter(Boolean).join(' · ');
      out += '<article class="report-card' +
        (it.band === 'longshot' ? ' is-longshot' : '') + '">' +
        '<div class="report-card-head">' +
          '<span class="seam">' + (i + 1) + '</span>' +
          '<h3><a href="' + escapeHtml(s.abs_url || '#') + '" target="_blank" rel="noopener">' +
            escapeHtml(s.title || s.arxiv_id) + '</a></h3>' +
          '<span class="chat-link-wrap">' + chatLinkHtml(s) + '</span>' +
        '</div>' +
        '<p class="verdict">' + bandChipHtml(it.band) + '</p>' +
        '<p class="grade">' + prov + '</p>' +
        '<p class="abstract"><strong>Abstract.</strong> ' +
          escapeHtml(s.abstract || '') + '</p>' +
        '</article>';
    }
    return out;
  }

  function reportMarkdown(rep) {
    var lines = [];
    var when = new Date().toISOString().substring(0, 10);
    lines.push('# The Dig — ' + claimName());
    lines.push('');
    lines.push(when + ' · ' + rep.items.length + ' of ' + state.stones.length +
      ' stones · ' + reportTally(rep.items));
    lines.push('');
    lines.push('_' + reportThresholdLine(rep.source) + '_');
    lines.push('');
    for (var i = 0; i < rep.items.length; i++) {
      var it = rep.items[i];
      var s = it.stone;
      lines.push('## ' + (i + 1) + '. ' + (s.title || s.arxiv_id));
      lines.push('');
      var prov = ['**' + (BAND_LABEL[it.band] || it.band) + '**',
        'grade ' + it.grade.toFixed(3),
        it.z !== null && isFinite(it.z) ? 'z ' + fmtZ(it.z) : '',
        it.matched ? 'matched “' + clipLabel(it.matched.label) + '”' : '',
      ].filter(Boolean).join(' · ');
      lines.push(prov);
      lines.push('');
      var who = shortAuthors(s.authors);
      if (who) { lines.push(who); lines.push(''); }
      if (s.abs_url) { lines.push(s.abs_url); lines.push(''); }
      lines.push(s.abstract || '');
      lines.push('');
    }
    lines.push('---');
    lines.push('');
    lines.push('Setup that produced this report:');
    lines.push('');
    lines.push('```json');
    lines.push(JSON.stringify(serializeClaim(claimName()), null, 2));
    lines.push('```');
    return lines.join('\n');
  }

  /**
   * Open the report in its own tab.
   *
   * It was a panel under the gate, which was wrong twice: a page of papers is
   * not a thing you read wedged between a slider and a matrix, and a panel
   * cannot be kept open beside the Dig while you move the weights that produced
   * it. A tab can be read, saved with ⌘S, printed, and sent to someone.
   *
   * A blob URL rather than document.write: the page is already generated as a
   * standalone file for the same reason, so this is one artifact with one
   * renderer instead of two that drift.
   */
  function openReport() {
    var rep = reportItems();
    if (!rep || !rep.items.length) return;
    var blob = new Blob([reportHtmlFile(rep)], { type: 'text/html' });
    var url = URL.createObjectURL(blob);
    var tab = window.open(url, '_blank');
    if (!tab) {
      /* Blocked. Say so where the button is rather than failing silently — the
         previous version of this failing silently is why it looked broken. */
      setReportNote('Pop-up blocked — allow pop-ups for this site, or use Copy.');
    }
    /* Revoked late: a tab that has not finished fetching the blob when the URL
       is revoked gets a blank page. */
    setTimeout(function () { URL.revokeObjectURL(url); }, 60000);
  }

  /* A standalone file, styled like a feed's own stylesheet — it is opened away
     from this page, so it carries its own colours or it carries none. */
  function reportHtmlFile(rep) {
    var when = new Date().toISOString().substring(0, 10);
    var head = 'The Dig — ' + claimName() + ' · ' + when;
    return '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
      '<meta name="viewport" content="width=device-width, initial-scale=1">' +
      '<title>' + escapeHtml(head) + '</title><style>' +
      'body{margin:0;padding:2.5rem 1.2rem 4rem;background:#15181d;color:#d7dbe0;' +
      'font:16px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}' +
      '.sheet{max-width:48rem;margin:0 auto}h1{font-size:1.8rem;margin:0 0 .4rem}' +
      '.report-tally{color:#99a1ad;margin:.2rem 0}' +
      '.report-thresholds{color:#6d7682;font-size:.85rem;margin:.2rem 0 1.6rem}' +
      'article{background:#1b1f26;border:1px solid #333a44;border-radius:6px;' +
      'padding:1rem 1.1rem;margin-bottom:1rem}article.is-longshot{opacity:.82}' +
      '.report-card-head{display:flex;gap:.7rem;align-items:baseline}' +
      '.seam{flex:none;width:1.9rem;height:1.9rem;display:flex;align-items:center;' +
      'justify-content:center;border-radius:3px;border:1px solid #b98a08;' +
      'background:#5d4a1a;color:#f5b301;font-size:.8rem;font-weight:700}' +
      'h3{font-size:1.06rem;margin:0}a{color:#f5b301;text-decoration:none}' +
      'h3 a{color:#d7dbe0}.grade{color:#6d7682;font-size:.85rem}' +
      '.grade strong{color:#99a1ad}.abstract{color:#99a1ad;font-size:.9rem}' +
      '.band{display:inline-block;border-radius:3px;padding:.05rem .4rem;' +
      'font-size:.72rem;font-weight:700;text-transform:uppercase;letter-spacing:.06em}' +
      '.band-paydirt{background:#f5b301;color:#1b1f26}' +
      '.band-look{border:1px solid #b98a08;color:#b98a08}' +
      '.band-longshot,.band-picked{border:1px solid #333a44;color:#6d7682}' +
      'pre{white-space:pre-wrap;word-break:break-word;background:#15181d;' +
      'border:1px solid #333a44;border-radius:4px;padding:.6rem;font-size:.8rem}' +
      '</style></head><body><div class="sheet"><h1>' + escapeHtml(head) + '</h1>' +
      '<p class="report-tally">' + escapeHtml(reportTally(rep.items)) + ' · ' +
      rep.items.length + ' of ' + state.stones.length + ' stones.</p>' +
      '<p class="report-thresholds">' + escapeHtml(reportThresholdLine(rep.source)) + '</p>' +
      reportCardsHtml(rep.items) +
      '<details><summary>The setup that produced this</summary><pre>' +
      escapeHtml(JSON.stringify(serializeClaim(claimName()), null, 2)) +
      '</pre></details></div></body></html>';
  }

  var _reportNoteTimer = null;
  function setReportNote(msg) {
    var el = byId('report-note');
    if (!el) return;
    el.textContent = msg;
    if (_reportNoteTimer) clearTimeout(_reportNoteTimer);
    _reportNoteTimer = setTimeout(renderReportBar, 4000);
  }

  // ═══════════════════════════════════════════════════════════════════
  // Event bindings — Stage 1
  // ═══════════════════════════════════════════════════════════════════

  byId('haul-btn').addEventListener('click', async function () {
    try { await runHaul(); }
    catch (err) { /* already handled */ }
  });

  wireTrainStrip();

  // Wagon sort toggle (matrix view only)
  byId('wagon-sort-toggle').addEventListener('change', function () {
    if (!state.wagonMap || !state.stones.length) return;
    drawWagonMap(byId('wagon-canvas'), state.wagonMap, currentWagonOrder(), state.stones,
      state.wagonComponents, wagonReadoutSink('wagon-readout'));
  });

  /** Release the pin on both wagon graphs and hide the tooltip. */
  function releaseWagonPin() {
    var tip = byId('wagon-tooltip');
    tip.style.display = 'none';
    tip.classList.remove('pinned');
    if (state.wagonGraph) state.wagonGraph.unpin();
    if (state.wagonModalGraph) state.wagonModalGraph.unpin();
  }

  document.addEventListener('click', function (e) {
    if (e.target.id === 'wagon-graph-canvas' || e.target.id === 'wagon-modal-graph-canvas') return;
    // Clicks inside the tooltip must survive, or its arXiv link never fires.
    if (byId('wagon-tooltip').contains(e.target)) return;
    releaseWagonPin();
  });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') releaseWagonPin();
  });

  /** Re-cluster at a new threshold and redraw whichever view is live. */
  function recomputeWagonThresh(thresh) {
    if (!state.wagonMap || !state.wagonMerges || !state.stones.length) return;
    state.wagonThresh = thresh;
    var cluster = clusterOrder(state.stones, state.wagonMap, state.wagonMerges, thresh);
    state.wagonOrder = cluster.order;
    state.wagonComponents = cluster.components;
    reattachWagonNames();
    updateWagonStats();
    renderWagonPanel();
    // Modal is a separate live graph — refresh it too if it's open.
    if (state.wagonModalGraph && byId('wagon-modal').style.display !== 'none') {
      byId('wagon-expand-btn').click();
    }
  }

  // Wagon threshold slider
  byId('wagon-thresh-slider').addEventListener('input', function () {
    var v = parseFloat(this.value);
    byId('wagon-thresh-value').textContent = v.toFixed(2);
    recomputeWagonThresh(v);
  });

  // Matrix ↔ graph switch
  byId('wagon-view-switch').addEventListener('click', function (e) {
    var btn = e.target.closest('.wagon-view-btn');
    if (!btn) return;
    var view = btn.getAttribute('data-view');
    if (view === state.wagonView) return;
    state.wagonView = view;
    Array.prototype.forEach.call(this.querySelectorAll('.wagon-view-btn'), function (b) {
      b.classList.toggle('is-active', b.getAttribute('data-view') === view);
    });
    byId('wagon-modal-header-title').textContent =
      view === 'graph' ? 'Train graph' : view === 'table' ? 'Wagons' : 'Coupling map';
    renderWagonPanel();
  });

  // Name the wagons. Hidden outright when naming is switched off, so the page
  // never offers a button that cannot do anything.
  if (!NAME_URL) {
    var nameBtn = byId('wagon-name-btn');
    if (nameBtn) nameBtn.style.display = 'none';
  } else {
    byId('wagon-name-btn').addEventListener('click', nameWagons);
  }

  // Wagon expand
  byId('wagon-expand-btn').addEventListener('click', function () {
    if (!state.wagonMap) return;
    var modal = byId('wagon-modal');
    var matrixCanvas = byId('wagon-modal-canvas');
    var graphCanvas = byId('wagon-modal-graph-canvas');
    var isGraph = state.wagonView === 'graph';

    matrixCanvas.style.display = isGraph ? 'none' : 'block';
    graphCanvas.style.display = isGraph ? 'block' : 'none';
    byId('wagon-modal-readout').innerHTML = '';
    modal.style.display = 'flex';

    if (state.wagonModalGraph) { state.wagonModalGraph.stop(); state.wagonModalGraph = null; }
    if (isGraph) {
      var w = Math.min(1100, Math.round(window.innerWidth * 0.86));
      var h = Math.min(760, Math.round(window.innerHeight * 0.74));
      state.wagonModalGraph = drawWagonGraph(graphCanvas, state.wagonMap, state.stones,
        state.wagonComponents, wagonTooltipSink(),
        { width: w, height: h, thresh: state.wagonThresh });
      applyWagonAssay();
    } else {
      drawWagonMap(matrixCanvas, state.wagonMap, currentWagonOrder(), state.stones,
        state.wagonComponents, wagonReadoutSink('wagon-modal-readout'));
    }
  });

  function closeWagonModal() {
    byId('wagon-modal').style.display = 'none';
    releaseWagonPin();
    if (state.wagonModalGraph) { state.wagonModalGraph.stop(); state.wagonModalGraph = null; }
  }

  byId('wagon-modal').addEventListener('click', function (e) {
    if (e.target === byId('wagon-modal-backdrop') || e.target.classList.contains('wagon-modal-close')) {
      closeWagonModal();
    }
  });
  byId('wagon-modal-close').addEventListener('click', closeWagonModal);
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && byId('wagon-modal').style.display !== 'none') closeWagonModal();
  });

  // ═══════════════════════════════════════════════════════════════════
  // Presets — curated claims the repo ships
  // ═══════════════════════════════════════════════════════════════════

  function presetsBase() {
    return window.ARXAVE_PRESETS_BASE || '/presets/';
  }

  function feedsBase() {
    return window.ARXAVE_FEEDS_BASE || '/feeds/';
  }

  /* slug → chip, filled once the catalogue loads. Selection is derived, never
     stored, so this map is the only preset state the UI keeps. */
  var presetChips = {};
  var presetBlurbs = {};

  /**
   * Which preset is on screen — read off the rows rather than remembered.
   *
   * Row provenance (`t.preset`) is already exact: applyPreset stamps it and the
   * first keystroke in a row clears it (onTouchstoneChanged). Deriving from it
   * means the chip cannot disagree with the matrix below it, and "edited" comes
   * out for free. Two presets mixed into one claim belongs to neither.
   */
  function activePreset() {
    var ts = state.touchstones;
    if (!ts.length) return null;
    var slug = null;
    var edited = false;
    for (var i = 0; i < ts.length; i++) {
      var p = (typeof ts[i].preset === 'string' && ts[i].preset) || null;
      if (!p) { edited = true; continue; }
      if (slug && p !== slug) return null;
      slug = p;
    }
    return slug ? { slug: slug, edited: edited } : null;
  }

  function syncPresetSelection() {
    var cur = activePreset();
    var any = false;
    for (var slug in presetChips) {
      if (!Object.prototype.hasOwnProperty.call(presetChips, slug)) continue;
      any = true;
      var chip = presetChips[slug];
      var on = !!cur && cur.slug === slug;
      chip.classList.toggle('is-active', on);
      chip.classList.toggle('is-edited', on && cur.edited);
      chip.setAttribute('aria-pressed', on ? 'true' : 'false');
      var mark = chip.querySelector('.preset-state');
      if (mark) mark.textContent = on ? (cur.edited ? 'edited' : '✓') : '';
    }
    if (!any) return;
    var line = byId('presets-blurb');
    if (!line) return;
    if (cur && presetBlurbs[cur.slug]) {
      line.textContent = presetBlurbs[cur.slug] + (cur.edited ? ' — edited since. ' : ' ');
      line.style.display = '';
    } else {
      line.textContent = '';
      line.style.display = 'none';
    }
  }

  /* The feed manifest is written by preset-feed.mjs and says which feeds exist
     and what shipped in them. Linking off it rather than off the preset slug is
     what stops a preset added today from pointing at a 404 until tonight. */
  function renderFeedsMenu(list, manifest) {
    var wrap = byId('preset-feeds');
    var btn = byId('preset-feeds-btn');
    var menu = byId('preset-feeds-menu');
    if (!wrap || !btn || !menu) return;

    var feeds = (manifest && manifest.feeds) || {};
    var built = 0;
    for (var i = 0; i < list.length; i++) {
      var p = list[i];
      var f = feeds[p.slug];
      var name = p.name || p.slug;
      var row;
      if (f) {
        built++;
        row = document.createElement('a');
        row.className = 'feeds-item';
        row.href = feedsBase() + encodeURIComponent(p.slug) + '.xml';
        row.title = 'Daily feed for ' + name + ', at the preset\'s default weights';
      } else {
        /* A preset with no feed yet is not an error and not a dead link — it is
           a feed that builds tonight. Say that instead of offering the 404. */
        row = document.createElement('span');
        row.className = 'feeds-item is-pending';
      }
      row.setAttribute('role', 'menuitem');
      var n = f && isFinite(f.items) ? f.items : null;
      /* "5 today" and "5 today, 1 pay dirt" are different invitations when four
         of the five are long shots. Older manifests have no pay-dirt count, so
         the plain form stays the fallback rather than printing a wrong zero. */
      var pd = f && isFinite(f.paydirt) ? f.paydirt : null;
      var note = !f ? 'builds tonight'
        : n === 0 ? 'nothing today'
        : n === null ? ''
        : n + ' today' + (pd === null ? '' : ', ' + (pd ? pd + ' pay dirt' : 'no pay dirt'));
      row.innerHTML = '<span class="feeds-name">' + escapeHtml(name) + '</span>' +
        '<span class="feeds-note">' + escapeHtml(note) + '</span>';
      menu.appendChild(row);
    }
    if (!built) return;   // nothing to subscribe to yet; no button at all
    wrap.style.display = '';

    /* Openness is tracked here rather than read back off the style, so the
       menu's state is one thing and not two that can disagree. */
    var open = false;
    function setMenu(next) {
      open = next;
      menu.style.display = next ? '' : 'none';
      btn.setAttribute('aria-expanded', next ? 'true' : 'false');
    }
    setMenu(false);
    btn.addEventListener('click', function (e) {
      if (e && e.stopPropagation) e.stopPropagation();
      setMenu(!open);
    });
    document.addEventListener('click', function (e) {
      if (open && e && e.target && !wrap.contains(e.target)) setMenu(false);
    });
    document.addEventListener('keydown', function (e) {
      if (open && e.key === 'Escape') setMenu(false);
    });
  }

  /**
   * Load a preset over the current rows.
   *
   * Goes through applyClaim, so a preset is not a second kind of thing: it is
   * a claim with a `preset` slug on it, and the slug is what marks its
   * touchstones as repo-published (see maybeEmbedFeatures). Stage 1's hauled
   * stones survive, so this re-assays the day already on screen.
   */
  async function applyPreset(slug) {
    var resp = await fetch(presetsBase() + encodeURIComponent(slug) + '.json', { cache: 'no-cache' });
    if (!resp.ok) throw new Error('preset ' + slug + ': HTTP ' + resp.status);
    var preset = await resp.json();
    preset.preset = slug;           // trust the file we fetched, not its contents
    applyClaim(preset);
    autosave();
    await reassay();
  }

  /* Absent, unreachable, or malformed presets leave the page exactly as it was.
     They are a shortcut, never a dependency — the same rule the cache follows. */
  async function renderPresets() {
    var wrap = byId('presets-list');
    var group = byId('presets-group');
    var hint = byId('presets-hint');
    // The test harness mounts a subset of the page; absent nodes are not an error.
    if (!wrap || !group || !hint || typeof fetch !== 'function') return;
    var list;
    try {
      var resp = await fetch(presetsBase() + 'index.json', { cache: 'no-cache' });
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      list = ((await resp.json()) || {}).presets || [];
    } catch (_) {
      group.style.display = 'none';
      return;
    }
    if (!list.length) {
      group.style.display = 'none';
      return;
    }
    /* Missing manifest = no feeds offered, presets still work. Same rule as the
       catalogue itself: a shortcut, never a dependency. */
    var manifest = null;
    try {
      var mResp = await fetch(feedsBase() + 'index.json', { cache: 'no-cache' });
      if (mResp.ok) manifest = await mResp.json();
    } catch (_) { /* no feeds menu */ }

    for (var i = 0; i < list.length; i++) {
      (function (p) {
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'preset-btn';
        btn.setAttribute('aria-pressed', 'false');
        /* One line per preset. The blurb moves to the hint below, where only
           the selected preset's shows — four wrapped blurbs side by side is
           what made the row unreadable, and the one you picked is the one you
           need to read. */
        btn.innerHTML = '<span class="preset-name">' + escapeHtml(p.name || p.slug) + '</span>' +
          '<span class="preset-state"></span>';
        if (p.blurb) {
          btn.title = p.blurb;
          presetBlurbs[p.slug] = p.blurb;
        }
        btn.addEventListener('click', async function () {
          btn.disabled = true;
          btn.classList.add('is-loading');
          try {
            await applyPreset(p.slug);
          } catch (err) {
            btn.title = err.message;
          } finally {
            btn.disabled = false;
            btn.classList.remove('is-loading');
            syncPresetSelection();
          }
        });
        presetChips[p.slug] = btn;
        wrap.appendChild(btn);
      })(list[i]);
    }
    renderFeedsMenu(list, manifest);
    hint.style.display = '';
    /* Catalogue arrives after the claim is already on screen — an autosaved
       preset must light its chip without a click. */
    syncPresetSelection();
    await openLinkedPreset(list);
  }

  /**
   * `?preset=<slug>` — where every "Tune this in the Dig" link in a feed lands.
   *
   * Those links were dead: the feed has pointed at this URL since the builder
   * shipped and nothing on the page read it, so a subscriber clicking through
   * got the catalogue and had to find the preset by hand.
   *
   * IT FORKS RATHER THAN OVERWRITES, unlike clicking a chip. A chip click is
   * someone at the page deciding to change their setup; a link is arriving from
   * outside, possibly from someone else's feed, and it must not silently eat
   * the rows you left here yesterday. So it lands in its own slot, named for
   * the preset, and your own claim is where you left it.
   */
  async function openLinkedPreset(list) {
    var slug;
    try {
      if (typeof URLSearchParams !== 'function' || !window.location) return;
      slug = new URLSearchParams(window.location.search).get('preset');
    } catch (_) { return; }
    if (!slug) return;
    var known = false;
    for (var i = 0; i < list.length; i++) if (list[i].slug === slug) known = true;
    if (!known) return;   // a slug that is not in the catalogue is not a claim

    var name = null;
    for (var j = 0; j < list.length; j++) if (list[j].slug === slug) name = list[j].name;
    var target = 'preset-' + slugify(slug);
    var map = loadClaims();
    if (!map[target]) {
      map[target] = serializeClaim(name || slug);
      writeClaims(map);
    }
    state.claimSlug = target;
    try { localStorage.setItem(CURRENT_KEY, target); } catch (_) {}
    try {
      await applyPreset(slug);
    } catch (_) { return; }   // unreachable preset leaves the page as it was
    /* The slot keeps the preset's name, not the working slot's — applyPreset
       autosaves through serializeClaim, which reads the existing name. */
    renderClaimPicker();
    syncPresetSelection();
    setClaimStatus('Opened “' + (name || slug) + '” from the feed.');
  }

  renderPresets();

  // ═══════════════════════════════════════════════════════════════════
  // Event bindings — Stage 2
  // ═══════════════════════════════════════════════════════════════════

  byId('add-touchstone').addEventListener('click', function () {
    addTouchstone('');
  });

  byId('add-core').addEventListener('click', function () {
    addCore('');
  });

  // .bib upload → extract DOIs and add as core samples
  byId('bib-file').addEventListener('change', function (e) {
    var file = e.target.files[0];
    if (!file) return;
    var reader = new FileReader();
    reader.onload = function () {
      var text = reader.result;
      var dois = extractBibDois(text);
      if (dois.length === 0) {
        byId('bib-status').textContent = 'No DOI entries found in .bib file.';
        byId('bib-status').style.display = '';
        return;
      }
      byId('bib-status').textContent = 'Found ' + dois.length + ' entries. Adding as core samples...';
      byId('bib-status').style.display = '';
      for (var d = 0; d < dois.length; d++) {
        addCore(dois[d]);
      }
      byId('bib-status').textContent = '✓ Added ' + dois.length + ' core samples from .bib.';
    };
    reader.readAsText(file);
  });

  function extractBibDois(text) {
    var dois = [];
    var re = /doi\s*=\s*\{([^}]+)\}/gi;
    var m;
    while ((m = re.exec(text)) !== null) {
      var d = m[1].replace(/\s+/g, '').trim();
      if (d.length > 5) dois.push(d);
    }
    return dois;
  }

  // ═══════════════════════════════════════════════════════════════════
  // Event bindings — Stage 3
  // ═══════════════════════════════════════════════════════════════════

  byId('paydirt-n').addEventListener('input', function () {
    state.blend.paydirt_n = parseInt(this.value, 10) || 10;
    autosave();
    if (state.order !== null) renderAssay();
  });

  /* The gate's four controls, all the same shape: write state, save, redraw.
     Redrawing the whole assay on a slider drag is what `paydirt-n` already
     does at the same N, and the count in the readout has to come from the
     same pass that marks the cut column — one path, never two. */
  function wireGateControl(id, apply) {
    var el = byId(id);
    if (!el) return;
    el.addEventListener('input', function () {
      apply(this.value);
      state.select = parseSelect(state.select);
      autosave();
      if (state.order !== null) renderAssay(); else renderGate();
    });
    /* On blur, put the sanitized value on screen — a field left empty or out of
       range kept its text while state had already fallen back to the default. */
    el.addEventListener('change', renderGateInputs);
  }
  wireGateControl('gate-z', function (v) { state.select.min_z = parseFloat(v); });
  /* The two plain-language controls, written into the same two fields the
     advanced grid edits — so there is one gate, seen at two altitudes, and no
     third number to keep in sync. */
  wireGateControl('gate-load', function (v) {
    state.select.max_items = parseInt(v, 10);
    /* A floor above the ceiling is not a stricter feed, it is an unreachable
       one: the ceiling wins in selectItems, so follow it down here too and let
       the number the reader can see be the number that applies. */
    if (state.select.min_items > state.select.max_items) {
      state.select.min_items = state.select.max_items;
    }
    if (byId('gate-max-items')) byId('gate-max-items').value = state.select.max_items;
    if (byId('gate-min-items')) byId('gate-min-items').value = state.select.min_items;
  });
  if (byId('gate-strict')) {
    byId('gate-strict').addEventListener('change', function () {
      /* Ticked: no floor, so a thin night ships only what cleared the ship line
         — possibly nothing, which is an honest morning. Unticked: the floor
         comes back at the default, never above the ceiling on screen. */
      state.select.min_items = this.checked
        ? 0 : Math.min(GATE_DEFAULTS.min_items, state.select.max_items);
      state.select = parseSelect(state.select);
      renderGateInputs();
      autosave();
      if (state.order !== null) renderAssay(); else renderGate();
    });
  }
  wireGateControl('gate-max-items', function (v) { state.select.max_items = parseInt(v, 10); });
  wireGateControl('gate-min-items', function (v) { state.select.min_items = parseInt(v, 10); });
  wireGateControl('gate-soft-z', function (v) { state.select.soft_z = parseFloat(v); });
  wireGateControl('gate-long-z', function (v) { state.select.long_z = parseFloat(v); });
  for (var gatePresetName in GATE_PRESETS) {
    (function (name) {
      var btn = byId('gate-preset-' + name);
      if (btn) btn.addEventListener('click', function () { applyGatePreset(name); });
    })(gatePresetName);
  }

  /* The report's own controls. Changing the source only re-counts — building is
     the button, because a report is something you asked for. */
  if (byId('report-source')) {
    byId('report-source').addEventListener('change', renderReportBar);
  }
  if (byId('report-btn')) {
    byId('report-btn').addEventListener('click', openReport);
  }
  if (byId('report-copy')) {
    byId('report-copy').addEventListener('click', function () {
      var rep = reportItems();
      if (!rep || !rep.items.length) return;
      var btn = this;
      var md = reportMarkdown(rep);
      function said(msg) {
        btn.textContent = msg;
        setTimeout(function () { btn.textContent = 'Copy as Markdown'; }, 2000);
      }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(md).then(function () { said('Copied'); },
          function () { said('Copy failed'); });
      } else {
        said('Clipboard unavailable');
      }
    });
  }

  byId('table-view-toggle').addEventListener('change', function () {
    var show = this.checked;
    byId('assay-matrix-wrap').style.display = show ? 'none' : '';
    byId('assay-legends').style.display = show ? 'none' : '';
    byId('assay-table-wrap').style.display = show ? '' : 'none';
    if (show && state.order !== null) {
      var kk = state.touchstones.length;
      var kp = state.cores.length;
      var topN = state.blend.paydirt_n;
      renderTable(state.order, kk, kp, topN);
    }
  });

  // ═══════════════════════════════════════════════════════════════════
  // Event bindings — Scout + claims
  // ═══════════════════════════════════════════════════════════════════

  /* #categories is hidden and written only by the picker (setCategoryList),
     which updates state and autosaves itself — so there is no input event to
     listen for here. */
  byId('lookback').addEventListener('input', function () {
    state.scout.lookback = parseInt(this.value, 10) || 1;
    markHaulStale();
    autosave();
  });
  byId('max-results').addEventListener('input', function () {
    state.scout.max_results = parseInt(this.value, 10) || 200;
    markHaulStale();
    autosave();
  });

  byId('claim-select').addEventListener('change', function () {
    var map = loadClaims();
    var slug = this.value;
    if (!map[slug]) return;
    state.claimSlug = slug;
    try { localStorage.setItem(CURRENT_KEY, slug); } catch (_) {}
    applyClaim(map[slug]);
    renderClaimPicker();
    reassay();
  });

  byId('claim-save-as').addEventListener('click', function () {
    var name = window.prompt('Name this claim', 'Spin qubits');
    if (name === null) return;
    name = name.trim();
    if (!name) return;
    var map = loadClaims();
    var slug = slugify(name);
    // Distinct name, distinct slot: never silently overwrite a claim the user
    // named earlier just because the slug collides.
    var base = slug, n = 2;
    while (map[slug] && map[slug].name !== name) { slug = base + '-' + (n++); }
    map[slug] = serializeClaim(name);
    writeClaims(map);
    state.claimSlug = slug;
    try { localStorage.setItem(CURRENT_KEY, slug); } catch (_) {}
    renderClaimPicker();
    setClaimStatus('Saved as “' + name + '”.');
  });

  /* Clear empties the setup; Delete removes the slot. Keeping them apart is the
     point — "start over" is the common move and must not cost someone the claim
     they named. The scout settings and the hauled stones stay, so clearing is
     the start of a second dig through the same night, not a fifth haul of it. */
  byId('claim-clear').addEventListener('click', function () {
    if (!state.touchstones.length && !state.cores.length) {
      setClaimStatus('Nothing to clear.');
      return;
    }
    if (!window.confirm(
      'Clear this setup? Touchstones, core samples, and the gate go back to ' +
      'empty. Your categories and the stones you hauled stay.')) return;
    state.touchstones = [];
    state.cores = [];
    state.featureVectors = null;
    state.grades = null;
    state.order = null;
    state.blend = { paydirt_n: 10 };
    state.select = parseSelect(null);
    state.picked = null;
    renderClaimIntoDom();
    autosave();
    byId('stage-3').style.display = 'none';
    byId('gate-block').style.display = 'none';
    if (byId('report-bar')) byId('report-bar').style.display = 'none';
    applyWagonAssay();   // drop the gold rings the old assay left on the train
    setClaimStatus('Cleared.');
  });

  byId('claim-delete').addEventListener('click', function () {
    if (state.claimSlug === WORKING_SLUG) return;
    var map = loadClaims();
    var name = (map[state.claimSlug] || {}).name || state.claimSlug;
    if (!window.confirm('Delete the claim “' + name + '”? The setup it holds is gone for good.')) return;
    delete map[state.claimSlug];
    writeClaims(map);
    state.claimSlug = WORKING_SLUG;
    if (!map[WORKING_SLUG]) { map[WORKING_SLUG] = serializeClaim(WORKING_NAME); writeClaims(map); }
    try { localStorage.setItem(CURRENT_KEY, WORKING_SLUG); } catch (_) {}
    applyClaim(map[WORKING_SLUG]);
    renderClaimPicker();
    reassay();
    setClaimStatus('Deleted “' + name + '”.');
  });

  byId('claim-export').addEventListener('click', function () {
    exportClaim();
  });

  byId('claim-import').addEventListener('click', function () {
    byId('claim-import-input').click();
  });

  byId('claim-import-input').addEventListener('change', function () {
    var file = this.files && this.files[0];
    this.value = '';
    if (file) importClaimFile(file);
  });

  var _claimStatusTimer = null;
  function setClaimStatus(msg) {
    var el = byId('claim-status');
    if (!el) return;
    el.textContent = msg;
    if (_claimStatusTimer) clearTimeout(_claimStatusTimer);
    _claimStatusTimer = setTimeout(function () { el.textContent = ''; }, 4000);
  }

  // ═══════════════════════════════════════════════════════════════════
  // Init
  // ═══════════════════════════════════════════════════════════════════

  loadCoreCache();
  wireCategoryPicker();

  var claims = migrateLegacyState();
  var current = null;
  try { current = localStorage.getItem(CURRENT_KEY); } catch (_) {}
  if (!current || !claims[current]) current = WORKING_SLUG;
  if (!claims[current]) {
    claims[current] = serializeClaim(WORKING_NAME);
    writeClaims(claims);
  }
  state.claimSlug = current;
  try { localStorage.setItem(CURRENT_KEY, current); } catch (_) {}
  applyClaim(claims[current]);
  renderClaimPicker();

  // Show the app
  var app = byId('app');
  if (app) app.style.display = '';

  // Initially hide Stage 3
  byId('stage-3').style.display = 'none';

  /* Test hooks. The gate is one rule with two implementations — this one and
     `selectItems` in scripts/preset-feed.mjs — and tests/js/gate.test.js runs
     both over the same grades to prove they agree. Nothing on the page reads
     them, and they expose pure functions, not state. */
  window.ARXAVE_GATE_OVER = gateOver;
  window.ARXAVE_BAND_OF = bandOf;
  window.ARXAVE_REPORT_SELECT = selectForReport;
  window.ARXAVE_REPORT_TALLY = reportTally;

})();