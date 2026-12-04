/* HomeFit — 내집마련 레이더
   데이터: /api/load (단지·규제경계·12개월 흐름) / 예산: /api/calc / 취득세·복비: /api/costs
   화면: Zillow·Redfin식 필터 바 · 지도↔카드 양방향 · BuyAbility 분포 · 총 필요 현금 · 3단지 비교 */

(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const PREFIX = "myhome_radar_v5_";
  const LEGACY_PREFIX = "myhome_radar_v3_";
  const MAX_CMP = 3;

  /* 평형 4단계 — 20평대 59㎡ · 30평대 84㎡ · 40평대(전용 100~130㎡) · 50평대·펜트(전용 130㎡+) */
  const SIZES = {
    p59: { label: "20평대", area: "59㎡" },
    p84: { label: "30평대", area: "84㎡" },
    p114: { label: "40평대", area: "114㎡" },
    p150: { label: "50평대·펜트", area: "150㎡+" },
  };
  const SIZE_KEYS = ["p59", "p84", "p114", "p150"];
  const priceOf = (c, key) => {
    const v = c[key];
    return typeof v === "number" && v > 0 ? v : null;
  };

  const store = {
    get(k, def) {
      try {
        const v = localStorage.getItem(PREFIX + k);
        if (v === null) return def;
        if (typeof def === "number") return isNaN(Number(v)) ? def : Number(v);
        if (typeof def === "boolean") return v === "1";
        return v;
      } catch (e) { return def; }
    },
    set(k, v) { try { localStorage.setItem(PREFIX + k, typeof v === "boolean" ? (v ? "1" : "0") : String(v)); } catch (e) {} },
    json(k, def) {
      try { const v = localStorage.getItem(PREFIX + k); return v ? JSON.parse(v) : def; } catch (e) { return def; }
    },
    setJson(k, v) { try { localStorage.setItem(PREFIX + k, JSON.stringify(v)); } catch (e) {} },
  };

  const LEGACY_FAVS = (() => {
    try { return JSON.parse(localStorage.getItem(LEGACY_PREFIX + "favs") || "[]"); } catch (e) { return []; }
  })();
  const FAVS = new Set(store.json("favs", Array.isArray(LEGACY_FAVS) ? LEGACY_FAVS : []));

  const state = {
    mode: store.get("mode", "live"),
    view: store.get("view", "live"),
    income: store.get("income", 50000),
    cash: store.get("cash", 100000),
    existing_debt: 0,
    buyer: store.get("buyer", "first"),
    rateType: store.get("rate", "periodic5"),
    baseRate: store.get("baseRate", 4.2),
    years: store.get("years", 30),
    size: store.get("size", "p84"),
    zone: store.get("zone", "songdo"),
    sort: store.get("sort", "fit"),
    psSort: store.get("psSort", "soon"),
    psContract: store.get("psContract", 0),
    dailyArea: store.get("dailyArea", "all"),
    dailySort: store.get("dailySort", "time"),
    detailTab: "info",
    q: "",
    noReg: store.get("noReg", false),
    noToheo: store.get("noToheo", false),
    favOnly: store.get("favOnly", false),
    selected: null,
    psSelected: null,
    hot: null,
    compare: store.json("compare", []).filter((x) => typeof x === "string").slice(0, MAX_CMP),
  };

  let DATA = { complexes: [], presales: [], regions: null, zones: [], policy: {} };
  let STATS_AS_OF = "";
  let BUDGETS = null;
  let COSTS = {};
  let PPLANS = {};
  let STORY_COUNTS = {};
  let DAILY = { areas: [], rows: [], source: null, generated_at: null, refreshing: false };
  const D_MARKERS = new Map();
  const MATCH_BY_NAME = new Map();
  let dailySeq = 0;
  let dailyRetry = 0;
  let STORY_TAGS = ["실거주", "관심", "분양", "학군·교통"];
  const CLIENT_ID = (() => {
    let id = store.get("client", "");
    if (!id) {
      id = "c-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
      store.set("client", id);
    }
    return id;
  })();
  let MAP = null;
  let REGION_LAYER = null;
  const MARKERS = new Map();
  const P_MARKERS = new Map();
  const CARD_EL = new Map();
  let calcSeq = 0;
  let calcTimer = null;
  let sparkSeq = 0;
  let psSeq = 0;
  let feedTag = "";

  /* ── 서식 ───────────────────────────────────────────────── */
  const fmtEok = (man) => {
    const m = Math.round(man);
    if (!m) return "0";
    const sign = m < 0 ? "-" : "";
    const a = Math.abs(m);
    const eok = Math.floor(a / 10000);
    const rem = a % 10000;
    if (eok === 0) return sign + rem.toLocaleString("ko-KR") + "만";
    if (rem === 0) return sign + eok.toLocaleString("ko-KR") + "억";
    return sign + eok.toLocaleString("ko-KR") + "억 " + rem.toLocaleString("ko-KR") + "만";
  };
  const fmtShort = (man) => {
    const e = Math.abs(man) / 10000;
    const s = e >= 100 ? Math.round(e).toString() : (Math.round(e * 10) / 10).toFixed(1);
    return (man < 0 ? "-" : "") + s + "억";
  };
  const fmtMoney = (man) => {
    if (!man) return "0원";
    const a = Math.abs(man);
    if (a >= 10000) return fmtEok(man);
    return Math.round(a).toLocaleString("ko-KR") + "만원";
  };
  const fmtMan = (man) => Math.round(man).toLocaleString("ko-KR") + "만";
  const pct = (v, d = 0) => (Math.round(v * Math.pow(10, d)) / Math.pow(10, d)).toString();

  /* ── 대출 계산 (서버 /api/calc 와 동일 수식) ────────────── */
  function monthlyPayment(principalMan, ratePct, years) {
    if (principalMan <= 0 || years <= 0) return 0;
    const n = years * 12;
    const r = ratePct / 100 / 12;
    if (r <= 0) return principalMan / n;
    return (principalMan * r) / (1 - Math.pow(1 + r, -n));
  }

  function scopeKeyFor(c) {
    if (!c.metro) return "local";
    return c.regulated ? "metro_reg" : "metro_nonreg";
  }

  function evalComplex(c) {
    const price = priceOf(c, state.size);
    if (price === null) return null;
    const jeonse = Math.round((price * c.jeonse_ratio) / 100);
    const gapNeed = price - jeonse;
    const b = BUDGETS || {
      metro_nonreg: { max_price: 0, max_loan: 0, bottleneck: "" },
      metro_reg: { max_price: 0, max_loan: 0, bottleneck: "" },
      local: { max_price: 0, max_loan: 0, bottleneck: "" },
    };
    const scope = b[scopeKeyFor(c)];

    if (state.mode === "gap") {
      if (c.toheo) {
        const ev = { status: "toheo-no", price, jeonse, gapNeed, diff: gapNeed - state.cash, label: "토허제", scope };
        ev.plan = cashPlan(c, ev);
        return ev;
      }
      const diff = gapNeed - state.cash;
      const status = diff <= 0 ? "ok" : diff <= 10000 ? "near" : "over";
      const ev = {
        status, price, jeonse, gapNeed, diff, scope,
        label: diff <= 0 ? "갭투자 가능" : "+" + fmtShort(diff) + " 부족",
      };
      ev.plan = cashPlan(c, ev);
      return ev;
    }

    const diff = price - scope.max_price;
    const status = diff <= 0 ? "ok" : diff <= 10000 ? "near" : "over";
    const needLoan = Math.max(0, price - state.cash);
    const ev = {
      status, price, jeonse, gapNeed, diff, scope, needLoan,
      monthly: Math.round(monthlyPayment(needLoan, state.baseRate, state.years)),
      label: diff <= 0 ? "매수 가능" : "+" + fmtShort(diff) + " 부족",
    };
    ev.plan = cashPlan(c, ev);
    return ev;
  }

  /* ── 취득세 · 복비 포함 총 필요 현금 ───────────────────── */
  function costsFor(c) {
    return (COSTS[c.id] && COSTS[c.id][state.size]) || null;
  }

  function cashPlan(c, ev) {
    const costs = costsFor(c);
    if (!costs) return null;
    const closing = costs.closing;
    if (state.mode === "gap") {
      const total = ev.gapNeed + closing;
      const spare = state.cash - total;
      return { costs, closing, total, spare, short: Math.max(0, -spare), gapMode: true };
    }
    const cap = ev.scope && ev.scope.max_loan ? ev.scope.max_loan : 0;
    const ltv = ((ev.scope && ev.scope.ltv_pct) || 70) / 100;
    const ltvCap = ev.price * ltv;
    const equityWanted = Math.max(0, state.cash - closing);
    const loanNeeded = Math.max(0, ev.price - equityWanted);
    const loanLimit = Math.min(cap, ltvCap);
    const loanAllowed = Math.min(loanNeeded, loanLimit);
    const equity = Math.max(0, ev.price - loanAllowed);
    const total = equity + closing;
    const spare = state.cash - total;
    return {
      costs, closing, loan: loanNeeded, loanAllowed, loanLimit,
      capped: loanNeeded > loanLimit + 1,
      equity, total, spare,
      short: Math.max(0, -spare),
      monthly: Math.round(monthlyPayment(loanNeeded, state.baseRate, state.years)),
    };
  }

  function cashDiffText(plan) {
    if (!plan) return "";
    if (plan.spare > 1) return "여유 " + fmtMoney(plan.spare);
    if (plan.spare < -1) return "부족 " + fmtMoney(-plan.spare);
    return "현금 전액 투입";
  }

  /* ── 필터 ──────────────────────────────────────────────── */
  const zoneMatch = (c) => {
    switch (state.zone) {
      case "all": return true;
      case "seoul_all": return c.region === "서울";
      case "gangnam": return c.zone === "gangnam";
      case "core": return c.zone === "core";
      case "seoul_mid": return c.zone === "seoul_mid" || c.zone === "seoul_north";
      case "gyeonggi": return c.zone === "gyeonggi" || c.zone === "songdo";
      case "songdo": return c.zone === "songdo";
      case "local": return c.zone === "local";
      case "gangwon_jeju": return c.zone === "gangwon_jeju";
      default: return true;
    }
  };

  const matchesQuery = (c, q) => {
    if (!q) return true;
    const hay = [c.name, c.alias || "", c.region, c.district, c.dong, c.station, c.reg_label].join(" ").toLowerCase();
    return hay.includes(q.toLowerCase());
  };

  function filterRows() {
    const q = state.q.trim();
    return DATA.complexes.filter((c) => (
      priceOf(c, state.size) !== null
      && zoneMatch(c)
      && matchesQuery(c, q)
      && (!state.noReg || !c.regulated)
      && (!state.noToheo || !c.toheo)
      && (!state.favOnly || FAVS.has(c.id))
    ));
  }

  function scoredList() {
    const rows = filterRows().map((c) => ({ c, ev: evalComplex(c) })).filter((r) => r.ev);
    const order = { ok: 0, near: 1, over: 2, "toheo-no": 3 };
    if (state.sort === "fit") {
      rows.sort((a, b) => (order[a.ev.status] - order[b.ev.status]) || (Math.abs(a.ev.diff) - Math.abs(b.ev.diff)));
    } else if (state.sort === "price_asc") {
      rows.sort((a, b) => a.ev.price - b.ev.price);
    } else if (state.sort === "jeonse_desc") {
      rows.sort((a, b) => b.c.jeonse_ratio - a.c.jeonse_ratio);
    } else if (state.sort === "chg_desc") {
      rows.sort((a, b) => b.c.chg12 - a.c.chg12);
    }
    return rows;
  }

  /* ── 예산 역산 (서버) ──────────────────────────────────── */
  async function refreshBudgets() {
    const seq = ++calcSeq;
    const body = {
      income: state.income, cash: state.cash, existing_debt: state.existing_debt,
      buyer_type: state.buyer, rate_type: state.rateType,
      base_rate: state.baseRate, years: state.years,
    };
    try {
      const res = await fetch("/api/calc", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error("calc " + res.status);
      const json = await res.json();
      if (seq !== calcSeq) return;
      BUDGETS = json;
      renderAll();
      refreshPresalePlans();
    } catch (e) {
      if (seq !== calcSeq) return;
      flashBudgetError();
    }
  }

  function scheduleBudgets() {
    clearTimeout(calcTimer);
    calcTimer = setTimeout(refreshBudgets, 150);
  }

  async function loadCosts() {
    if (!DATA.complexes.length) return;
    const items = DATA.complexes.map((c) => ({ id: c.id, p150: c.p150, p114: c.p114, p84: c.p84, p59: c.p59 }));
    try {
      const res = await fetch("/api/costs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ buyer_type: state.buyer, items }),
      });
      if (!res.ok) throw new Error("costs " + res.status);
      const json = await res.json();
      COSTS = json.results || {};
    } catch (e) {
      COSTS = localCostsAll();
    }
  }

  /* 서버 응답 실패 시 쓰는 동일 수식 폴백 */
  function localClosing(price) {
    const eok = price / 10000;
    let rate = price <= 60000 ? 1 : (price <= 90000 ? Math.max(1, Math.min(3, (eok * 2) / 3 - 3)) : 3);
    const base = (price * rate) / 100;
    const relief = state.buyer === "first" ? Math.min(base, 200) : 0;
    const acq = base - relief;
    const edu = acq * 0.1;
    let brate, bcap = null;
    if (price < 50000) { brate = 0.6; bcap = 25; }
    else if (price < 90000) brate = 0.5;
    else if (price < 120000) brate = 0.4;
    else if (price < 150000) brate = 0.5;
    else brate = 0.6;
    let fee = (price * brate) / 100;
    if (bcap !== null) fee = Math.min(fee, bcap);
    const vat = fee * 0.1;
    return {
      tax_rate: Math.round(rate * 100) / 100, tax_base: base, relief,
      acq, edu, broker_rate: brate, broker: fee, vat,
      closing: Math.round((acq + edu + fee + vat) * 10) / 10,
      closing_rate: price ? Math.round(((acq + edu + fee + vat) / price) * 10000) / 100 : 0,
    };
  }

  function localCostsAll() {
    const out = {};
    DATA.complexes.forEach((c) => {
      out[c.id] = {};
      SIZE_KEYS.forEach((k) => { if (priceOf(c, k)) out[c.id][k] = localClosing(c[k]); });
    });
    return out;
  }

  let errorShown = false;
  function flashBudgetError() {
    if (errorShown) return;
    errorShown = true;
    const el = $("buyBox");
    if (el) el.classList.add("is-error");
  }

  /* ── BuyAbility: 예산 위치 · 가격 분포 ─────────────────── */
  function moneyMetric(c, ev) {
    if (state.mode === "gap") return c.toheo ? null : ev.gapNeed;
    return ev.price;
  }

  function renderBuyBox() {
    const rows = scoredList();
    const pool = (rows.length ? rows : filterRows().map((c) => ({ c, ev: evalComplex(c) })));
    const afford = pool.filter((r) => r.ev.status === "ok");
    const budget = state.mode === "gap"
      ? state.cash
      : (BUDGETS ? BUDGETS.metro_nonreg.max_price : 0);

    $("budgetScopeLabel").textContent = state.mode === "gap"
      ? "보유현금 기준"
      : (BUDGETS ? `수도권 비규제 · ${BUDGETS.metro_nonreg.bottleneck}` : "예산 계산 중");
    $("budgetValue").textContent = budget ? fmtShort(budget) : "—";
    $("budgetSubLabel").textContent = state.mode === "gap"
      ? "전세보증금 승계 기준 · 토허제 제외"
      : (BUDGETS
        ? `대출 ${fmtShort(BUDGETS.metro_nonreg.max_loan)} · 월 ${fmtMan(BUDGETS.metro_nonreg.monthly_payment)}`
        : "—");

    $("affordCount").textContent = afford.length;
    const statLabel = $("affordCount").parentElement.querySelector("span");
    if (statLabel) statLabel.textContent = state.mode === "gap" ? "갭투자 가능" : "매수 가능";
    $("affordPct").textContent = pool.length ? `전체 ${pool.length}곳 중 ${Math.round((afford.length / pool.length) * 100)}%` : "전체 0곳";

    /* 분포 히스토그램 */
    const metrics = pool.map((r) => moneyMetric(r.c, r.ev)).filter((v) => v !== null && v >= 0);
    const bar = $("distBar");
    let median = 0;
    if (metrics.length) {
      const sorted = [...metrics].sort((a, b) => a - b);
      median = sorted[Math.floor((sorted.length - 1) / 2)];
      const lo = Math.min(...metrics, budget || metrics[0]);
      const hi = Math.max(...metrics, budget || metrics[0]);
      const span = hi - lo || 1;
      const BINS = 18;
      const bins = new Array(BINS).fill(0);
      metrics.forEach((v) => {
        let i = Math.floor(((v - lo) / span) * BINS);
        if (i >= BINS) i = BINS - 1;
        if (i < 0) i = 0;
        bins[i] += 1;
      });
      const maxCount = Math.max(...bins, 1);
      const cols = bins.map((n, i) => {
        const center = lo + ((i + 0.5) / BINS) * span;
        const on = budget && center <= budget;
        const h = n ? Math.max(9, Math.sqrt(n / maxCount) * 100) : 4;
        const label = `${fmtShort(lo + (i / BINS) * span)}~${fmtShort(lo + ((i + 1) / BINS) * span)} · ${n}곳`;
        return `<span class="dist-col${on ? " on" : ""}${n ? "" : " zero"}" style="height:${h}%" title="${label}"></span>`;
      }).join("");
      const markerPct = Math.max(0, Math.min(100, ((budget - lo) / span) * 100));
      const medPct = Math.max(0, Math.min(100, ((median - lo) / span) * 100));
      bar.innerHTML = `<div class="dist-bars">${cols}</div>
        <div class="dist-mark budget" style="left:${markerPct}%" title="내 예산 ${fmtShort(budget)}">
          <i></i><span>내 예산</span>
        </div>
        <div class="dist-mark median" style="left:${medPct}%" title="중위 ${fmtShort(median)}"><i></i></div>`;
      $("distMedian").textContent = `중위 ${fmtShort(median)} · ${metrics.length}곳`;
    } else {
      bar.innerHTML = `<div class="dist-empty">조건에 맞는 단지가 없습니다</div>`;
      $("distMedian").textContent = "중위 —";
    }

    /* 3개 스코프 요약 */
    if (BUDGETS && state.mode !== "gap") {
      $("scopeRow").innerHTML = `
        <button class="scope-chip" data-scope="metro_nonreg"><span>수도권</span><b>${fmtShort(BUDGETS.metro_nonreg.max_price)}</b></button>
        <button class="scope-chip" data-scope="metro_reg"><span>규제지역</span><b>${fmtShort(BUDGETS.metro_reg.max_price)}</b></button>
        <button class="scope-chip" data-scope="local"><span>지방</span><b>${fmtShort(BUDGETS.local.max_price)}</b></button>`;
      $("scopeRow").querySelectorAll("[data-scope]").forEach((b) => {
        b.addEventListener("click", () => {
          $("budgetScopeLabel").textContent = ({
            metro_nonreg: "수도권 비규제", metro_reg: "서울·경기 규제지역", local: "지방 비규제",
          })[b.dataset.scope];
        });
      });
    } else {
      $("scopeRow").innerHTML = "";
    }

    /* gap 요약 스트립 */
    const strip = $("gapStrip");
    if (state.mode === "gap") {
      strip.hidden = false;
      const rows2 = rows.filter((r) => !r.c.toheo);
      const minGap = rows2.length ? Math.min(...rows2.map((r) => r.ev.gapNeed)) : 0;
      const avgRatio = rows2.length ? Math.round(rows2.reduce((s, r) => s + r.c.jeonse_ratio, 0) / rows2.length) : 0;
      strip.innerHTML = `
        <div class="gap-cell accent"><div class="k">갭투자 가능</div><div class="v mono">${rows2.filter((r) => r.ev.status === "ok").length}곳</div></div>
        <div class="gap-cell"><div class="k">최소 필요 갭</div><div class="v mono">${fmtShort(minGap)}</div></div>
        <div class="gap-cell"><div class="k">평균 전세가율</div><div class="v mono">${avgRatio}%</div></div>`;
    } else {
      strip.hidden = true;
      strip.innerHTML = "";
    }
  }

  /* ── 카드 ──────────────────────────────────────────────── */
  function sparkSVG(c, w = 94, h = 30) {
    const vals = c.trend || [1, 1];
    const min = Math.min(...vals);
    const max = Math.max(...vals);
    const span = max - min || 0.01;
    const padY = 3.5;
    const pts = vals.map((v, i) => {
      const x = (i / (vals.length - 1)) * (w - 2) + 1;
      const y = padY + (1 - (v - min) / span) * (h - padY * 2);
      return [x, y];
    });
    const d = pts.map((p, i) => `${i ? "L" : "M"}${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join(" ");
    const area = `${d} L${pts[pts.length - 1][0].toFixed(1)} ${h} L${pts[0][0].toFixed(1)} ${h} Z`;
    const up = c.chg12 >= 0;
    const color = up ? "#F37021" : "#8A94A6";
    const gid = `hf-sp-${++sparkSeq}`;
    const last = pts[pts.length - 1];
    return `<svg class="spark-svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" aria-hidden="true">
      <defs><linearGradient id="${gid}" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="${color}" stop-opacity=".20"/><stop offset="100%" stop-color="${color}" stop-opacity="0"/>
      </linearGradient></defs>
      <path d="${area}" fill="url(#${gid})"/>
      <path d="${d}" fill="none" stroke="${color}" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"/>
      <circle cx="${last[0].toFixed(1)}" cy="${last[1].toFixed(1)}" r="2.3" fill="${color}" stroke="#fff" stroke-width="1.1"/>
    </svg>`;
  }

  function gaugeHTML(ratio) {
    const v = Math.max(0, Math.min(100, ratio));
    return `<div class="gauge">
      <div class="gauge-head"><span>전세가율</span><b>${ratio}%</b></div>
      <div class="gauge-track"><i style="width:${v}%"></i><em style="left:${v}%"></em></div>
    </div>`;
  }

  function cardHTML(c, ev) {
    const regCls = c.reg_type === "toheo" ? "b-toheo" : c.reg_type === "reg" ? "b-reg" : "b-free";
    const stCls = ev.status === "ok" ? "b-ok" : ev.status === "near" ? "b-near" : ev.status === "toheo-no" ? "b-toheo" : "b-over";
    const fav = FAVS.has(c.id);
    const inCmp = state.compare.includes(c.id);
    const plan = ev.plan || cashPlan(c, ev);
    const chg = c.chg12 >= 0 ? `+${pct(c.chg12, 1)}%` : `${pct(c.chg12, 1)}%`;
    const sel = state.selected === c.id ? " selected" : "";

    let priceLine = fmtShort(ev.price);
    let subLine;
    if (state.mode === "gap") {
      priceLine = c.toheo ? fmtShort(ev.price) : fmtShort(ev.gapNeed);
      subLine = c.toheo
        ? `<span class="pc-note bad">실거주 2년 의무</span>`
        : `<span class="pc-note">전세 ${fmtShort(ev.jeonse)}</span>`;
    } else {
      const m = plan && plan.monthly ? plan.monthly : ev.monthly;
      subLine = `<span class="pc-note">월 <b>${m.toLocaleString("ko-KR")}</b>만</span>`;
    }

    return `
      <article class="pcard${sel}" data-id="${c.id}" tabindex="0" role="button" aria-label="${c.name} 상세 보기">
        <div class="pc-top">
          <div class="pc-badges">
            <span class="badge ${regCls}">${c.reg_label}</span>
            <span class="badge ${stCls}">${ev.label}</span>
          </div>
          <button class="heart${fav ? " on" : ""}" data-fav="${c.id}" aria-pressed="${fav}" aria-label="찜하기">
            <svg viewBox="0 0 24 24" fill="${fav ? "currentColor" : "none"}" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M12 20s-7-4.4-7-9.2A4.1 4.1 0 0112 8a4.1 4.1 0 017 2.8C19 15.6 12 20 12 20z"></path>
            </svg>
          </button>
        </div>

        <div class="pc-head">
          <h3 class="pc-name">${c.name}</h3>
          <div class="pc-price-wrap">
            <div class="pc-price mono">${priceLine}${sizeIsEst(c) ? '<span class="pc-est">추정</span>' : ""}</div>
            <div class="pc-price-k">${state.mode === "gap" && !c.toheo ? "필요 갭" : sizeAreaLabel(c)}</div>
          </div>
        </div>

        <div class="pc-meta">${c.district} ${c.dong} · ${c.year}년 · ${c.units.toLocaleString("ko-KR")}세대</div>

        <div class="pc-mid">
          <div class="pc-spark">
            ${sparkSVG(c)}
            <div class="pc-spark-k"><b class="${c.chg12 >= 0 ? "up" : "down"}">${chg}</b><span>12개월</span></div>
          </div>
          ${gaugeHTML(c.jeonse_ratio)}
        </div>

        ${v6TagsHTML(c)}

        <div class="pc-foot">
          <div class="pc-facts">
            ${subLine}
            ${plan && state.mode !== "gap" ? `<span class="pc-note">취득세·복비 <b>${fmtMoney(plan.closing)}</b></span>` : ""}
            ${plan && state.mode === "gap" ? `<span class="pc-note">총 필요 <b>${fmtShort(plan.total)}</b></span>` : ""}
            <span class="pc-station">${c.station}</span>
          </div>
          <button class="cmp-chip${inCmp ? " on" : ""}" data-cmp="${c.id}" aria-pressed="${inCmp}">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true">
              ${inCmp ? '<path d="M20 6L9 17l-5-5"></path>' : '<path d="M12 5v14M5 12h14"></path>'}
            </svg>
            ${inCmp ? "담김" : "비교"}
          </button>
        </div>
      </article>`;
  }

  const sizeLabel = () => SIZES[state.size].label;
  const sizeAreaLabel = (c) => (c && c["a" + state.size.slice(1)]) || SIZES[state.size].area;
  const sizeIsEst = (c) => !!c && (c.src === "환산" || !!(c.est && c.est.indexOf(state.size) >= 0));

  /* v6 핵심 지표 — 최고가 대비 · 3개월 거래량 (국토부 실거래 신고 정리 스냅샷) */
  function v6TagsHTML(c) {
    const m = c.m;
    if (!m) return "";
    const ratio = m.ratio;
    const cls = ratio >= 100 ? "sin" : ratio >= 90 ? "mid" : "low";
    const label = ratio >= 100 ? `🔥 신고가 ${pct(ratio, 1)}%` : `최고가 대비 ${pct(ratio, 1)}%`;
    return `<div class="pc-v6" title="${esc(m.danji || c.name)} ${esc(m.type)}㎡ · ${esc(m.as_of || "")} 실거래 기준">
      <span class="v6-chip ${cls}">${label}</span>
      ${m.vol3m !== null && m.vol3m !== undefined ? `<span class="v6-chip">3개월 <b>${m.vol3m}</b>건</span>` : ""}
      ${m.peak ? `<span class="v6-note">역대최고 ${fmtShort(m.peak)}</span>` : ""}
    </div>`;
  }

  function renderList() {
    const rows = scoredList();
    const okCount = rows.filter((r) => r.ev.status === "ok").length;
    const verb = state.mode === "gap" ? "갭투자 가능" : "매수 가능";
    $("listTitle").innerHTML = `${verb} <b>${okCount}</b>곳`;
    $("listCount").textContent = `전체 ${rows.length}곳 · ${sizeLabel()} 기준`;
    $("peekTitle").textContent = `${verb} ${okCount}곳`;
    $("peekSub").textContent = BUDGETS
      ? (state.mode === "gap" ? `갭 기준 ${fmtShort(state.cash)}` : `예산 ${fmtShort(BUDGETS.metro_nonreg.max_price)}`)
      : "예산 계산 중";

    renderActiveFilters();

    const el = $("aptList");
    CARD_EL.clear();
    if (!rows.length) {
      el.innerHTML = `<div class="empty">
        <b>${sizeLabel()} 단지가 여기에 없습니다</b>
        <p>${SIZES[state.size].area} 실거래가 확인된 단지만 보여 줍니다. 평수를 바꾸거나 지역을 넓혀 보세요.</p>
        <div class="empty-chips">${["송도", "반포", "잠실", "판교", "분당"].map((t) => `<button data-q="${t}">${t}</button>`).join("")}</div>
      </div>`;
      el.querySelectorAll("[data-q]").forEach((b) => {
        b.addEventListener("click", () => {
          state.zone = "all";
          store.set("zone", state.zone);
          state.q = b.dataset.q;
          $("searchInput").value = state.q;
          $("searchClear").hidden = false;
          renderZoneChips();
          renderAll();
          fitZone();
        });
      });
      renderMarkers();
      return;
    }

    el.innerHTML = rows.map(({ c, ev }) => cardHTML(c, ev)).join("");
    el.querySelectorAll(".pcard").forEach((card) => {
      const id = card.dataset.id;
      CARD_EL.set(id, card);
      card.addEventListener("click", (e) => {
        if (e.target.closest("[data-fav]") || e.target.closest("[data-cmp]")) return;
        openDetail(id, true);
      });
      card.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openDetail(id, true); }
      });
      card.addEventListener("mouseenter", () => setHot(id));
      card.addEventListener("mouseleave", () => setHot(null));
      card.addEventListener("focus", () => setHot(id));
      card.addEventListener("blur", () => setHot(null));
    });
    el.querySelectorAll("[data-fav]").forEach((b) => {
      b.addEventListener("click", (e) => { e.stopPropagation(); toggleFav(b.dataset.fav); });
    });
    el.querySelectorAll("[data-cmp]").forEach((b) => {
      b.addEventListener("click", (e) => { e.stopPropagation(); toggleCompare(b.dataset.cmp); });
    });

    renderMarkers();
  }

  function renderActiveFilters() {
    const chips = [];
    if (state.q.trim()) chips.push(`<button class="fchip" data-clear="q">“${esc(state.q.trim())}”<i>×</i></button>`);
    if (state.noReg) chips.push(`<button class="fchip" data-clear="noReg">규제 제외<i>×</i></button>`);
    if (state.noToheo) chips.push(`<button class="fchip" data-clear="noToheo">토허제 제외<i>×</i></button>`);
    if (state.favOnly) chips.push(`<button class="fchip" data-clear="favOnly">찜만<i>×</i></button>`);
    const el = $("activeFilters");
    el.innerHTML = chips.length
      ? chips.join("")
      : `<span class="fhint">${state.view === "presale" ? "카드를 눌러 분양 정보·자금계획 · 하트로 찜" : state.view === "daily" ? "카드를 눌러 신고가·학군·용적률까지 확인" : "카드를 눌러 상세 · 하트로 찜 · 비교로 1:1 대조"}</span>`;
    el.querySelectorAll("[data-clear]").forEach((b) => {
      b.addEventListener("click", () => {
        const k = b.dataset.clear;
        if (k === "q") { state.q = ""; $("searchInput").value = ""; $("searchClear").hidden = true; }
        else if (k === "noReg") { state.noReg = false; store.set("noReg", false); syncToggles(); }
        else if (k === "noToheo") { state.noToheo = false; store.set("noToheo", false); syncToggles(); }
        else if (k === "favOnly") { state.favOnly = false; store.set("favOnly", false); syncToggles(); }
        renderAll();
      });
    });
  }

  const esc = (s) => String(s).replace(/[&<>"]/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[m]));

  /* ── 지도 ──────────────────────────────────────────────── */
  function initMap() {
    MAP = L.map("map", {
      zoomControl: true,
      attributionControl: true,
      minZoom: 6,
      maxZoom: 18,
      zoomSnap: 0.5,
      zoomDelta: 0.5,
      wheelPxPerZoomLevel: 100,
      worldCopyJump: true,
    }).setView([36.4, 127.8], 7);

    /* 지도 톤: OSM 원색을 저채도·고휘도로 눌러 Zillow/Redfin식 라이트 맵으로 */
    const FALLBACKS = [
      {
        url: "https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}",
        opts: { maxZoom: 19, attribution: 'Tiles &copy; Esri' },
      },
    ];
    let layerIdx = 0;
    let tileErrors = 0;
    const base = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19,
      crossOrigin: true,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    }).addTo(MAP);
    base.on("tileerror", () => {
      tileErrors += 1;
      if (tileErrors >= 4 && layerIdx < FALLBACKS.length) {
        const spec = FALLBACKS[layerIdx++];
        MAP.removeLayer(base);
        L.tileLayer(spec.url, spec.opts).addTo(MAP);
      }
    });

    MAP.on("zoomend", () => {
      const z = MAP.getZoom();
      $("mapPane").classList.toggle("map--detail", z >= 13);
      scheduleDeclutter();
    });
    MAP.on("moveend", scheduleDeclutter);

    MAP.on("click", () => {
      if (state.selected) closeDetail();
      else if (isMobile()) setSheet(0.30);
    });

    L.control.scale({ position: "bottomright", imperial: false, maxWidth: 90 }).addTo(MAP);
  }

  function initRegions() {
    if (!DATA.regions || !DATA.regions.features) return;
    REGION_LAYER = L.geoJSON(DATA.regions, {
      style: (f) => {
        const toheo = f.properties.level === "toheo";
        return {
          color: toheo ? "#DC2626" : "#D97706",
          weight: 1.4,
          opacity: 0.6,
          fillColor: toheo ? "#DC2626" : "#D97706",
          fillOpacity: toheo ? 0.10 : 0.075,
          interactive: true,
        };
      },
      onEachFeature: (f, layer) => {
        const p = f.properties;
        const label = p.level === "toheo" ? "토허제 · 투기과열지구" : "규제지역 (LTV 40%)";
        layer.bindTooltip(`<b>${p.name}</b><br>${label}`, {
          className: "region-tip", sticky: true, direction: "top", opacity: 1,
        });
        layer.on("mouseover", () => layer.setStyle({ fillOpacity: p.level === "toheo" ? 0.18 : 0.15 }));
        layer.on("mouseout", () => layer.setStyle({ fillOpacity: p.level === "toheo" ? 0.10 : 0.075 }));
        layer.on("click", (e) => {
          L.DomEvent.stopPropagation(e);
          MAP.fitBounds(layer.getBounds(), { padding: [36, 36], maxZoom: 14 });
        });
      },
    }).addTo(MAP);
  }

  function pinHTML(c, ev, hot, selected) {
    let text;
    if (state.mode === "gap") text = c.toheo ? "토허제" : "갭 " + fmtShort(ev.gapNeed);
    else text = fmtShort(ev.price);
    const cls = ["pin", `pin--${ev.status}`];
    if (selected) cls.push("selected");
    if (hot) cls.push("is-hot");
    return `<div class="${cls.join(" ")}" data-pin="${c.id}">
      <span class="pin-body"><span class="pin-price">${text}</span></span>
      <span class="pin-tail"></span>
      <span class="pin-name">${c.name}</span>
    </div>`;
  }

  const zOrder = { ok: 400, near: 300, over: 200, "toheo-no": 100 };

  function renderMarkers() {
    if (!MAP) return;
    if (state.view === "daily") {
      MARKERS.forEach((marker, id) => { MAP.removeLayer(marker); MARKERS.delete(id); });
      P_MARKERS.forEach((marker, id) => { MAP.removeLayer(marker); P_MARKERS.delete(id); });
      renderDailyMarkers();
      return;
    }
    D_MARKERS.forEach((marker, id) => { MAP.removeLayer(marker); D_MARKERS.delete(id); });
    if (state.view === "presale") {
      MARKERS.forEach((marker, id) => { MAP.removeLayer(marker); MARKERS.delete(id); });
      renderPresaleMarkers();
      return;
    }
    P_MARKERS.forEach((marker, id) => { MAP.removeLayer(marker); P_MARKERS.delete(id); });
    const rows = filterRows();
    const seen = new Set();

    rows.forEach((c) => {
      const ev = evalComplex(c);
      const hot = state.hot === c.id;
      const selected = state.selected === c.id;
      const text = state.mode === "gap"
        ? (c.toheo ? "토허제" : "갭 " + fmtShort(ev.gapNeed))
        : fmtShort(ev.price);
      const html = pinHTML(c, ev, hot, selected);
      const sig = `${ev.status}|${hot}|${selected}|${text}`;
      let marker = MARKERS.get(c.id);
      if (!marker) {
        marker = L.marker([c.lat, c.lng], {
          icon: L.divIcon({ className: "pin-wrap", html, iconSize: [0, 0], iconAnchor: [0, 0] }),
          riseOnHover: true,
          keyboard: false,
        });
        marker._c = c;
        marker._sig = sig;
        marker.on("click", (e) => {
          L.DomEvent.stopPropagation(e);
          openDetail(c.id, true);
        });
        marker.on("mouseover", () => setHot(c.id, "map"));
        marker.on("mouseout", () => setHot(null, "map"));
        marker.addTo(MAP);
        MARKERS.set(c.id, marker);
      } else {
        marker._c = c;
        if (marker._sig !== sig) {
          marker._sig = sig;
          marker.setIcon(L.divIcon({ className: "pin-wrap", html, iconSize: [0, 0], iconAnchor: [0, 0] }));
        }
      }
      marker.setZIndexOffset(selected ? 900 : (hot ? 800 : (zOrder[ev.status] || 0)));
      seen.add(c.id);
    });

    MARKERS.forEach((marker, id) => {
      if (!seen.has(id)) { MAP.removeLayer(marker); MARKERS.delete(id); }
    });

    scheduleDeclutter();
  }

  let hotRaf = 0;
  function setHot(id, from) {
    if (state.hot === id) return;
    state.hot = id;
    CARD_EL.forEach((el, cid) => el.classList.toggle("is-hot", cid === id));
    MARKERS.forEach((marker, cid) => {
      const root = marker.getElement();
      const pin = root && root.firstElementChild;
      if (pin) pin.classList.toggle("is-hot", cid === id);
      if (cid === id) marker.setZIndexOffset(800);
    });
    if (id && from === "map") {
      const card = CARD_EL.get(id);
      if (card) {
        const box = card.getBoundingClientRect();
        const pane = $("sideScroll").getBoundingClientRect();
        if (box.top < pane.top + 40 || box.bottom > pane.bottom - 8) {
          card.scrollIntoView({ block: "nearest", behavior: "smooth" });
        }
      }
    }
    scheduleDeclutter();
  }

  /* 말풍선 겹침 정리 */
  let declutterRaf = 0;
  function scheduleDeclutter() {
    if (declutterRaf) return;
    declutterRaf = requestAnimationFrame(() => {
      declutterRaf = 0;
      if (state.view === "presale") declutterPresale();
      else if (state.view === "daily") declutterDaily();
      else declutter();
    });
  }

  function declutterDaily() {
    if (!MAP) return;
    const items = [];
    D_MARKERS.forEach((marker, id) => {
      const r = marker._r;
      if (!r) return;
      const c = findComplexByName(r.name);
      if (!c) return;
      const p = MAP.latLngToContainerPoint([c.lat, c.lng]);
      const text = fmtShort(r.price);
      items.push({
        marker, r, x: p.x, y: p.y,
        w: Math.max(46, text.length * 7.6 + 20), h: 32,
        prio: (state.selected === "d:" + id || state.hot === "d:" + id ? -1000 : 0)
          + (r.sin ? 0 : 20) + Math.max(0, 99 - (r.price || 0) / 100000),
      });
    });
    items.sort((a, b) => a.prio - b.prio);
    const placed = [];
    items.forEach((it) => {
      const box = { l: it.x - it.w / 2, r: it.x + it.w / 2, t: it.y - it.h, b: it.y + 2 };
      const force = state.selected === "d:" + it.r.id || state.hot === "d:" + it.r.id;
      const hit = placed.some((o) => overlapRatio(box, o) > 0.3);
      const el = it.marker.getElement();
      if (el) el.classList.toggle("pin--hidden", hit && !force);
      if (!hit || force) placed.push(box);
    });
  }

  function declutterPresale() {
    if (!MAP) return;
    const zoom = MAP.getZoom();
    const items = [];
    P_MARKERS.forEach((marker, id) => {
      const c = marker._c;
      if (!c) return;
      const p = MAP.latLngToContainerPoint([c.lat, c.lng]);
      const text = fmtShort(c.price);
      const d = psDday(c);
      items.push({
        marker, c, x: p.x, y: p.y,
        w: Math.max(56, text.length * 7.6 + 34),
        h: zoom >= 12 ? 44 : 28,
        prio: (state.psSelected === id || state.hot === id ? -1000 : 0) + (d === null ? 900 : d) + (c.price / 1000000),
      });
    });
    items.sort((a, b) => a.prio - b.prio);
    const placed = [];
    items.forEach((it) => {
      const box = { l: it.x - it.w / 2, r: it.x + it.w / 2, t: it.y - it.h, b: it.y + 2 };
      const hit = placed.some((o) => !(box.r < o.l || box.l > o.r || box.b < o.t || box.t > o.b));
      const force = state.psSelected === it.c.id || state.hot === it.c.id;
      const el = it.marker.getElement();
      if (el) el.classList.toggle("pin--hidden", hit && !force);
      if (!hit || force) placed.push(box);
    });
  }

  function overlapRatio(a, b) {
    const w = Math.min(a.r, b.r) - Math.max(a.l, b.l);
    const h = Math.min(a.b, b.b) - Math.max(a.t, b.t);
    if (w <= 0 || h <= 0) return 0;
    const area = Math.min((a.r - a.l) * (a.b - a.t), (b.r - b.l) * (b.b - b.t)) || 1;
    return (w * h) / area;
  }

  function declutter() {
    if (!MAP) return;
    const zoom = MAP.getZoom();
    const rank = { ok: 0, near: 1, over: 2, "toheo-no": 3 };
    const focused = state.zone !== "all" || !!state.q.trim();
    /* 확대했거나 권역·검색으로 좁혔을 때는 겹쳐도 거의 그대로 보여 준다 (호갱노노식 밀도) */
    const limit = zoom >= 12 || focused ? 0.75 : (zoom >= 10 ? 0.45 : 0.3);
    const items = [];
    MARKERS.forEach((marker, id) => {
      const c = marker._c;
      if (!c) return;
      const ev = evalComplex(c);
      if (!ev) return;
      const p = MAP.latLngToContainerPoint([c.lat, c.lng]);
      const text = state.mode === "gap" ? (c.toheo ? "토허제" : "갭 " + fmtShort(ev.gapNeed)) : fmtShort(ev.price);
      const compact = MARKERS.size >= 14 && zoom < 15;
      items.push({
        marker, ev, c, x: p.x, y: p.y,
        w: Math.max(compact ? 34 : 46, text.length * (compact ? 7 : 8.6) + (compact ? 14 : 22)),
        h: zoom >= 13 ? 44 : 28,
        prio: (state.selected === id || state.hot === id ? -1000 : 0) + rank[ev.status] * 100 + Math.min(99, ev.price / 100000 * 99),
      });
    });
    items.sort((a, b) => a.prio - b.prio);
    const placed = [];
    items.forEach((it) => {
      const box = { l: it.x - it.w / 2, r: it.x + it.w / 2, t: it.y - it.h, b: it.y + 2 };
      const force = state.selected === it.c.id || state.hot === it.c.id;
      const hit = placed.some((o) => overlapRatio(box, o) > limit);
      const el = it.marker.getElement();
      if (el) el.classList.toggle("pin--hidden", hit && !force);
      if (!hit || force) placed.push(box);
    });
    const pane = $("mapPane");
    if (pane) pane.classList.toggle("pins-compact", MARKERS.size >= 14 && zoom < 15);
  }

  function fitZone(animate = true) {
    if (!MAP) return;
    if (state.view === "daily") {
      const pts = dailyRows().map((r) => findComplexByName(r.name)).filter(Boolean).map((c) => [c.lat, c.lng]);
      if (!pts.length) return;
      const mapH = MAP.getSize().y || 1;
      const bottomPad = isMobile() ? Math.round(Math.min(viewportH() * 0.42, mapH * 0.46)) : 56;
      MAP.fitBounds(L.latLngBounds(pts), {
        paddingTopLeft: [isMobile() ? 16 : 64, 84],
        paddingBottomRight: [isMobile() ? 16 : 56, bottomPad],
        maxZoom: 15,
        animate,
      });
      return;
    }
    if (state.view === "presale") {
      const rows = filterPresales();
      if (!rows.length) return;
      const mapH = MAP.getSize().y || 1;
      const bottomPad = isMobile() ? Math.round(Math.min(viewportH() * 0.42, mapH * 0.46)) : 56;
      MAP.fitBounds(L.latLngBounds(rows.map((c) => [c.lat, c.lng])), {
        paddingTopLeft: [isMobile() ? 16 : 64, 84],
        paddingBottomRight: [isMobile() ? 16 : 56, bottomPad],
        maxZoom: 8,
        animate,
      });
      return;
    }
    const rows = filterRows();
    const src = rows.length ? rows : DATA.complexes.filter(zoneMatch);
    if (!src.length) return;
    const pts = src.map((c) => [c.lat, c.lng]);
    const mapH = MAP.getSize().y || 1;
    const bottomPad = isMobile() ? Math.round(Math.min(viewportH() * 0.42, mapH * 0.46)) : 56;
    const bounds = L.latLngBounds(pts);
    MAP.fitBounds(bounds, {
      paddingTopLeft: [isMobile() ? 16 : 64, 84],
      paddingBottomRight: [isMobile() ? 16 : 56, bottomPad],
      maxZoom: state.zone === "all" ? 8 : (state.zone === "songdo" ? 14.5 : 14),
      animate,
    });
  }

  function flyToComplex(c) {
    if (!MAP) return;
    const targetZoom = Math.max(MAP.getZoom(), 14);
    const bottomPad = isMobile() ? viewportH() * 0.5 : 110;
    const pt = MAP.project([c.lat, c.lng], targetZoom);
    pt.y += bottomPad / 2 - 40;
    const target = MAP.unproject(pt, targetZoom);
    MAP.flyTo(target, targetZoom, { duration: 0.55 });
  }

  /* ── 상세 패널 ─────────────────────────────────────────── */
  const ICON = {
    check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6L9 17l-5-5"></path></svg>',
    alert: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M12 8v5M12 16.4v.6"></path><path d="M10.3 3.9L2.5 17.4A1.8 1.8 0 004 20h16a1.8 1.8 0 001.5-2.6L13.7 3.9a1.9 1.9 0 00-3.4 0z"></path></svg>',
    back: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M15 6l-6 6 6 6"></path></svg>',
    ext: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" aria-hidden="true"><path d="M7 17L17 7M9 7h8v8"></path></svg>',
    heart: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20s-7-4.4-7-9.2A4.1 4.1 0 0112 8a4.1 4.1 0 017 2.8C19 15.6 12 20 12 20z"></path></svg>',
  };

  function trendChart(c) {
    const vals = c.trend || [];
    if (!vals.length) return "";
    const w = 320, h = 104, padL = 6, padR = 6, padT = 12, padB = 20;
    const min = Math.min(...vals), max = Math.max(...vals);
    const span = max - min || 0.01;
    const pts = vals.map((v, i) => {
      const x = padL + (i / (vals.length - 1)) * (w - padL - padR);
      const y = padT + (1 - (v - min) / span) * (h - padT - padB);
      return [x, y];
    });
    const d = pts.map((p, i) => `${i ? "L" : "M"}${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join(" ");
    const area = `${d} L${pts[pts.length - 1][0].toFixed(1)} ${h - padB} L${pts[0][0].toFixed(1)} ${h - padB} Z`;
    const up = c.chg12 >= 0;
    const color = up ? "#F37021" : "#8A94A6";
    const gid = `hf-tc-${++sparkSeq}`;
    const last = pts[pts.length - 1];
    const first = pts[0];
    return `<div class="trend">
      <div class="trend-head">
        <span class="trend-k">최근 12개월 가격 흐름</span>
        <span class="trend-chg ${up ? "up" : "down"}">${up ? "+" : ""}${pct(c.chg12, 1)}%</span>
      </div>
      <svg viewBox="0 0 ${w} ${h}" class="trend-svg" role="img" aria-label="최근 12개월 가격 흐름">
        <defs><linearGradient id="${gid}" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="${color}" stop-opacity=".22"/><stop offset="100%" stop-color="${color}" stop-opacity="0"/>
        </linearGradient></defs>
        ${[0.25, 0.5, 0.75].map((r) => `<line x1="${padL}" x2="${w - padR}" y1="${padT + r * (h - padT - padB)}" y2="${padT + r * (h - padT - padB)}" stroke="#E7E1D8" stroke-width="1" stroke-dasharray="2 4"/>`).join("")}
        <path d="${area}" fill="url(#${gid})"/>
        <path d="${d}" fill="none" stroke="${color}" stroke-width="1.9" stroke-linejoin="round" stroke-linecap="round"/>
        <circle cx="${first[0].toFixed(1)}" cy="${first[1].toFixed(1)}" r="2.2" fill="#fff" stroke="${color}" stroke-width="1.4"/>
        <circle cx="${last[0].toFixed(1)}" cy="${last[1].toFixed(1)}" r="3.2" fill="${color}" stroke="#fff" stroke-width="1.6"/>
        <text x="${padL}" y="${h - 5}" class="trend-axis">12개월 전</text>
        <text x="${w - padR}" y="${h - 5}" class="trend-axis end">${c.trade_date}</text>
      </svg>
      <p class="trend-note">한국부동산원 2026.11 4주 주간 매매가격지수의 ${c.district} 흐름을 이 단지 실거래가에 맞춰 늘린 추정 곡선입니다. 마지막 점이 실제 실거래가 ${fmtEok(c[state.size])}.</p>
    </div>`;
  }

  function sizeTableHTML(c) {
    const rows = SIZE_KEYS.map((k) => {
      const p = priceOf(c, k);
      const on = k === state.size;
      const est = c.src === "환산" || !!(c.est && c.est.indexOf(k) >= 0);
      const area = c["a" + k.slice(1)] || SIZES[k].area;
      return `<button class="sz-row${on ? " on" : ""}${p ? "" : " off"}" data-sz="${k}" ${p ? "" : "disabled"}>
        <span class="sz-k">${SIZES[k].label}</span>
        <span class="sz-a">${area}</span>
        <span class="sz-v mono">${p ? fmtEok(p) : "거래 없음"}${p && est ? '<i class="sz-est">추정</i>' : ""}</span>
      </button>`;
    }).join("");
    return `<div class="size-table" role="group" aria-label="평형별 시세">${rows}</div>`;
  }

  function cashCardHTML(c, ev, plan) {
    if (!plan) return "";
    const k = plan.costs;
    const isGap = state.mode === "gap";
    const shortTxt = plan.spare >= 0
      ? `보유현금 대비 <b class="ok">${fmtMoney(plan.spare)} 여유</b>`
      : `보유현금 대비 <b class="bad">${fmtMoney(-plan.spare)} 부족</b>`;
    const lines = isGap ? `
      <li><span>전세 승계 필요 갭</span><b>${fmtEok(ev.gapNeed)}</b></li>
      <li><span>취득세 ${pct(k.tax_rate, 2)}% <em>생애최초 감면 ${fmtMoney(k.relief)}</em></span><b>${fmtMoney(k.acq)}</b></li>
      <li><span>지방교육세 0.1%p</span><b>${fmtMoney(k.edu)}</b></li>
      <li><span>중개보수 상한 ${pct(k.broker_rate, 1)}% <em>VAT 포함</em></span><b>${fmtMoney(k.broker + k.vat)}</b></li>
    ` : `
      <li><span>계약금·잔금 (자기자본)</span><b>${fmtEok(plan.equity)}</b></li>
      <li><span>취득세 ${pct(k.tax_rate, 2)}% <em>생애최초 감면 ${fmtMoney(k.relief)}</em></span><b>${fmtMoney(k.acq)}</b></li>
      <li><span>지방교육세 0.1%p</span><b>${fmtMoney(k.edu)}</b></li>
      <li><span>중개보수 상한 ${pct(k.broker_rate, 1)}% <em>VAT 포함</em></span><b>${fmtMoney(k.broker + k.vat)}</b></li>
    `;
    return `<section class="cashcard">
      <div class="cash-top">
        <div>
          <div class="cash-k">총 필요 현금 <em>Cash to close</em></div>
          <div class="cash-v mono">${fmtEok(plan.total)}</div>
        </div>
        <div class="cash-side">
          <div class="cash-side-k">${isGap ? "보유현금" : (plan.capped ? "대출 가능" : "예상 대출")}</div>
          <div class="cash-side-v mono">${isGap ? fmtShort(state.cash) : fmtEok(plan.capped ? plan.loanAllowed : plan.loan)}</div>
        </div>
      </div>
      <div class="cash-sub">${shortTxt} <span class="cash-rate">· 거래비용 ${pct(k.closing_rate, 2)}%</span></div>
      <ul class="cash-lines">${lines}</ul>
      ${!isGap ? `<div class="cash-foot">월 원리금 <b class="mono">${plan.monthly.toLocaleString("ko-KR")}만</b> · ${state.years}년 · ${state.baseRate.toFixed(1)}%
        ${plan.capped ? ` · <b class="cap-warn">대출한도 초과 ${fmtEok(plan.loan - plan.loanLimit)}</b>` : ` · 대출한도 ${fmtEok(plan.loanLimit)}`}</div>` : ""}
    </section>`;
  }

  function openDetail(id, fromList) {
    const c = DATA.complexes.find((x) => x.id === id);
    if (!c) return;
    if (!priceOf(c, state.size)) {
      const alt = SIZE_KEYS.find((k) => priceOf(c, k));
      if (!alt) return;
      state.size = alt;
      store.set("size", state.size);
      renderHeader();
      renderList();
      renderMarkers();
    }
    state.selected = id;
    state.psSelected = null;
    state.detailTab = "info";
    const ev = evalComplex(c);
    renderMarkers();
    document.querySelectorAll(".pcard").forEach((row) => row.classList.toggle("selected", row.dataset.id === id));
    renderDetail(c, ev);
    $("detailPanel").classList.add("open");
    if (isMobile()) setSheet(0.97);
    if (fromList || isMobile()) flyToComplex(c);
    const scroller = $("detailPanel").querySelector(".detail-body");
    if (scroller) scroller.scrollTop = 0;
  }

  function closeDetail() {
    state.selected = null;
    state.psSelected = null;
    $("detailPanel").classList.remove("open");
    renderMarkers();
    document.querySelectorAll(".pcard").forEach((row) => row.classList.remove("selected"));
    document.querySelectorAll(".drow").forEach((row) => row.classList.remove("selected"));
    if (isMobile()) setSheet(0.56);
  }

  function renderDetail(c, ev) {
    const regCls = c.reg_type === "toheo" ? "b-toheo" : c.reg_type === "reg" ? "b-reg" : "b-free";
    const stCls = ev.status === "ok" ? "b-ok" : ev.status === "near" ? "b-near" : ev.status === "toheo-no" ? "b-toheo" : "b-over";
    const sizeTable = sizeTableHTML(c);
    const plan = ev.plan || cashPlan(c, ev);
    const fav = FAVS.has(c.id);
    const inCmp = state.compare.includes(c.id);
    let bannerCls = "warn", bannerText = "";

    if (state.mode === "gap") {
      if (c.toheo) {
        bannerCls = "bad";
        bannerText = `토지거래허가구역(${c.district})입니다. 매수 시 2년 실거주 의무가 붙어 전세 승계 갭투자가 원칙적으로 불가합니다.`;
      } else if (ev.diff <= 0) {
        bannerCls = "ok";
        bannerText = `보유 현금 ${fmtEok(state.cash)}으로 갭투자 가능합니다. 필요 갭 ${fmtEok(ev.gapNeed)}, 취득세·복비 포함 총 ${fmtEok(plan ? plan.total : ev.gapNeed)}.`;
      } else {
        bannerText = `갭투자에 현금 ${fmtEok(ev.diff)}이 더 필요합니다. (매매 ${fmtEok(ev.price)} − 전세 ${fmtEok(ev.jeonse)})`;
      }
    } else if (ev.status === "ok" && plan && plan.short > 1) {
      bannerCls = "warn";
      bannerText = `예산 범위 안이지만 취득세·복비까지 넣으면 현금 ${fmtMoney(plan.short)}이 부족합니다. 대출한도 ${fmtEok(plan.loanLimit)} 기준 총 필요 현금 ${fmtEok(plan.total)} (보유 ${fmtEok(state.cash)}).`;
    } else if (ev.status === "ok") {
      bannerCls = "ok";
      bannerText = `내 조건으로 매수 가능합니다. 대출 ${fmtEok(plan ? plan.loan : ev.needLoan)} 기준 월 원리금 약 ${(plan ? plan.monthly : ev.monthly).toLocaleString("ko-KR")}만원. 취득세·복비 포함 총 필요 현금 ${fmtEok(plan ? plan.total : ev.price - ev.needLoan)}.`;
    } else {
      bannerText = `이 지역 예산 한도(${fmtEok(ev.scope.max_price)})보다 ${fmtEok(ev.diff)} 높습니다. 병목: ${ev.scope.bottleneck}.`;
    }

    const cells = state.mode === "gap" ? `
      <div class="dcell key"><div class="k">${sizeLabel()} 실거래</div><div class="v mono">${fmtEok(ev.price)}</div></div>
      <div class="dcell key"><div class="k">전세 끼고 필요 갭</div><div class="v mono">${fmtEok(ev.gapNeed)}</div></div>
      <div class="dcell"><div class="k">추정 전세 (${c.jeonse_ratio}%)</div><div class="v mono">${fmtEok(ev.jeonse)}</div></div>
      <div class="dcell"><div class="k">보유현금 대비</div><div class="v mono">${ev.diff <= 0 ? "여유 " + fmtShort(-ev.diff) : "부족 " + fmtShort(ev.diff)}</div></div>
      <div class="dcell"><div class="k">실거주 의무</div><div class="v" style="font-size:13px">${c.toheo ? "2년 (토허제)" : "없음"}</div></div>`
      : `
      <div class="dcell key"><div class="k">${sizeLabel()} 실거래</div><div class="v mono">${fmtEok(ev.price)}</div></div>
      <div class="dcell key"><div class="k">필요 대출</div><div class="v mono">${fmtEok(plan ? plan.loan : ev.needLoan)}${plan && plan.capped ? `<small>한도 초과</small>` : ""}</div></div>
      <div class="dcell"><div class="k">추정 전세 (${c.jeonse_ratio}%)</div><div class="v mono">${fmtEok(ev.jeonse)}</div></div>
      <div class="dcell"><div class="k">전세 끼고 갭</div><div class="v mono">${fmtEok(ev.gapNeed)}</div></div>
      <div class="dcell"><div class="k">월 원리금 (${state.years}년 · ${state.baseRate.toFixed(1)}%)</div><div class="v mono">${(plan ? plan.monthly : ev.monthly).toLocaleString("ko-KR")}만</div></div>
      ${c.m ? `<div class="dcell key"><div class="k">최고가 대비 · ${esc(c.m.type)}㎡</div><div class="v mono">${pct(c.m.ratio, 1)}% <small>역대최고 ${fmtShort(c.m.peak)}</small></div></div>
      <div class="dcell"><div class="k">3개월 거래량</div><div class="v mono">${c.m.vol3m !== null && c.m.vol3m !== undefined ? c.m.vol3m + "건" : "—"}</div></div>` : ""}
      <div class="dcell wide"><div class="k">이 지역 예산 한도</div><div class="v mono">${fmtEok(ev.scope.max_price)} <small>${ev.scope.bottleneck}</small></div></div>`;

    const lat = c.lat.toFixed(6);
    const lng = c.lng.toFixed(6);
    const kakao = `https://map.kakao.com/link/map/${encodeURIComponent(c.name)},${lat},${lng}`;
    const naver = `https://land.naver.com/search/search.naver?query=${encodeURIComponent(c.name + " " + c.dong)}`;
    const google = `https://www.google.com/maps/search/?api=1&query=${lat},${lng}`;

    $("detailPanel").innerHTML = `
      <div class="detail-head">
        <button class="icon-btn d-back" id="detailClose" aria-label="목록으로 돌아가기">${ICON.back}</button>
        <div class="detail-head-main">
          <div class="badges">
            <span class="badge ${regCls}">${c.reg_label}</span>
            <span class="badge b-free">${c.trade_date} 실거래</span>
            <span class="badge ${stCls}">${ev.label}</span>
          </div>
          <div class="detail-title">${c.name}</div>
          <div class="detail-meta">${c.region} ${c.district} ${c.dong} · ${c.year}년 · ${c.units.toLocaleString("ko-KR")}세대 · ${c.station}</div>
        </div>
        <div class="detail-actions">
          <button class="icon-btn${fav ? " is-fav" : ""}" id="detailFav" aria-pressed="${fav}" aria-label="찜하기">${ICON.heart}</button>
          <button class="icon-btn${inCmp ? " is-cmp" : ""}" id="detailCmp" aria-pressed="${inCmp}">${inCmp ? "담김" : "비교"}</button>
        </div>
      </div>
      ${detailTabsHTML(c.id)}
      <div class="detail-body">
        <div class="dt-pane" id="dtInfo"${state.detailTab === "story" ? " hidden" : ""}>
        <div class="banner ${bannerCls}">
          ${bannerCls === "ok" ? ICON.check : ICON.alert}
          <span>${bannerText}</span>
        </div>
        ${cashCardHTML(c, ev, plan)}
        <div class="section-label">평형별 시세 <em>${sizeIsEst(c) ? "환산 포함" : "실거래 기준"}</em></div>
        ${sizeTable}
        <div class="dgrid">${cells}</div>
        ${trendChart(c)}
        ${c.m ? `<div class="note v6-note-block"><b>최고가 대비 ${pct(c.m.ratio, 1)}%</b> · ${esc(c.m.type)}㎡ 최근 월 실거래 평균 ${fmtEok(c.m.now)} ÷ 역대 월 최고 ${fmtEok(c.m.peak)}${c.m.peak_month ? ` (${esc(c.m.peak_month)})` : ""} · 최근 3개월 전체 평형 ${c.m.vol3m}건. 국토교통부 실거래 신고분 정리 값(${esc(c.m.as_of || STATS_AS_OF || "2026.11")} 기준).</div>` : ""}
        <div class="note"><b>실거래 기록</b> · ${c.note} (${c.trade_date} 신고 기준)</div>
        <div class="section-label">지도에서 더 보기</div>
        <div class="link-row">
          <a class="link-btn primary" href="${kakao}" target="_blank" rel="noopener">카카오맵 ${ICON.ext}</a>
          <a class="link-btn" href="${naver}" target="_blank" rel="noopener">네이버부동산</a>
          <a class="link-btn" href="${google}" target="_blank" rel="noopener">구글맵</a>
        </div>
        <div class="rate-note">
          <b>산출 기준</b> · 2026년 12월 금융위원회 3단계 스트레스 DSR(수도권·규제지역 3.0%, 주기형 40% 반영) ·
          주담대 상한 6억/4억/2억 · LTV 규제지역 40%(생애최초 70%) · 신생아특례 DTI 60%·9억/4억 상한.<br>
          <b>취득세</b> · 1주택(무주택→1주택) 6억 이하 1% · 6~9억 누진 (2/3억−3)% · 9억 초과 3%, 지방교육세 0.1%p, 생애최초 최대 200만원 감면(무주택자).<br>
          <b>중개보수</b> · 법정 상한요율 5억 미만 0.6%(한도 25만) · 5~9억 0.5% · 9~12억 0.4% · 12~15억 0.5% · 15억↑ 0.6%, 일반과세자 부가세 10% 포함.
          전세가는 국토부 전세가율 기반 추정, 12개월 흐름은 권역 지수 기반 추정입니다.
        </div>
        </div>
        <div class="dt-pane" id="dtStory"${state.detailTab === "info" ? " hidden" : ""}>
          <div class="story-host" id="storyHost"></div>
        </div>
      </div>`;

    $("detailClose").addEventListener("click", closeDetail);
    $("detailFav").addEventListener("click", () => toggleFav(c.id));
    $("detailCmp").addEventListener("click", () => toggleCompare(c.id));
    $("detailPanel").querySelectorAll("[data-sz]").forEach((b) => {
      b.addEventListener("click", () => {
        if (!priceOf(c, b.dataset.sz)) return;
        state.size = b.dataset.sz;
        store.set("size", state.size);
        renderHeader();
        renderList();
        const ev2 = evalComplex(c);
        if (ev2) renderDetail(c, ev2);
      });
    });
    bindDetailTabs($("detailPanel"), c.id, () => renderDetail(c, evalComplex(c)));
  }

  /* ── 찜 · 비교 ─────────────────────────────────────────── */
  function toggleFav(id) {
    if (FAVS.has(id)) FAVS.delete(id); else FAVS.add(id);
    store.setJson("favs", [...FAVS]);
    syncFavCount();
    if (state.view === "presale") renderPresaleList();
    else renderList();
    if (state.selected === id) {
      const c = DATA.complexes.find((x) => x.id === id);
      if (c) renderDetail(c, evalComplex(c));
    }
    if (state.psSelected === id) {
      const c = psById(id);
      if (c) renderPresaleDetail(c);
    }
  }

  function syncFavCount() {
    $("favCount").textContent = FAVS.size;
    const b = document.querySelector('[data-toggle="fav_only"]');
    if (b) b.classList.toggle("has-fav", FAVS.size > 0);
  }

  function toggleCompare(id) {
    const i = state.compare.indexOf(id);
    if (i >= 0) state.compare.splice(i, 1);
    else {
      if (state.compare.length >= MAX_CMP) {
        state.compare.shift();
      }
      state.compare.push(id);
    }
    store.setJson("compare", state.compare);
    renderCompareBar();
    renderList();
    if (state.selected === id) {
      const c = DATA.complexes.find((x) => x.id === id);
      if (c) renderDetail(c, evalComplex(c));
    }
  }

  function renderCompareBar() {
    const bar = $("cmBar");
    const ids = state.compare.filter((id) => DATA.complexes.some((c) => c.id === id));
    state.compare = ids;
    $("cmCount").textContent = ids.length;
    $("cmOpen").disabled = ids.length < 2;
    if (!ids.length) {
      bar.hidden = true;
      bar.classList.remove("show");
      return;
    }
    bar.hidden = false;
    requestAnimationFrame(() => bar.classList.add("show"));
    $("cmItems").innerHTML = ids.map((id) => {
      const c = DATA.complexes.find((x) => x.id === id);
      return `<span class="cm-item">${c.name}<button data-cmrm="${id}" aria-label="${c.name} 비교에서 빼기">×</button></span>`;
    }).join("");
    $("cmItems").querySelectorAll("[data-cmrm]").forEach((b) => {
      b.addEventListener("click", () => toggleCompare(b.dataset.cmrm));
    });
  }

  function renderCompareModal() {
    const ids = state.compare;
    const rows = ids.map((id) => {
      const c = DATA.complexes.find((x) => x.id === id);
      const ev = c ? evalComplex(c) : null;
      return c && ev ? { c, ev, plan: cashPlan(c, ev) } : null;
    }).filter((r) => r && r.ev);
    if (rows.length < 2) return;

    const minOf = (fn) => Math.min(...rows.map(fn));
    const minPrice = minOf((r) => r.ev.price);
    const minCash = minOf((r) => (r.plan ? r.plan.total : Infinity));
    const minMonth = minOf((r) => (r.plan && r.plan.monthly ? r.plan.monthly : (r.ev.monthly || Infinity)));
    const minTax = minOf((r) => (r.plan ? r.plan.costs.closing : Infinity));
    const best = (v, min) => (v === min && rows.length > 1 ? " best" : "");
    const dates = rows.map((r) => r.c);

    const head = dates.map((c, i) => {
      const ev = rows[i].ev;
      const stCls = ev.status === "ok" ? "b-ok" : ev.status === "near" ? "b-near" : ev.status === "toheo-no" ? "b-toheo" : "b-over";
      return `<th>
        <div class="cmp-th">
          <div class="cmp-th-top">
            <span class="badge ${stCls}">${ev.label}</span>
            <button class="cmp-rm" data-cmrm="${c.id}" aria-label="빼기">×</button>
          </div>
          <div class="cmp-name">${c.name}</div>
          <div class="cmp-loc">${c.district} ${c.dong}</div>
        </div>
      </th>`;
    }).join("");

    const row = (label, cells, cls = "") => `<tr class="${cls}"><th scope="row">${label}</th>${cells}</tr>`;

    const body = [
      row("실거래가", rows.map((r) => `<td class="mono${best(r.ev.price, minPrice)}">${fmtEok(r.ev.price)}<span class="cmp-dim">${state.size === "p84" ? "59㎡ " + fmtShort(r.c.p59) : "84㎡ " + fmtShort(r.c.p84)}</span></td>`).join(""), "strong"),
      row("예산 판정", rows.map((r) => `<td>${r.ev.label}</td>`).join("")),
      row("총 필요 현금", rows.map((r) => `<td class="mono${best(r.plan ? r.plan.total : Infinity, minCash)}">${r.plan ? fmtEok(r.plan.total) : "—"}<span class="cmp-dim">${cashDiffText(r.plan)}</span></td>`).join(""), "strong"),
      row("취득세·복비", rows.map((r) => `<td class="mono${best(r.plan ? r.plan.costs.closing : Infinity, minTax)}">${r.plan ? fmtEok(r.plan.costs.closing) : "—"}<span class="cmp-dim">${r.plan ? pct(r.plan.costs.closing_rate, 2) + "%" : ""}</span></td>`).join("")),
      row("필요 대출", rows.map((r) => `<td class="mono">${r.plan && !r.plan.gapMode ? fmtEok(r.plan.loan) : "—"}${r.plan && r.plan.capped ? `<span class="cmp-dim">한도 ${fmtShort(r.plan.loanLimit)} 초과</span>` : ""}</td>`).join("")),
      row("월 예상 원리금", rows.map((r) => {
        const m = r.plan && r.plan.monthly ? r.plan.monthly : r.ev.monthly;
        return `<td class="mono${best(m || Infinity, minMonth)}">${m ? m.toLocaleString("ko-KR") + "만" : "—"}</td>`;
      }).join("")),
      row("전세가율", rows.map((r) => `<td><div class="cmp-gauge"><i style="width:${r.c.jeonse_ratio}%"></i></div><span class="mono">${r.c.jeonse_ratio}%</span></td>`).join("")),
      row("전세 끼고 갭", rows.map((r) => `<td class="mono">${fmtEok(r.ev.gapNeed)}</td>`).join("")),
      row("규제", rows.map((r) => `<td>${r.c.reg_type === "toheo" ? "토허제·투기과열" : r.c.reg_type === "reg" ? "규제지역" : "비규제"}<span class="cmp-dim">${r.c.reg_label}</span></td>`).join("")),
      row("역세권", rows.map((r) => `<td>${r.c.station}</td>`).join("")),
      row("세대수", rows.map((r) => `<td class="mono">${r.c.units.toLocaleString("ko-KR")}세대</td>`).join("")),
      row("준공", rows.map((r) => `<td class="mono">${r.c.year}년<span class="cmp-dim">${2026 - r.c.year}년차</span></td>`).join("")),
      row("12개월 흐름", rows.map((r) => `<td><div class="cmp-spark">${sparkSVG(r.c, 104, 30)}</div><span class="mono ${r.c.chg12 >= 0 ? "up" : "down"}">${r.c.chg12 >= 0 ? "+" : ""}${pct(r.c.chg12, 1)}%</span></td>`).join("")),
    ].join("");

    $("cmpTitle").textContent = `${rows.length}개 단지 비교`;
    $("cmpBody").innerHTML = `<table class="cmp-table"><thead><tr><th class="cmp-corner">항목</th>${head}</tr></thead><tbody>${body}</tbody></table>`;
    $("cmpBody").querySelectorAll("[data-cmrm]").forEach((b) => {
      b.addEventListener("click", () => { toggleCompare(b.dataset.cmrm); if (state.compare.length < 2) closeCompare(); else renderCompareModal(); });
    });
  }

  function openCompare() {
    if (state.compare.length < 2) return;
    renderCompareModal();
    $("cmpModal").hidden = false;
    document.body.classList.add("modal-open");
  }

  function closeCompare() {
    $("cmpModal").hidden = true;
    document.body.classList.remove("modal-open");
  }

  /* ── 모바일 바텀시트 ───────────────────────────────────── */
  const isMobile = () => window.matchMedia("(max-width: 1020px)").matches;
  let sheetPx = 0;

  function viewportH() {
    const vv = window.visualViewport;
    return Math.round(Math.min(window.innerHeight, (vv && vv.height) || window.innerHeight));
  }

  function sheetSnaps() {
    const h = sheetMax();
    return [h * 0.30, h * 0.56, h * 0.97];
  }

  function sheetMax() {
    const ws = document.querySelector(".workspace");
    const h = ws ? ws.clientHeight : viewportH();
    return Math.max(220, h - 4);
  }

  function setSheet(ratio, animate = true) {
    if (!isMobile()) { $("sidePane").style.height = ""; sheetPx = 0; return; }
    const max = sheetMax();
    const px = Math.round(Math.max(140, Math.min(max * 0.97, max * ratio)));
    sheetPx = px;
    const pane = $("sidePane");
    pane.classList.toggle("dragging", !animate);
    pane.classList.toggle("sheet-tall", ratio > 0.5);
    pane.style.height = px + "px";
    syncMapToggle(ratio);
  }

  function syncMapToggle(ratio) {
    const big = (ratio === undefined ? sheetPx / sheetMax() : ratio) > 0.7;
    const t = $("mapToggleText");
    if (t) t.textContent = big ? "목록 크게" : "지도 크게";
  }

  function snapSheet() {
    const snaps = sheetSnaps();
    const target = snaps.reduce((best, v) => (Math.abs(v - sheetPx) < Math.abs(best - sheetPx) ? v : best), snaps[0]);
    setSheet(target / viewportH(), true);
  }

  function initSheet() {
    const handle = $("sheetHandle");
    let dragging = false, startY = 0, startH = 0;
    const down = (e) => {
      if (!isMobile()) return;
      dragging = true;
      startY = e.clientY;
      startH = $("sidePane").offsetHeight;
      sheetPx = startH;
      $("sidePane").classList.add("dragging");
      handle.setPointerCapture && handle.setPointerCapture(e.pointerId);
    };
    const move = (e) => {
      if (!dragging) return;
      const dy = startY - e.clientY;
      const h = sheetMax();
      const next = Math.max(80, Math.min(h * 0.97, startH + dy));
      sheetPx = next;
      $("sidePane").style.height = next + "px";
      syncMapToggle();
    };
    const up = () => {
      if (!dragging) return;
      dragging = false;
      $("sidePane").classList.remove("dragging");
      snapSheet();
    };
    handle.addEventListener("pointerdown", down);
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up);
    handle.addEventListener("pointercancel", up);
    handle.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      e.preventDefault();
      const snaps = sheetSnaps();
      const next = sheetPx < snaps[1] - 1 ? snaps[1] : snaps[0];
      setSheet(next / viewportH());
    });

    $("peekBtn").addEventListener("click", () => {
      const snaps = sheetSnaps();
      const goingUp = sheetPx < snaps[1] - 1;
      if (goingUp) {
        setSheet(snaps[1] / viewportH());
        const target = state.view === "presale" ? $("presaleBox") : state.view === "daily" ? $("dailyBox") : $("buyBox");
        target.scrollIntoView({ behavior: "smooth", block: "start" });
      } else {
        setSheet(snaps[0] / viewportH());
      }
    });

    $("mapToggle").addEventListener("click", () => {
      if (sheetPx > sheetMax() * 0.7) setSheet(0.30);
      else setSheet(0.97);
    });
  }

  /* ── 헤더·조건 UI ──────────────────────────────────────── */
  const BUYER_LABEL = { first: "생애최초", newborn: "신생아특례", general: "일반무주택" };

  function renderHeader() {
    document.querySelectorAll(".mode-btn").forEach((b) => {
      const on = b.dataset.mode === state.mode;
      b.classList.toggle("active", on);
      b.setAttribute("aria-selected", on ? "true" : "false");
    });
    if (BUDGETS) {
      $("mapBadgeText").textContent = state.mode === "gap"
        ? `갭 ${fmtShort(state.cash)}`
        : `예산 ${fmtShort(BUDGETS.metro_nonreg.max_price)}`;
      $("mapModeBadge").querySelector(".k").textContent = state.mode === "gap" ? "갭투자" : "실거주";
    }
    $("condLabel").textContent = `연봉 ${fmtEok(state.income)} · 현금 ${fmtEok(state.cash)}`;
    if ($("condSummary")) {
      const b = BUDGETS && BUDGETS.metro_nonreg;
      $("condSummary").innerHTML = b
        ? `매수 가능 예산 <b>${fmtShort(b.max_price)}</b> <i>대출 ${fmtShort(b.max_loan)} · 월 ${fmtMan(b.monthly_payment)} · ${b.bottleneck}</i>`
        : "내 조건으로 예산을 계산하는 중입니다";
    }
    $("incomeLabel").textContent = fmtEok(state.income);
    $("cashLabel").textContent = fmtEok(state.cash);
    $("rateLabel").textContent = state.baseRate.toFixed(1) + "%";
    $("incomeRange").value = state.income;
    $("cashRange").value = state.cash;
    $("rateRange").value = state.baseRate;

    document.querySelectorAll("[data-income]").forEach((b) => b.classList.toggle("active", Number(b.dataset.income) === state.income));
    document.querySelectorAll("[data-cash]").forEach((b) => b.classList.toggle("active", Number(b.dataset.cash) === state.cash));
    document.querySelectorAll("[data-buyer]").forEach((b) => b.classList.toggle("active", b.dataset.buyer === state.buyer));
    document.querySelectorAll("[data-rate]").forEach((b) => b.classList.toggle("active", b.dataset.rate === state.rateType));
    document.querySelectorAll("[data-years]").forEach((b) => b.classList.toggle("active", Number(b.dataset.years) === state.years));
    document.querySelectorAll("[data-size]").forEach((b) => b.classList.toggle("active", b.dataset.size === state.size));
    syncToggles();
  }

  function syncToggles() {
    document.querySelectorAll("[data-toggle]").forEach((b) => {
      const k = b.dataset.toggle;
      const on = k === "no_reg" ? state.noReg : k === "no_toheo" ? state.noToheo : state.favOnly;
      b.classList.toggle("on", on);
      b.setAttribute("aria-pressed", on ? "true" : "false");
    });
    syncFavCount();
  }

  function renderZoneChips() {
    $("zoneChips").innerHTML = DATA.zones.map((z) =>
      `<button class="zone-chip${z.id === state.zone ? " active" : ""}" data-zone="${z.id}" title="${z.desc}">${z.label}</button>`
    ).join("");
    $("zoneChips").querySelectorAll("[data-zone]").forEach((b) => {
      b.addEventListener("click", () => {
        state.zone = b.dataset.zone;
        store.set("zone", state.zone);
        closeDetailIfFilteredOut();
        renderZoneChips();
        renderAll();
        fitZone();
      });
    });
    const act = $("zoneChips").querySelector(".zone-chip.active");
    if (act) {
      $("zoneChips").scrollLeft = Math.max(0, act.offsetLeft - $("zoneChips").clientWidth / 2 + act.offsetWidth / 2);
    }
  }

  function closeDetailIfFilteredOut() {
    if (!state.selected) return;
    const c = DATA.complexes.find((x) => x.id === state.selected);
    if (!c || !zoneMatch(c)) closeDetail();
  }

  /* ── 전체 렌더 ─────────────────────────────────────────── */
  function renderAll() {
    renderHeader();
    renderViewChrome();
    if (state.view === "presale") {
      renderPresaleBox();
      renderPresaleList();
    } else if (state.view === "daily") {
      renderDailyBox();
      renderDailyList();
    } else {
      renderBuyBox();
      renderList();
    }
    renderCompareBar();
    renderHeroStats();
  }

  function renderHeroStats() {
    const el = $("stepResultText");
    if (!el) return;
    if (state.view === "presale") {
      el.textContent = `분양 ${filterPresales().length}곳 보기`;
      return;
    }
    if (state.view === "daily") {
      const rows = dailyRows();
      const sin = rows.filter((r) => r.sin).length;
      el.textContent = `오늘 ${rows.length}건 · 신고가 ${sin}`;
      return;
    }
    const rows = filterRows().map((c) => evalComplex(c)).filter(Boolean);
    const ok = rows.filter((ev) => ev.status === "ok").length;
    const budget = state.mode === "gap" ? state.cash : (BUDGETS ? BUDGETS.metro_nonreg.max_price : 0);
    el.textContent = `예산 ${budget ? fmtShort(budget) : "—"} · ${ok}곳`;
  }

  /* ── 이벤트 ────────────────────────────────────────────── */
  function bindEvents() {
    document.querySelectorAll(".view-btn").forEach((b) => {
      b.addEventListener("click", () => {
        const v = b.dataset.view;
        if (state.view === v) return;
        state.view = v;
        store.set("view", v);
        state.detailTab = "info";
        if (state.selected || state.psSelected) closeDetail();
        renderAll();
        if (v === "presale" && !Object.keys(PPLANS).length) refreshPresalePlans();
        if (v === "daily") fetchDaily();
        fitZone();
      });
    });

    document.querySelectorAll(".mode-btn").forEach((b) => {
      b.addEventListener("click", () => {
        state.mode = b.dataset.mode;
        store.set("mode", state.mode);
        closeDetail();
        renderAll();
      });
    });

    const panel = $("condPanel");
    const setCond = (open) => {
      panel.classList.toggle("open", open);
      $("condBtn").setAttribute("aria-expanded", open ? "true" : "false");
      $("condBtn").classList.toggle("is-open", open);
    };
    $("condBtn").addEventListener("click", (e) => {
      e.stopPropagation();
      setCond(!panel.classList.contains("open"));
      $("filterPanel").classList.remove("open");
      $("filterBtn").setAttribute("aria-expanded", "false");
    });

    const filterPanel = $("filterPanel");
    $("filterBtn").addEventListener("click", (e) => {
      e.stopPropagation();
      const open = !filterPanel.classList.contains("open");
      filterPanel.classList.toggle("open", open);
      $("filterBtn").setAttribute("aria-expanded", open ? "true" : "false");
      setCond(false);
    });
    document.addEventListener("click", (e) => {
      if (!filterPanel.classList.contains("open")) return;
      if (filterPanel.contains(e.target) || $("filterBtn").contains(e.target)) return;
      filterPanel.classList.remove("open");
      $("filterBtn").setAttribute("aria-expanded", "false");
    });

    $("stepResult").addEventListener("click", () => {
      setCond(false);
      filterPanel.classList.remove("open");
      $("filterBtn").setAttribute("aria-expanded", "false");
      if (state.view === "presale") { fitZone(); if (isMobile()) setSheet(0.56); return; }
      if (state.view === "daily") { fitZone(); if (isMobile()) setSheet(0.56); return; }
      fitZone();
      if (isMobile()) setSheet(0.56);
    });
    document.addEventListener("click", (e) => {
      if (!panel.classList.contains("open")) return;
      if (panel.contains(e.target) || $("condBtn").contains(e.target)) return;
      setCond(false);
    });
    $("applyBtn").addEventListener("click", () => {
      setCond(false);
      refreshBudgets();
    });
    $("resetBtn").addEventListener("click", () => {
      state.income = 8000; state.cash = 30000; state.buyer = "first";
      state.rateType = "periodic5"; state.baseRate = 4.2; state.years = 30;
      ["income", "cash", "buyer", "rate", "baseRate", "years"].forEach((k) => {
        store.set(k === "rate" ? "rate" : k, k === "rate" ? state.rateType : state[k]);
      });
      renderHeader();
      loadCosts().then(() => refreshBudgets());
    });

    $("incomeRange").addEventListener("input", (e) => {
      state.income = Number(e.target.value);
      store.set("income", state.income);
      renderHeader();
      scheduleBudgets();
    });
    $("cashRange").addEventListener("input", (e) => {
      state.cash = Number(e.target.value);
      store.set("cash", state.cash);
      renderHeader();
      renderList();
      scheduleBudgets();
    });
    $("rateRange").addEventListener("input", (e) => {
      state.baseRate = Number(e.target.value);
      store.set("baseRate", state.baseRate);
      renderHeader();
      scheduleBudgets();
    });

    document.querySelectorAll("[data-income]").forEach((b) => b.addEventListener("click", () => {
      state.income = Number(b.dataset.income);
      store.set("income", state.income);
      renderHeader(); scheduleBudgets();
    }));
    document.querySelectorAll("[data-cash]").forEach((b) => b.addEventListener("click", () => {
      state.cash = Number(b.dataset.cash);
      store.set("cash", state.cash);
      renderHeader(); renderList(); scheduleBudgets();
    }));
    document.querySelectorAll("[data-buyer]").forEach((b) => b.addEventListener("click", () => {
      state.buyer = b.dataset.buyer;
      store.set("buyer", state.buyer);
      renderHeader();
      loadCosts().then(() => refreshBudgets());
    }));
    document.querySelectorAll("[data-rate]").forEach((b) => b.addEventListener("click", () => {
      state.rateType = b.dataset.rate;
      store.set("rate", state.rateType);
      renderHeader(); scheduleBudgets();
    }));
    document.querySelectorAll("[data-years]").forEach((b) => b.addEventListener("click", () => {
      state.years = Number(b.dataset.years);
      store.set("years", state.years);
      renderHeader(); scheduleBudgets();
    }));
    document.querySelectorAll("[data-size]").forEach((b) => b.addEventListener("click", () => {
      state.size = b.dataset.size;
      store.set("size", state.size);
      renderHeader();
      renderAll();
      if (state.selected) {
        const c = DATA.complexes.find((x) => x.id === state.selected);
        const ev2 = c ? evalComplex(c) : null;
        if (ev2) renderDetail(c, ev2);
        else closeDetail();
      }
    }));

    document.querySelectorAll("[data-toggle]").forEach((b) => b.addEventListener("click", () => {
      const k = b.dataset.toggle;
      if (k === "no_reg") { state.noReg = !state.noReg; store.set("noReg", state.noReg); }
      else if (k === "no_toheo") { state.noToheo = !state.noToheo; store.set("noToheo", state.noToheo); }
      else { state.favOnly = !state.favOnly; store.set("favOnly", state.favOnly); }
      syncToggles();
      closeDetailIfFilteredOut();
      renderAll();
      fitZone();
    }));

    let searchTimer = null;
    $("searchInput").addEventListener("input", (e) => {
      const v = e.target.value;
      $("searchClear").hidden = !v;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        state.q = v;
        renderAll();
      }, 120);
    });
    $("searchClear").addEventListener("click", () => {
      $("searchInput").value = "";
      $("searchClear").hidden = true;
      state.q = "";
      renderAll();
      $("searchInput").focus();
    });

    const onSort = (e) => {
      if (state.view === "presale") {
        state.psSort = e.target.value;
        store.set("psSort", state.psSort);
        $("sortSelect").value = state.psSort;
        $("sortSelectMobile").value = state.psSort;
        renderPresaleList();
        return;
      }
      if (state.view === "daily") {
        state.dailySort = e.target.value;
        store.set("dailySort", state.dailySort);
        $("sortSelect").value = state.dailySort;
        $("sortSelectMobile").value = state.dailySort;
        renderDailyList();
        return;
      }
      state.sort = e.target.value;
      store.set("sort", state.sort);
      $("sortSelect").value = state.sort;
      $("sortSelectMobile").value = state.sort;
      renderList();
    };
    $("sortSelect").addEventListener("change", onSort);
    $("sortSelectMobile").addEventListener("change", onSort);

    $("cmClear").addEventListener("click", () => {
      state.compare = [];
      store.setJson("compare", []);
      renderCompareBar();
      renderList();
    });
    $("storiesBtn").addEventListener("click", openStoryFeed);
    if ($("dailyRefresh")) $("dailyRefresh").addEventListener("click", () => fetchDaily(true));
    if ($("storiesFab")) $("storiesFab").addEventListener("click", openStoryFeed);
    $("storyClose").addEventListener("click", closeStoryFeed);
    $("storyModal").querySelector("[data-story-close]").addEventListener("click", closeStoryFeed);
    $("storyRefresh").addEventListener("click", loadFeed);
    $("cmOpen").addEventListener("click", openCompare);
    $("cmpClose").addEventListener("click", closeCompare);
    $("cmpModal").querySelector("[data-cmp-close]").addEventListener("click", closeCompare);

    $("detailPanel").addEventListener("click", (e) => {
      if (e.target.classList.contains("detail-panel")) closeDetail();
    });

    window.addEventListener("resize", () => {
      if (MAP) MAP.invalidateSize();
      if (!isMobile()) $("sidePane").style.height = "";
      scheduleDeclutter();
    });

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        if (!$("storyModal").hidden) closeStoryFeed();
        else if (!$("cmpModal").hidden) closeCompare();
        else if ($("detailPanel").classList.contains("open")) closeDetail();
        else if (panel.classList.contains("open")) setCond(false);
      }
    });
  }

  /* ══ 분양예정 레이더 ═════════════════════════════════════ */
  const PRESALE = () => DATA.presales || [];
  const psById = (id) => PRESALE().find((c) => c.id === id);
  const SORT_LIVE = `<option value="fit">예산 딱 맞는 순</option>
    <option value="price_asc">낮은 실거래가 순</option>
    <option value="jeonse_desc">전세가율 높은 순</option>
    <option value="chg_desc">12개월 상승률 순</option>`;
  const SORT_PS = `<option value="soon">청약 임박 순</option>
    <option value="price_asc">낮은 분양가 순</option>
    <option value="units_desc">세대수 많은 순</option>`;
  const SORT_DAILY = `<option value="time">최근 계약 순</option>
    <option value="sin">신고가 먼저</option>
    <option value="price_desc">높은 금액 순</option>
    <option value="ratio_asc">최고가 대비 낮은 순</option>`;
  let chromeView = null;

  function renderViewChrome() {
    document.querySelectorAll(".view-btn").forEach((b) => {
      const on = b.dataset.view === state.view;
      b.classList.toggle("active", on);
      b.setAttribute("aria-selected", on ? "true" : "false");
    });
    const ps = state.view === "presale";
    const dl = state.view === "daily";
    document.body.classList.toggle("view-presale", ps);
    document.body.classList.toggle("view-daily", dl);
    $("buyBox").hidden = ps || dl;
    if (ps || dl) $("gapStrip").hidden = true;
    $("presaleBox").hidden = !ps;
    $("dailyBox").hidden = !dl;
    document.querySelectorAll(".ps-legend").forEach((el) => { el.hidden = !ps; });
    if ($("peekBtn")) $("peekBtn").textContent = ps ? "요약 보기" : dl ? "거래 요약" : "예산 보기";
    if (chromeView !== state.view) {
      chromeView = state.view;
      const opts = ps ? SORT_PS : (dl ? SORT_DAILY : SORT_LIVE);
      ["sortSelect", "sortSelectMobile"].forEach((sid) => {
        const sel = $(sid);
        if (!sel) return;
        sel.innerHTML = opts;
        sel.value = ps ? state.psSort : dl ? state.dailySort : state.sort;
      });
    }
    const badgeK = $("mapModeBadge").querySelector(".k");
    if (badgeK) badgeK.textContent = ps ? "분양예정" : dl ? "오늘 실거래" : (state.mode === "gap" ? "갭투자" : "실거주");
    if (ps) {
      $("mapBadgeText").textContent = `분양 ${filterPresales().length}곳`;
    } else if (dl) {
      const rows = dailyRows();
      $("mapBadgeText").textContent = `${rows.length}건 · 신고가 ${rows.filter((r) => r.sin).length}`;
    } else if (BUDGETS) {
      $("mapBadgeText").textContent = state.mode === "gap" ? `갭 ${fmtShort(state.cash)}` : `예산 ${fmtShort(BUDGETS.metro_nonreg.max_price)}`;
    }
  }

  function psZoneMatch(c) {
    switch (state.zone) {
      case "all": return true;
      case "seoul_all": return c.region === "서울";
      case "gangnam": return c.zone === "gangnam";
      case "core": return c.zone === "core";
      case "seoul_mid": return c.zone === "seoul_mid" || c.zone === "seoul_north";
      case "gyeonggi": return c.zone === "gyeonggi";
      case "local": return c.zone === "local";
      case "gangwon_jeju": return c.zone === "gangwon_jeju";
      default: return true;
    }
  }

  function filterPresales() {
    const q = state.q.trim().toLowerCase();
    return PRESALE().filter((c) => {
      if (!psZoneMatch(c)) return false;
      if (q) {
        const hay = [c.name, c.region, c.district, c.dong, c.builder, c.sale_label, c.stage].join(" ").toLowerCase();
        if (!hay.includes(q)) return false;
      }
      if (state.noReg && c.regulated) return false;
      if (state.noToheo && c.toheo) return false;
      if (state.favOnly && !FAVS.has(c.id)) return false;
      return true;
    });
  }

  function psDday(c) {
    if (!c.sale_start) return null;
    const t = new Date(c.sale_start + "T00:00:00+09:00");
    const now = new Date();
    const a = Date.UTC(t.getFullYear(), t.getMonth(), t.getDate());
    const b = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
    return Math.round((a - b) / 86400000);
  }

  function psDdayBadge(c) {
    const d = psDday(c);
    if (d === null) return `<span class="badge b-presale-soft">${esc(c.stage)}</span>`;
    if (d < 0) return `<span class="badge b-over">청약 마감</span>`;
    if (d === 0) return `<span class="badge b-ps-soon">D-DAY</span>`;
    return `<span class="badge b-ps-soon">D-${d}</span>`;
  }

  function sortedPresales(rows) {
    const list = [...rows];
    if (state.psSort === "price_asc") {
      list.sort((a, b) => a.price - b.price);
    } else if (state.psSort === "units_desc") {
      list.sort((a, b) => b.units - a.units);
    } else {
      list.sort((a, b) => {
        const da = psDday(a);
        const db2 = psDday(b);
        const ka = da === null ? 9999 : (da < 0 ? 5000 - da : da);
        const kb = db2 === null ? 9999 : (db2 < 0 ? 5000 - db2 : db2);
        return ka - kb;
      });
    }
    return list;
  }

  function renderPresaleBox() {
    const rows = filterPresales();
    const withPlan = rows.map((c) => ({ c, plan: PPLANS[c.id] })).filter((r) => r.plan);
    const okCount = withPlan.filter((r) => r.plan.contract_ok).length;
    $("psCount").textContent = rows.length;
    $("psOk").textContent = `계약금 가능 ${okCount}곳`;
    const known = rows.filter((c) => c.price_kind === "공고");
    const minRow = rows.reduce((m, c) => (!m || c.price < m.price ? c : m), null);
    $("psBoxValue").textContent = minRow ? fmtShort(minRow.price) : "—";
    $("psBoxSub").textContent = minRow
      ? `최저 분양가 · 공고 ${known.length}곳 · 예상 ${rows.length - known.length}곳`
      : "분양가 공개 단지 기준";
    $("psBoxTags").innerHTML = `<span class="ps-tag-k">계약금</span>`
      + [[0, "공고 기준"], [10, "10%"], [20, "20%"]].map(([v, lab]) =>
        `<button class="ps-tag${Number(state.psContract) === v ? " on" : ""}" data-psc="${v}">${lab}</button>`
      ).join("")
      + `<span class="ps-tag-hint">중도금 60% 집단대출 전제</span>`;
    $("psBoxTags").querySelectorAll("[data-psc]").forEach((b) => {
      b.addEventListener("click", () => {
        state.psContract = Number(b.dataset.psc);
        store.set("psContract", state.psContract);
        renderPresaleBox();
        refreshPresalePlans();
      });
    });
  }

  function psCardHTML(c) {
    const plan = PPLANS[c.id];
    const regCls = c.reg_type === "toheo" ? "b-toheo" : c.reg_type === "reg" ? "b-reg" : "b-free";
    const fav = FAVS.has(c.id);
    const sel = state.psSelected === c.id ? " selected" : "";
    const stories = STORY_COUNTS[c.id] || 0;
    const priceTxt = `${c.price_kind === "예상" ? "<span class=\"ps-est\">예상</span>" : ""}${fmtShort(c.price)}`;
    let planLine = `<span class="pc-note">계약금 계산 중</span>`;
    if (plan) {
      const verdict = !plan.contract_ok
        ? `<span class="pc-note bad">계약금 ${fmtMoney(plan.contract - state.cash)} 부족</span>`
        : plan.balance_short > 1
          ? `<span class="pc-note warn">입주 시 ${fmtMoney(plan.balance_short)} 부족</span>`
          : `<span class="pc-note ok">계약금·잔금 가능</span>`;
      planLine = `<span class="pc-note">계약금 ${fmtShort(plan.contract)}</span>${verdict}`;
    }
    return `
      <article class="pcard pcard--ps${sel}" data-ps-id="${c.id}" tabindex="0" role="button" aria-label="${esc(c.name)} 분양 상세 보기">
        <div class="pc-top">
          <div class="pc-badges">
            <span class="badge b-presale">분양</span>
            ${psDdayBadge(c)}
            <span class="badge ${regCls}">${c.reg_label}</span>
          </div>
          <button class="heart${fav ? " on" : ""}" data-fav="${c.id}" aria-pressed="${fav}" aria-label="찜하기">
            <svg viewBox="0 0 24 24" fill="${fav ? "currentColor" : "none"}" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M12 20s-7-4.4-7-9.2A4.1 4.1 0 0112 8a4.1 4.1 0 017 2.8C19 15.6 12 20 12 20z"></path>
            </svg>
          </button>
        </div>
        <div class="pc-head">
          <h3 class="pc-name">${c.name}</h3>
          <div class="pc-price-wrap">
            <div class="pc-price mono">${priceTxt}</div>
            <div class="pc-price-k">${esc(c.area)}</div>
          </div>
        </div>
        <div class="pc-meta">${c.region} ${c.district} ${c.dong || ""} · ${c.units.toLocaleString("ko-KR")}세대${c.general_units && c.general_units !== c.units ? ` (일반 ${c.general_units.toLocaleString("ko-KR")})` : ""} · ${esc(c.builder)}</div>
        <div class="ps-sched">
          <span class="ps-sched-k">청약</span>
          <span class="ps-sched-v">${esc(c.sale_label)}</span>
        </div>
        <div class="pc-foot">
          <div class="pc-facts">
            ${planLine}
            <span class="pc-note">입주 ${esc(c.move_in)}</span>
          </div>
          <button class="story-chip" data-jump-story="${c.id}">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 14.5a2.5 2.5 0 01-2.5 2.5H8l-4 3.2V6.5A2.5 2.5 0 016.5 4h11A2.5 2.5 0 0120 6.5z"></path></svg>
            이야기 <b>${stories}</b>
          </button>
        </div>
      </article>`;
  }

  function renderPresaleList() {
    const rows = sortedPresales(filterPresales());
    const titled = rows.filter((c) => psDday(c) !== null && psDday(c) >= 0).length;
    $("listTitle").innerHTML = `분양·청약 예정 <b>${rows.length}</b>곳`;
    $("listCount").textContent = `${state.psSort === "soon" ? "청약 임박 순" : state.psSort === "price_asc" ? "낮은 분양가 순" : "세대수 순"} · 접수 임박 ${titled}곳`;
    $("peekTitle").textContent = `분양예정 ${rows.length}곳`;
    const known = rows.filter((c) => c.price_kind === "공고").length;
    $("peekSub").textContent = `공고 분양가 ${known}곳 · 예상 ${rows.length - known}곳`;
    renderActiveFilters();

    const el = $("aptList");
    CARD_EL.clear();
    if (!rows.length) {
      el.innerHTML = `<div class="empty"><b>조건에 맞는 분양 단지가 없습니다</b>권역·필터를 바꿔 보세요.</div>`;
      renderMarkers();
      return;
    }
    el.innerHTML = rows.map(psCardHTML).join("");
    el.querySelectorAll(".pcard").forEach((card) => {
      const id = card.dataset.psId;
      CARD_EL.set(id, card);
      card.addEventListener("click", (e) => {
        if (e.target.closest("[data-fav]") || e.target.closest("[data-jump-story]")) return;
        openPresaleDetail(id, true);
      });
      card.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openPresaleDetail(id, true); }
      });
      card.addEventListener("mouseenter", () => setPsHot(id));
      card.addEventListener("mouseleave", () => setPsHot(null));
    });
    el.querySelectorAll("[data-fav]").forEach((b) => {
      b.addEventListener("click", (e) => { e.stopPropagation(); toggleFav(b.dataset.fav); });
    });
    el.querySelectorAll("[data-jump-story]").forEach((b) => {
      b.addEventListener("click", (e) => { e.stopPropagation(); openPresaleDetail(b.dataset.jumpStory, true, "story"); });
    });
    renderMarkers();
  }

  function setPsHot(id) {
    P_MARKERS.forEach((marker, cid) => {
      const root = marker.getElement();
      const pin = root && root.firstElementChild;
      if (pin) pin.classList.toggle("is-hot", cid === id);
    });
  }

  function psPinHTML(c, hot, selected) {
    const cls = ["pin", "pin--presale"];
    if (selected) cls.push("selected");
    if (hot) cls.push("is-hot");
    return `<div class="${cls.join(" ")}" data-pin="${c.id}">
      <span class="pin-body"><span class="pin-flag">분양</span><span class="pin-price">${fmtShort(c.price)}</span></span>
      <span class="pin-tail"></span>
      <span class="pin-name">${c.name}</span>
    </div>`;
  }

  function renderPresaleMarkers() {
    if (!MAP) return;
    const rows = filterPresales();
    const seen = new Set();
    rows.forEach((c) => {
      const hot = state.hot === c.id;
      const selected = state.psSelected === c.id;
      const html = psPinHTML(c, hot, selected);
      const sig = `${hot}|${selected}`;
      let marker = P_MARKERS.get(c.id);
      if (!marker) {
        marker = L.marker([c.lat, c.lng], {
          icon: L.divIcon({ className: "pin-wrap", html, iconSize: [0, 0], iconAnchor: [0, 0] }),
          riseOnHover: true,
          keyboard: false,
        });
        marker._c = c;
        marker._sig = sig;
        marker.on("click", (e) => {
          L.DomEvent.stopPropagation(e);
          openPresaleDetail(c.id, true);
        });
        marker.addTo(MAP);
        P_MARKERS.set(c.id, marker);
      } else {
        marker._c = c;
        if (marker._sig !== sig) {
          marker._sig = sig;
          marker.setIcon(L.divIcon({ className: "pin-wrap", html, iconSize: [0, 0], iconAnchor: [0, 0] }));
        }
      }
      marker.setZIndexOffset(selected ? 900 : 300);
      seen.add(c.id);
    });
    P_MARKERS.forEach((marker, id) => {
      if (!seen.has(id)) { MAP.removeLayer(marker); P_MARKERS.delete(id); }
    });
    scheduleDeclutter();
  }

  async function refreshPresalePlans() {
    const rows = PRESALE();
    if (!rows.length) return;
    const seq = ++psSeq;
    const items = rows.map((c) => {
      const base = c.pay && c.pay.contract ? c.pay.contract / 100 : 0.10;
      return { id: c.id, price: c.price, metro: !!c.metro, regulated: !!c.regulated, contract_rate: state.psContract ? state.psContract / 100 : base };
    });
    try {
      const res = await fetch("/api/presale-plan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          income: state.income, cash: state.cash, existing_debt: state.existing_debt,
          buyer_type: state.buyer, rate_type: state.rateType, base_rate: state.baseRate, years: state.years,
          items,
        }),
      });
      if (!res.ok) return;
      const json = await res.json();
      if (seq !== psSeq) return;
      PPLANS = json.plans || {};
      if (state.view === "presale") { renderPresaleBox(); renderPresaleList(); }
      if (state.psSelected) {
        const c = psById(state.psSelected);
        if (c) {
          const scroller = $("detailPanel").querySelector(".detail-body");
          const keep = scroller ? scroller.scrollTop : 0;
          renderPresaleDetail(c);
          const next = $("detailPanel").querySelector(".detail-body");
          if (next) next.scrollTop = keep;
        }
      }
    } catch (e) { /* 오프라인 */ }
  }

  function psPlanHTML(c) {
    const plan = PPLANS[c.id];
    if (!plan) {
      return `<section class="pscard"><div class="pscard-k">분양 자금 계획</div><div class="pscard-loading">계산 중</div></section>`;
    }
    const contractPct = plan.contract_rate;
    const midPct = c.pay && c.pay.mid ? c.pay.mid : 60;
    const balPct = Math.max(0, 100 - contractPct - midPct);
    const cashLeft = state.cash - plan.contract;
    const contractLine = plan.contract_ok
      ? `<b class="ok">보유현금 대비 ${fmtMoney(cashLeft)} 여유</b>`
      : `<b class="bad">보유현금 대비 ${fmtMoney(-cashLeft)} 부족</b>`;
    const balanceLine = plan.balance_short > 1
      ? `<b class="bad">한도 밖 ${fmtMoney(plan.balance_short)} 부족</b>`
      : `<b class="ok">대출 한도 안</b>`;
    return `<section class="pscard">
      <div class="pscard-top">
        <div>
          <div class="pscard-k">분양 자금 계획
            <span class="pscd-set" role="group" aria-label="계약금 비율">
              ${[[0, "공고"], [10, "10%"], [20, "20%"]].map(([v, lab]) =>
                `<button class="pscd${Number(state.psContract) === v ? " on" : ""}" data-pscd="${v}" type="button">${lab}</button>`).join("")}
            </span>
          </div>
          <div class="pscard-v mono">${fmtEok(plan.contract + Math.max(0, plan.balance_need - plan.balance_cap))}</div>
          <div class="pscard-sub">입주까지 내 돈 (계약금 + 잔금 부족분)</div>
        </div>
        <span class="badge ${plan.feasible ? "b-ok" : plan.contract_ok ? "b-near" : "b-over"}">${plan.feasible ? "자금 가능" : plan.contract_ok ? "잔금 부족" : "계약금 부족"}</span>
      </div>
      <div class="ps-bars" role="img" aria-label="계약금 중도금 잔금 비율">
        <span class="ps-bar pc" style="width:${contractPct}%">계약금 ${pct(contractPct, 0)}%</span>
        <span class="ps-bar mid" style="width:${midPct}%">중도금 ${pct(midPct, 0)}%</span>
        <span class="ps-bar bal" style="width:${balPct}%">잔금 ${pct(balPct, 0)}%</span>
      </div>
      <ul class="ps-lines">
        <li><span>계약금 <em>${pct(contractPct, 0)}% · 자기자금</em></span><b>${fmtMoney(plan.contract)}</b><i>${contractLine}</i></li>
        <li><span>중도금 <em>${pct(midPct, 0)}% · 집단대출</em></span><b>${fmtMoney(plan.mid)}</b><i>이자후불제 전제 · 개인 신용 심사</i></li>
        <li><span>잔금 <em>${pct(balPct, 0)}% + 취득세·복비 ${fmtMoney(plan.closing)}</em></span><b>${fmtMoney(plan.balance + plan.closing)}</b><i>입주 시 주담대 ${fmtMoney(plan.balance_cap)} 한도 · ${balanceLine}</i></li>
      </ul>
      <div class="ps-foot">
        <span>잔금 대출 한도 <b class="mono">${fmtEok(plan.balance_cap)}</b> <em>LTV ${plan.ltv_pct}% · ${esc(plan.bottleneck)}</em></span>
        <span>월 원리금 <b class="mono">${plan.monthly.toLocaleString("ko-KR")}만</b> <em>${state.years}년 · ${state.baseRate.toFixed(1)}%</em></span>
      </div>
      <p class="ps-caution">중도금 집단대출은 계약금 완납 후 실행되며, 금융기관 심사에 따라 한도가 줄거나 실행되지 않을 수 있습니다. 잔금 대출은 스트레스 DSR 40% · LTV · 주담대 상한을 함께 본 값입니다.</p>
    </section>`;
  }

  function psScheduleHTML(c) {
    const steps = [
      ["청약 접수", c.sale_label],
      ["당첨 발표", c.award_label],
      ["입주", c.move_in],
    ];
    return `<div class="ps-schedule">${steps.map(([k, v]) => `
      <div class="ps-step"><span class="ps-step-k">${k}</span><span class="ps-step-v">${esc(v || "미정")}</span></div>`).join("")}</div>`;
  }

  function openPresaleDetail(id, fromList, tab) {
    const c = psById(id);
    if (!c) return;
    state.psSelected = id;
    state.selected = null;
    state.detailTab = tab || "info";
    document.querySelectorAll(".pcard").forEach((row) => row.classList.toggle("selected", row.dataset.psId === id));
    renderMarkers();
    renderPresaleDetail(c);
    $("detailPanel").classList.add("open");
    if (isMobile()) setSheet(0.97);
    if (fromList || isMobile()) flyToComplex(c);
    const scroller = $("detailPanel").querySelector(".detail-body");
    if (scroller) scroller.scrollTop = 0;
  }

  function renderPresaleDetail(c) {
    const plan = PPLANS[c.id];
    const regCls = c.reg_type === "toheo" ? "b-toheo" : c.reg_type === "reg" ? "b-reg" : "b-free";
    const fav = FAVS.has(c.id);
    const d = psDday(c);
    const ddayTxt = d === null ? c.stage : d < 0 ? "청약 마감" : d === 0 ? "D-DAY" : `D-${d}`;
    const lat = c.lat.toFixed(6);
    const lng = c.lng.toFixed(6);
    const kakao = `https://map.kakao.com/link/map/${encodeURIComponent(c.name)},${lat},${lng}`;
    const naver = `https://land.naver.com/search/search.naver?query=${encodeURIComponent(c.name + " " + (c.dong || c.district))}`;
    const google = `https://www.google.com/maps/search/?api=1&query=${lat},${lng}`;
    const priceLabel = c.price_kind === "예상" ? "예상 분양가" : "분양가(공고)";

    $("detailPanel").innerHTML = `
      <div class="detail-head">
        <button class="icon-btn d-back" id="detailClose" aria-label="목록으로 돌아가기">${ICON.back}</button>
        <div class="detail-head-main">
          <div class="badges">
            <span class="badge b-presale">분양예정</span>
            <span class="badge ${d !== null && d >= 0 ? "b-ps-soon" : "b-free"}">${esc(ddayTxt)}</span>
            <span class="badge ${regCls}">${c.reg_label}</span>
          </div>
          <div class="detail-title">${c.name}</div>
          <div class="detail-meta">${c.region} ${c.district} ${c.dong || ""} · ${c.units.toLocaleString("ko-KR")}세대 · ${esc(c.builder)}</div>
        </div>
        <div class="detail-actions">
          <button class="icon-btn${fav ? " is-fav" : ""}" id="detailFav" aria-pressed="${fav}" aria-label="찜하기">${ICON.heart}</button>
        </div>
      </div>
      ${detailTabsHTML(c.id)}
      <div class="detail-body">
        <div class="dt-pane" id="dtInfo"${state.detailTab === "story" ? " hidden" : ""}>
          <div class="banner ok">${ICON.check}<span>${esc(c.sale_label)} · 입주 ${esc(c.move_in)}. ${c.price_kind === "예상" ? "분양가는 공고 전 추정치입니다." : "입주자모집공고 공급금액 기준입니다."}</span></div>
          ${psPlanHTML(c)}
          <div class="dgrid">
            <div class="dcell key"><div class="k">${priceLabel}</div><div class="v mono">${fmtEok(c.price)}${c.price_kind === "예상" ? `<small>예상</small>` : ""}</div></div>
            <div class="dcell key"><div class="k">대표 주택형</div><div class="v" style="font-size:13px">${esc(c.area)}</div></div>
            <div class="dcell"><div class="k">총 세대수</div><div class="v mono">${c.units.toLocaleString("ko-KR")}세대</div></div>
            <div class="dcell"><div class="k">일반분양</div><div class="v mono">${c.general_units.toLocaleString("ko-KR")}세대</div></div>
            <div class="dcell"><div class="k">시공사</div><div class="v" style="font-size:13px">${esc(c.builder)}</div></div>
            <div class="dcell"><div class="k">입주 예정</div><div class="v" style="font-size:13px">${esc(c.move_in)}</div></div>
            <div class="dcell wide"><div class="k">분양가 산정</div><div class="v" style="font-size:12.5px;font-weight:600">${esc(c.price_note)}</div></div>
          </div>
          <div class="section-label">분양 일정</div>
          ${psScheduleHTML(c)}
          <div class="note"><b>단지 개요</b> · ${esc(c.note)}</div>
          <div class="note ps-source"><b>출처</b> · ${esc(c.source)} · 일정과 분양가는 사업주체 사정·공고 정정으로 바뀔 수 있으니 청약 전 청약홈 입주자모집공고 원문을 확인하세요.</div>
          <div class="section-label">지도에서 더 보기</div>
          <div class="link-row">
            <a class="link-btn primary" href="${kakao}" target="_blank" rel="noopener">카카오맵 ${ICON.ext}</a>
            <a class="link-btn" href="${naver}" target="_blank" rel="noopener">네이버부동산</a>
            <a class="link-btn" href="${google}" target="_blank" rel="noopener">구글맵</a>
            <a class="link-btn" href="https://www.applyhome.co.kr" target="_blank" rel="noopener">청약홈</a>
          </div>
          <div class="rate-note">
            <b>계산 기준</b> · 계약금은 설정 비율(기본 공고 비율)로 자기자금, 중도금은 분양가 60% 집단대출(이자후불제) 전제, 잔금은 입주 시 주담대로 조달합니다.
            잔금 대출 한도는 2026년 12월 3단계 스트레스 DSR(수도권·규제지역 3.0%, 주기형 40% 반영) · LTV(규제지역 40%, 생애최초 70%) · 주담대 상한 6억/4억/2억 중 가장 낮은 값입니다.
            취득세·중개보수는 공고 분양가 기준 추정이며, 발코니 확장·유상옵션은 포함하지 않았습니다.
          </div>
        </div>
        <div class="dt-pane" id="dtStory"${state.detailTab === "info" ? " hidden" : ""}>
          <div class="story-host" id="storyHost"></div>
        </div>
      </div>`;

    $("detailClose").addEventListener("click", closeDetail);
    $("detailFav").addEventListener("click", () => toggleFav(c.id));
    $("detailPanel").querySelectorAll("[data-pscd]").forEach((b) => {
      b.addEventListener("click", () => {
        state.psContract = Number(b.dataset.pscd);
        store.set("psContract", state.psContract);
        renderPresaleBox();
        refreshPresalePlans();
      });
    });
    bindDetailTabs($("detailPanel"), c.id, () => renderPresaleDetail(c));
  }

  /* ══ 단지 이야기 ═════════════════════════════════════════ */
  function detailTabsHTML(cid) {
    const n = STORY_COUNTS[cid] || 0;
    return `<div class="detail-tabs" role="tablist" aria-label="상세 보기">
      <button class="dt-tab${state.detailTab === "info" ? " active" : ""}" data-dtab="info" role="tab" aria-selected="${state.detailTab === "info"}">정보</button>
      <button class="dt-tab${state.detailTab === "story" ? " active" : ""}" data-dtab="story" role="tab" aria-selected="${state.detailTab === "story"}">단지 이야기<b>${n}</b></button>
    </div>`;
  }

  function bindDetailTabs(panel, cid, rerender) {
    const show = (tab) => {
      state.detailTab = tab;
      panel.querySelectorAll("[data-dtab]").forEach((b) => {
        const on = b.dataset.dtab === tab;
        b.classList.toggle("active", on);
        b.setAttribute("aria-selected", on ? "true" : "false");
      });
      const info = panel.querySelector("#dtInfo");
      const story = panel.querySelector("#dtStory");
      if (info) info.hidden = tab !== "info";
      if (story) story.hidden = tab !== "story";
      if (tab === "story" && story) loadStoryHost(story.querySelector("#storyHost"), cid, rerender);
    };
    panel.querySelectorAll("[data-dtab]").forEach((b) => {
      b.addEventListener("click", () => show(b.dataset.dtab));
    });
    if (state.detailTab === "story") {
      const story = panel.querySelector("#dtStory");
      if (story) loadStoryHost(story.querySelector("#storyHost"), cid, rerender);
    }
  }

  function timeAgo(iso) {
    const t = Date.parse(iso);
    if (!t) return "";
    const diff = (Date.now() - t) / 1000;
    if (diff < 60) return "방금 전";
    if (diff < 3600) return `${Math.floor(diff / 60)}분 전`;
    if (diff < 86400) return `${Math.floor(diff / 3600)}시간 전`;
    if (diff < 86400 * 7) return `${Math.floor(diff / 86400)}일 전`;
    const d = new Date(t);
    return `${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, "0")}.${String(d.getDate()).padStart(2, "0")}`;
  }

  const LIKE_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20s-7-4.4-7-9.2A4.1 4.1 0 0112 8a4.1 4.1 0 017 2.8C19 15.6 12 20 12 20z"></path></svg>';
  const DEFAULT_NICK = "익명 예비매수자";

  function storyItemHTML(s, opts = {}) {
    const jump = opts.jump && s.complex_id !== "general"
      ? `<button class="si-jump" data-jump="${s.complex_id}">${esc(s.complex_name)} <span>보기</span></button>`
      : (s.complex_id === "general" ? `<span class="si-kind">동네 전체</span>` : "");
    return `<article class="story-item${s.seed ? " is-seed" : ""}" data-sid="${s.id}">
      <div class="si-top">
        <span class="si-tag">${esc(s.tag)}</span>
        <b class="si-nick">${esc(s.nickname)}</b>
        ${jump}
        <span class="si-time">${timeAgo(s.created_at)}</span>
      </div>
      <p class="si-body">${esc(s.body)}</p>
      <div class="si-foot">
        ${s.seed ? `<span class="si-seed">운영 안내 글</span>` : `<span class="si-kind">${s.complex_id === "general" ? "동네 전체" : "단지 글"}</span>`}
        <button class="si-like${s.liked ? " on" : ""}" data-like="${s.id}" aria-pressed="${s.liked}">${LIKE_ICON}공감 <b>${s.likes}</b></button>
      </div>
    </article>`;
  }

  function bindStoryItems(host, reload) {
    host.querySelectorAll("[data-like]").forEach((b) => {
      b.addEventListener("click", async () => {
        if (b.classList.contains("on")) return;
        b.disabled = true;
        try {
          const res = await fetch(`/api/stories/${b.dataset.like}/like`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ client_id: CLIENT_ID }),
          });
          const json = await res.json();
          if (json.ok) {
            b.classList.add("on");
            b.setAttribute("aria-pressed", "true");
            const n = b.querySelector("b");
            if (n) n.textContent = json.likes;
          }
        } catch (e) { /* 오프라인 */ }
        b.disabled = false;
      });
    });
    host.querySelectorAll("[data-jump]").forEach((b) => {
      b.addEventListener("click", () => {
        const cid = b.dataset.jump;
        closeStoryFeed();
        if (psById(cid)) openPresaleDetail(cid, true);
        else if (cid === "general") openStoryFeed();
        else openDetail(cid, true);
        if (reload) reload();
      });
    });
  }

  async function loadStoryHost(host, cid, rerender) {
    if (!host) return;
    host.innerHTML = `<div class="story-loading">단지 이야기를 불러오는 중</div>`;
    let payload = null;
    try {
      const res = await fetch(`/api/stories?complex_id=${encodeURIComponent(cid)}&client_id=${CLIENT_ID}&limit=40`);
      payload = await res.json();
    } catch (e) { payload = null; }
    if (!payload || !payload.ok) {
      host.innerHTML = `<div class="story-loading">이야기를 불러오지 못했습니다. 잠시 뒤 다시 시도해 주세요.</div>`;
      return;
    }
    STORY_COUNTS[cid] = payload.total;
    const stories = payload.stories.filter((s) => !s.seed);
    const seeds = payload.stories.filter((s) => s.seed);
    const nick = store.get("nick", "") || "";
    host.innerHTML = `
      <div class="story-form">
        <div class="sf-row">
          <input type="text" class="sf-nick" id="sfNick" maxlength="20" placeholder="닉네임 (기본 ${DEFAULT_NICK})" value="${esc(nick)}" aria-label="닉네임">
          <div class="sf-tags" role="group" aria-label="태그">
            ${STORY_TAGS.map((t, i) => `<button class="sf-tag${i === 1 ? " on" : ""}" data-sftag="${t}" type="button">${t}</button>`).join("")}
          </div>
        </div>
        <textarea class="sf-body" id="sfBody" maxlength="400" rows="3" placeholder="이 단지 입지·교통·학군·분양가에 대한 이야기를 남겨 보세요. (최대 400자)" aria-label="단지 이야기 쓰기"></textarea>
        <div class="sf-foot">
          <span class="sf-count" id="sfCount">0/400</span>
          <button class="btn-primary sf-submit" id="sfSubmit" type="button">등록</button>
        </div>
        <div class="sf-msg" id="sfMsg" hidden></div>
      </div>
      <div class="story-list" id="storyList">
        ${stories.length ? stories.map((s) => storyItemHTML(s)).join("") : `<div class="story-empty">아직 올라온 이야기가 없습니다. 첫 이야기를 남겨 보세요.</div>`}
      </div>
      ${seeds.length ? `<div class="story-seed-label">운영 안내 글 · 단지 특성과 입지 정보를 정리한 참고 글</div>
      <div class="story-list seed-list">${seeds.map((s) => storyItemHTML(s)).join("")}</div>` : ""}`;

    host.querySelectorAll("[data-sftag]").forEach((b) => {
      b.addEventListener("click", () => {
        host.querySelectorAll("[data-sftag]").forEach((x) => x.classList.toggle("on", x === b));
      });
    });
    const body = host.querySelector("#sfBody");
    const count = host.querySelector("#sfCount");
    body.addEventListener("input", () => { count.textContent = `${body.value.length}/400`; });
    const submit = async () => {
      const text = body.value.trim();
      const msg = host.querySelector("#sfMsg");
      if (text.length < 2) {
        msg.hidden = false;
        msg.className = "sf-msg bad";
        msg.textContent = "두 글자 이상 적어 주세요.";
        return;
      }
      const tagBtn = host.querySelector("[data-sftag].on");
      const nickInput = host.querySelector("#sfNick");
      const nickname = nickInput.value.trim();
      store.set("nick", nickname);
      const btn = host.querySelector("#sfSubmit");
      btn.disabled = true;
      try {
        const res = await fetch("/api/stories", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            complex_id: cid,
            nickname,
            tag: tagBtn ? tagBtn.dataset.sftag : "관심",
            body: text,
            client_id: CLIENT_ID,
          }),
        });
        const json = await res.json();
        if (!res.ok || !json.ok) throw new Error(json.message || "등록 실패");
        STORY_COUNTS[cid] = json.count;
        syncStoryTotal();
        if (rerender) rerender();
        else loadStoryHost(host, cid, rerender);
      } catch (err) {
        btn.disabled = false;
        msg.hidden = false;
        msg.className = "sf-msg bad";
        msg.textContent = err.message || "등록하지 못했습니다. 잠시 뒤 다시 시도해 주세요.";
      }
    };
    host.querySelector("#sfSubmit").addEventListener("click", submit);
    body.addEventListener("keydown", (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") { e.preventDefault(); submit(); }
    });
    bindStoryItems(host, rerender);
    syncStoryTotal();
  }

  function syncStoryTotal() {
    const total = Object.values(STORY_COUNTS).reduce((a, b) => a + b, 0);
    ["storyTotal", "storyFabCount"].forEach((id) => {
      const el = $(id);
      if (el) el.textContent = total;
    });
  }

  function renderFeedTags() {
    const el = $("storyFeedTags");
    if (!el) return;
    el.innerHTML = `<button class="sf-tag${feedTag === "" ? " on" : ""}" data-ftag="">전체</button>`
      + STORY_TAGS.map((t) => `<button class="sf-tag${feedTag === t ? " on" : ""}" data-ftag="${t}">${t}</button>`).join("");
    el.querySelectorAll("[data-ftag]").forEach((b) => {
      b.addEventListener("click", () => { feedTag = b.dataset.ftag; renderFeedTags(); loadFeed(); });
    });
  }

  async function loadFeed() {
    const host = $("storyFeed");
    host.innerHTML = `<div class="story-loading">불러오는 중</div>`;
    try {
      const qs = new URLSearchParams({ limit: "50", client_id: CLIENT_ID });
      if (feedTag) qs.set("tag", feedTag);
      const res = await fetch(`/api/stories?${qs.toString()}`);
      const json = await res.json();
      if (!json.ok) throw new Error();
      if (json.counts) STORY_COUNTS = json.counts;
      syncStoryTotal();
      host.innerHTML = json.stories.length
        ? json.stories.map((s) => storyItemHTML(s, { jump: true })).join("")
        : `<div class="story-empty">아직 올라온 이야기가 없습니다.</div>`;
      bindStoryItems(host, loadFeed);
    } catch (e) {
      host.innerHTML = `<div class="story-loading">이야기를 불러오지 못했습니다.</div>`;
    }
  }

  function openStoryFeed() {
    $("storyModal").hidden = false;
    document.body.classList.add("modal-open");
    renderFeedTags();
    loadFeed();
  }

  function closeStoryFeed() {
    $("storyModal").hidden = true;
    document.body.classList.remove("modal-open");
  }

  /* ══ 오늘의 실거래 (v6 · 국토부 실거래 신고 정리) ═══════════ */
  const AREA_CODES = { "서울": "11", "인천": "28", "경기": "41" };
  const AREA_LABELS = { "11": "서울", "28": "인천", "41": "경기" };

  const normName = (s) => String(s || "")
    .replace(/[\s·.\-()&]/g, "")
    .replace(/\d+차/g, "")
    .replace(/\d+단지/g, "");

  function buildDailyIndex() {
    MATCH_BY_NAME.clear();
    DATA.complexes.forEach((c) => {
      [c.name, c.alias].filter(Boolean).forEach((n) => {
        const k = normName(n);
        if (k && !MATCH_BY_NAME.has(k)) MATCH_BY_NAME.set(k, c);
      });
    });
  }

  function findComplexByName(name) {
    const n = normName(name);
    if (!n) return null;
    if (MATCH_BY_NAME.has(n)) return MATCH_BY_NAME.get(n);
    let best = null;
    MATCH_BY_NAME.forEach((c, k) => {
      if (!best && n.startsWith(k) && n.length - k.length <= 10) best = c;
    });
    return best;
  }

  const dailyRowCode = (r) => r.code || AREA_CODES[r.area] || "";

  function dailyRows() {
    const q = state.q.trim().toLowerCase();
    return (DAILY.rows || []).filter((r) => {
      if (state.dailyArea !== "all" && dailyRowCode(r) !== state.dailyArea) return false;
      if (q) {
        const hay = [r.name, r.gu, r.dong, r.where, r.elementary].join(" ").toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function dailySorted(rows) {
    const list = [...rows];
    const dnum = (r) => (r.contract || "").split(".").join("");
    if (state.dailySort === "price_desc") list.sort((a, b) => (b.price || 0) - (a.price || 0));
    else if (state.dailySort === "ratio_asc") list.sort((a, b) => (a.ratio || 999) - (b.ratio || 999));
    else if (state.dailySort === "sin") list.sort((a, b) => (Number(b.sin) - Number(a.sin)) || (dnum(b).localeCompare(dnum(a))));
    else list.sort((a, b) => dnum(b).localeCompare(dnum(a)));
    return list;
  }

  async function fetchDaily(force) {
    const seq = ++dailySeq;
    const box = $("dailyBox");
    if (box && !DAILY.rows.length) box.classList.add("is-loading");
    try {
      const res = await fetch("/api/daily" + (force ? "?area=11,28,41" : ""));
      if (!res.ok) throw new Error("daily " + res.status);
      const json = await res.json();
      if (seq !== dailySeq) return;
      if (!json.ok) throw new Error("daily");
      DAILY = json;
      dailyRetry = 0;
      if (json.refreshing && dailyRetry < 2) {
        dailyRetry += 1;
        setTimeout(() => { if (seq === dailySeq) fetchDaily(true); }, 5000);
      }
      if (box) box.classList.remove("is-loading");
      const loaded = (json.rows || []).length;
      if ($("dailyTabN")) {
        $("dailyTabN").hidden = !loaded;
        $("dailyTabN").textContent = loaded;
      }
      if ($("dailyDot")) $("dailyDot").hidden = !(json.areas || []).some((a) => a.live);
      if (state.view === "daily") {
        renderAll();
        if (!state.selected) fitZone();
      } else {
        renderDailyBox();
      }
    } catch (e) {
      if (box) box.classList.remove("is-loading");
    }
  }

  function dailyAggregate() {
    const areas = (DAILY.areas || []).filter((a) => state.dailyArea === "all" || a.code === state.dailyArea);
    const rows = dailyRows();
    const sum = (key) => areas.reduce((s, a) => s + ((a.summary && a.summary[key]) || 0), 0);
    const top = rows.reduce((m, r) => (!m || (r.price || 0) > (m.price || 0) ? r : m), null);
    return {
      areas,
      total: sum("total"),
      shown: rows.length,
      sin: sum("sin"),
      hot: sum("hot_sin"),
      direct: sum("direct"),
      top,
      date: (areas.find((a) => a.date) || {}).date || null,
      live: areas.some((a) => a.live),
      fetched: (areas.find((a) => a.fetched_at) || {}).fetched_at || null,
    };
  }

  function renderDailyBox() {
    const agg = dailyAggregate();
    const fmtDate = (d) => (d ? `${Number(d.slice(5, 7))}월 ${Number(d.slice(8, 10))}일` : "오늘");
    $("dailyDateLabel").textContent = `${fmtDate(agg.date)} 신고분 · ${state.dailyArea === "all" ? "서울·인천·경기" : AREA_LABELS[state.dailyArea]}`;
    $("dailyTotal").textContent = agg.total ? agg.total.toLocaleString("ko-KR") + "건" : "—";
    $("dailySub").textContent = agg.top
      ? `오늘 최고가 ${agg.top.name} ${fmtEok(agg.top.price)}`
      : "국토부 실거래 신고 기준";
    $("dailySin").textContent = agg.sin;
    $("dailyHot").textContent = `🔥 ${agg.hot}건`;
    $("dailyFacts").innerHTML = `
      <span class="dfact"><b>${agg.shown}</b>건 표시</span>
      <span class="dfact"><b>${agg.direct}</b>건 직거래</span>
      <span class="dfact"><b>${agg.areas.length}</b>개 권역</span>
      <span class="dfact muted">${agg.live ? "실시간" : "저장본"}${agg.fetched ? " · " + agg.fetched.slice(5) + " 기준" : ""}</span>`;
    const chips = [{ code: "all", label: "전체" }].concat((DAILY.areas || []).map((a) => ({
      code: a.code, label: a.label, n: (a.summary && a.summary.total) || 0,
    })));
    $("dailyChips").innerHTML = chips.map((c) => `
      <button class="dchip${state.dailyArea === c.code ? " on" : ""}" data-darea="${c.code}">
        ${c.label}${c.n ? `<b>${c.n}</b>` : ""}
      </button>`).join("");
    $("dailyChips").querySelectorAll("[data-darea]").forEach((b) => {
      b.addEventListener("click", () => {
        state.dailyArea = b.dataset.darea;
        store.set("dailyArea", state.dailyArea);
        closeDetail();
        renderAll();
        fitZone();
      });
    });
    $("dailySource").textContent = DAILY.source ? `출처 · ${DAILY.source.name}` : "출처 · 국토교통부 실거래 신고 정리";
    $("dailySource").title = DAILY.source ? DAILY.source.note || "" : "";
  }

  function dailyTagsHTML(r) {
    const tags = [];
    if (r.sin) tags.push(`<span class="dtag hot">🔥 ${r.ratio >= 100 ? "신고가" : "평형신고가"}</span>`);
    if (r.ratio) {
      const cls = r.ratio >= 100 ? "up" : r.ratio >= 90 ? "mid" : "low";
      tags.push(`<span class="dtag ${cls}">최고가 대비 ${pct(r.ratio, 1)}%</span>`);
    }
    if (r.vol3m !== null && r.vol3m !== undefined) tags.push(`<span class="dtag">3개월 ${r.vol3m}건</span>`);
    if (r.far) tags.push(`<span class="dtag">용적 ${pct(r.far, 1)}%</span>`);
    if (r.bcr) tags.push(`<span class="dtag">건폐 ${pct(r.bcr, 1)}%</span>`);
    if (r.elementary) tags.push(`<span class="dtag">${esc(r.elementary.replace(/^.*?(?=[가-힣]*초등학교)/, ""))}${r.walk_min ? " 도보 " + r.walk_min + "분" : ""}</span>`);
    return tags.join("");
  }

  function dailyCardHTML(r) {
    const matched = findComplexByName(r.name);
    const delta = r.delta ? (r.delta > 0 ? `▲ ${fmtEok(r.delta)}` : `▼ ${fmtEok(-r.delta)}`) : "";
    const sel = state.selected === "d:" + r.id ? " selected" : "";
    return `
      <article class="drow${sel}${r.sin ? " is-sin" : ""}" data-did="${r.id}" tabindex="0" role="button" aria-label="${esc(r.name)} 거래 상세">
        <div class="drow-main">
          <div class="drow-top">
            <b class="drow-name">${esc(r.name)}</b>
            ${matched ? '<span class="drow-link">지도</span>' : ""}
            <span class="drow-loc">${esc(r.gu)} ${esc(r.dong)}</span>
          </div>
          <div class="drow-spec">${r.area_m2 ? pct(r.area_m2, 1) + "㎡ " : ""}${r.pyeong ? r.pyeong + "평" : ""}${r.floor ? " · " + r.floor + "층" : ""} · ${esc(r.deal || "거래")} · ${esc((r.contract || "").replace(/\./g, "."))}${r.built ? " · " + r.built + "년" : ""}${r.units ? " " + r.units.toLocaleString("ko-KR") + "세대" : ""}</div>
          <div class="drow-tags">${dailyTagsHTML(r)}</div>
        </div>
        <div class="drow-right">
          <div class="drow-price mono">${r.price ? fmtEok(r.price) : "—"}</div>
          ${delta ? `<div class="drow-delta ${r.delta > 0 ? "up" : "down"}">${delta}</div>` : ""}
        </div>
      </article>`;
  }

  function renderDailyList() {
    const rows = dailySorted(dailyRows());
    const agg = dailyAggregate();
    $("listTitle").innerHTML = `오늘의 실거래 <b>${rows.length}</b>건`;
    $("listCount").textContent = state.dailyArea === "all"
      ? `서울·인천·경기 · 신고 ${agg.total.toLocaleString("ko-KR")}건 중 표시`
      : `${AREA_LABELS[state.dailyArea]} · 신고 ${agg.total.toLocaleString("ko-KR")}건 중 표시`;
    $("peekTitle").textContent = `오늘의 실거래 ${rows.length}건`;
    $("peekSub").textContent = `신고가 ${agg.sin} · 직거래 ${agg.direct}건`;
    renderActiveFilters();

    const el = $("aptList");
    CARD_EL.clear();
    if (!rows.length) {
      el.innerHTML = `<div class="empty">
        <b>표시할 거래가 없습니다</b>
        <p>권역을 바꾸거나 검색어를 지워 보세요. 신고 자료는 오후에 늘어납니다.</p>
      </div>`;
      renderMarkers();
      return;
    }
    el.innerHTML = rows.map(dailyCardHTML).join("");
    el.querySelectorAll(".drow").forEach((card) => {
      const id = card.dataset.did;
      card.addEventListener("click", () => openDailyDetail(id, true));
      card.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openDailyDetail(id, true); }
      });
      card.addEventListener("mouseenter", () => setDailyHot(id));
      card.addEventListener("mouseleave", () => setDailyHot(null));
    });
    renderMarkers();
  }

  function setDailyHot(id) {
    D_MARKERS.forEach((marker, rid) => {
      const root = marker.getElement();
      const pin = root && root.firstElementChild;
      if (pin) pin.classList.toggle("is-hot", rid === id);
    });
    scheduleDeclutter();
  }

  function dailyPinHTML(r, hot, selected) {
    const cls = ["pin", "pin--daily"];
    if (r.sin) cls.push("pin--sin");
    if (selected) cls.push("selected");
    if (hot) cls.push("is-hot");
    return `<div class="${cls.join(" ")}" data-pin="${r.id}">
      <span class="pin-body"><span class="pin-price">${fmtShort(r.price)}</span></span>
      <span class="pin-tail"></span>
      <span class="pin-name">${esc(r.name)}</span>
    </div>`;
  }

  function renderDailyMarkers() {
    if (!MAP) return;
    const seen = new Set();
    dailyRows().forEach((r) => {
      const c = findComplexByName(r.name);
      if (!c) return;
      const hot = state.hot === "d:" + r.id;
      const selected = state.selected === "d:" + r.id;
      const html = dailyPinHTML(r, hot, selected);
      const sig = `${hot}|${selected}`;
      let marker = D_MARKERS.get(r.id);
      if (!marker) {
        marker = L.marker([c.lat, c.lng], {
          icon: L.divIcon({ className: "pin-wrap", html, iconSize: [0, 0], iconAnchor: [0, 0] }),
          riseOnHover: true,
          keyboard: false,
        });
        marker._r = r;
        marker._sig = sig;
        marker.on("click", (e) => { L.DomEvent.stopPropagation(e); openDailyDetail(r.id, true); });
        marker.addTo(MAP);
        D_MARKERS.set(r.id, marker);
      } else {
        marker._r = r;
        if (marker._sig !== sig) {
          marker._sig = sig;
          marker.setIcon(L.divIcon({ className: "pin-wrap", html, iconSize: [0, 0], iconAnchor: [0, 0] }));
        }
      }
      marker.setZIndexOffset(selected ? 900 : (hot ? 800 : 300));
      seen.add(r.id);
    });
    D_MARKERS.forEach((marker, id) => {
      if (!seen.has(id)) { MAP.removeLayer(marker); D_MARKERS.delete(id); }
    });
  }

  function openDailyDetail(id, fromList) {
    const r = dailyRows().find((x) => x.id === id) || (DAILY.rows || []).find((x) => x.id === id);
    if (!r) return;
    state.selected = "d:" + id;
    state.psSelected = null;
    const matched = findComplexByName(r.name);
    renderMarkers();
    document.querySelectorAll(".drow").forEach((row) => row.classList.toggle("selected", row.dataset.did === id));
    renderDailyDetail(r, matched);
    $("detailPanel").classList.add("open");
    if (isMobile()) setSheet(0.97);
    if (matched && (fromList || isMobile())) flyToComplex(matched);
    const scroller = $("detailPanel").querySelector(".detail-body");
    if (scroller) scroller.scrollTop = 0;
  }

  function renderDailyDetail(r, matched) {
    const cells = [
      r.price ? `<div class="dcell key"><div class="k">거래 금액</div><div class="v mono">${fmtEok(r.price)}</div></div>` : "",
      r.area_m2 ? `<div class="dcell"><div class="k">전용면적</div><div class="v mono">${pct(r.area_m2, 2)}㎡ <small>${r.pyeong ? r.pyeong + "평" : ""}</small></div></div>` : "",
      r.ratio ? `<div class="dcell key"><div class="k">최고가 대비</div><div class="v mono">${pct(r.ratio, 1)}% <small>${r.type_peak ? "타입최고 " + fmtShort(r.type_peak) : ""}</small></div></div>` : "",
      (r.vol3m !== null && r.vol3m !== undefined) ? `<div class="dcell"><div class="k">3개월 거래</div><div class="v mono">${r.vol3m}건</div></div>` : "",
      r.type_peak ? `<div class="dcell"><div class="k">타입 최고가</div><div class="v mono">${fmtEok(r.type_peak)}</div></div>` : "",
      r.jeonse ? `<div class="dcell"><div class="k">전세가</div><div class="v mono">${fmtEok(r.jeonse)}</div></div>` : "",
      r.floor ? `<div class="dcell"><div class="k">층 · 거래방식</div><div class="v" style="font-size:13px">${r.floor}층 · ${esc(r.deal || "—")}</div></div>` : "",
      r.built ? `<div class="dcell"><div class="k">준공 · 세대수</div><div class="v" style="font-size:13px">${r.built}년${r.age ? ` (${r.age}년차)` : ""}${r.units ? ` · ${r.units.toLocaleString("ko-KR")}세대` : ""}</div></div>` : "",
      (r.far || r.bcr) ? `<div class="dcell"><div class="k">용적률 · 건폐율</div><div class="v" style="font-size:13px">${r.far ? pct(r.far, 1) + "%" : "—"} / ${r.bcr ? pct(r.bcr, 1) + "%" : "—"}</div></div>` : "",
      r.elementary ? `<div class="dcell wide"><div class="k">학군</div><div class="v" style="font-size:13px">${esc(r.elementary)}${r.walk_min ? ` 도보 ${r.walk_min}분` : ""}${r.distance_m ? ` (${r.distance_m}m)` : ""}${r.mid_district ? ` · ${esc(r.mid_district)}` : ""}</div></div>` : "",
    ].filter(Boolean).join("");

    const kakaoQ = `${r.name} ${r.gu} ${r.dong}`;
    const links = `
      ${matched ? `<button class="link-btn primary" id="dGoFit">HomeFit 단지 상세</button>` : ""}
      <a class="link-btn" href="https://map.kakao.com/link/search/${encodeURIComponent(kakaoQ)}" target="_blank" rel="noopener">카카오맵 ${ICON.ext}</a>
      <a class="link-btn" href="https://land.naver.com/search/search.naver?query=${encodeURIComponent(kakaoQ)}" target="_blank" rel="noopener">네이버부동산</a>
      ${DAILY.source ? `<a class="link-btn" href="${DAILY.source.url}" target="_blank" rel="noopener">신고 자료</a>` : ""}`;

    $("detailPanel").innerHTML = `
      <div class="detail-head">
        <button class="icon-btn d-back" id="detailClose" aria-label="목록으로 돌아가기">${ICON.back}</button>
        <div class="detail-head-main">
          <div class="badges">
            <span class="badge b-ps-soon">오늘의 실거래</span>
            ${r.sin ? `<span class="badge b-ok">🔥 ${r.ratio >= 100 ? "신고가" : "평형신고가"}</span>` : ""}
            <span class="badge b-free">${esc(r.deal || "거래")}</span>
          </div>
          <div class="detail-title">${esc(r.name)}</div>
          <div class="detail-meta">${esc(r.where || r.gu + " " + r.dong)} · ${esc((r.contract || "").replace(/\./g, "."))} 계약</div>
        </div>
      </div>
      <div class="detail-body">
        <div class="banner ${r.sin ? "ok" : "warn"}">
          ${r.sin ? ICON.check : ICON.alert}
          <span>${r.sin
            ? `이번 거래가 직전 최고가를 넘어선 신고가입니다. 최고가 대비 ${pct(r.ratio || 0, 1)}%${r.delta ? ` · 직전 대비 ${r.delta > 0 ? "+" : "-"}${fmtEok(Math.abs(r.delta))}` : ""}.`
            : `최고가 대비 ${pct(r.ratio || 0, 1)}% 수준의 거래입니다${r.type_peak ? ` (타입최고 ${fmtEok(r.type_peak)})` : ""}.`}</span>
        </div>
        <div class="dgrid">${cells || `<div class="dcell wide"><div class="k">거래 정보</div><div class="v" style="font-size:13px">신고 자료에 상세 항목이 없습니다.</div></div>`}</div>
        ${matched ? `<div class="note"><b>HomeFit 등록 단지</b> · ${esc(matched.name)}${matched.m ? ` · 최근 3개월 ${matched.m.vol3m}건 · 최고가 대비 ${pct(matched.m.ratio, 1)}% (${esc(matched.m.type)}㎡)` : ""}</div>` : ""}
        <div class="section-label">지도에서 더 보기</div>
        <div class="link-row">${links}</div>
        <div class="rate-note">
          <b>자료 기준</b> · 국토교통부 실거래 신고분을 정리한 값입니다. 신고가·최고가 대비는 같은 타입 직전 최고가와 비교한 비율이고,
          3개월 건수는 해당 단지 전체 평형의 최근 3개월 신고 건수입니다. 계약 해제·정정 신고로 값이 달라질 수 있습니다.
          ${DAILY.generated_at ? `<br>불러온 시각 ${esc(DAILY.generated_at)}` : ""}
        </div>
      </div>`;

    $("detailClose").addEventListener("click", closeDetail);
    if ($("dGoFit")) {
      $("dGoFit").addEventListener("click", () => openDetail(matched.id, true));
    }
  }

  /* ── 시작 ──────────────────────────────────────────────── */
  let splashDone = false;
  function hideSplash(minDelayFrom) {
    if (splashDone) return;
    splashDone = true;
    const el = $("splash");
    if (!el) return;
    const wait = Math.max(0, 820 - (performance.now() - minDelayFrom));
    setTimeout(() => {
      el.classList.add("is-hidden");
      setTimeout(() => el.remove(), 620);
    }, wait);
  }

  async function boot() {
    const startedAt = performance.now();
    window.__HF__ = { get map() { return MAP; }, get state() { return state; }, get data() { return DATA; }, get costs() { return COSTS; }, fitZone, evalComplex, openCompare };
    initMap();
    bindEvents();
    initSheet();

    try {
      const res = await fetch("/api/load");
      if (!res.ok) throw new Error("load " + res.status);
      DATA = await res.json();
    } catch (e) {
      $("aptList").innerHTML = '<div class="empty"><b>데이터를 불러오지 못했습니다</b>잠시 후 새로고침해 주세요.</div>';
      hideSplash(startedAt);
      return;
    }

    if (!DATA.zones.some((z) => z.id === state.zone)) state.zone = "all";
    if (!Array.isArray(DATA.presales)) DATA.presales = [];
    if (DATA.stats_meta) STATS_AS_OF = DATA.stats_meta.as_of || "";
    STORY_COUNTS = DATA.story_counts || {};
    buildDailyIndex();
    if (Array.isArray(DATA.story_tags) && DATA.story_tags.length) STORY_TAGS = DATA.story_tags;
    state.compare = state.compare.filter((id) => DATA.complexes.some((c) => c.id === id));
    [...FAVS].forEach((id) => { if (!DATA.complexes.some((c) => c.id === id)) FAVS.delete(id); });

    if (DATA.policy && DATA.policy.summary) {
      $("policyNote").innerHTML = `<strong>2026년 12월 기준</strong> · ${DATA.policy.summary.replace(/^2026년 12월 기준 · /, "")}`;
    }

    $("sortSelect").value = state.sort;
    $("sortSelectMobile").value = state.sort;
    if (isMobile()) setSheet(0.30, false);

    await loadCosts();
    initRegions();
    renderZoneChips();
    renderHeader();
    renderViewChrome();
    syncStoryTotal();
    await refreshBudgets();
    refreshPresalePlans();
    if (state.view === "daily") fetchDaily();
    renderCompareBar();
    fitZone(false);
    setTimeout(() => { if (MAP) MAP.invalidateSize(); fitZone(false); }, 320);
    hideSplash(startedAt);
  }

  document.addEventListener("DOMContentLoaded", boot);

  if ("serviceWorker" in navigator) {
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("/sw.js").catch(() => {});
    });
  }
})();
