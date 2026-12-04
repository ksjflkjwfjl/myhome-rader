/* HomeFit — 내집마련 레이더
   데이터: /api/load (단지·규제경계·12개월 흐름) / 예산: /api/calc / 취득세·복비: /api/costs
   화면: Zillow·Redfin식 필터 바 · 지도↔카드 양방향 · BuyAbility 분포 · 총 필요 현금 · 3단지 비교 */

(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const PREFIX = "myhome_radar_v3_";
  const MAX_CMP = 3;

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

  const FAVS = new Set(store.json("favs", []));

  const state = {
    mode: store.get("mode", "live"),
    income: store.get("income", 8000),
    cash: store.get("cash", 30000),
    existing_debt: 0,
    buyer: store.get("buyer", "first"),
    rateType: store.get("rate", "periodic5"),
    baseRate: store.get("baseRate", 4.2),
    years: store.get("years", 30),
    size: store.get("size", "p84"),
    zone: store.get("zone", "all"),
    sort: store.get("sort", "fit"),
    q: "",
    noReg: store.get("noReg", false),
    noToheo: store.get("noToheo", false),
    favOnly: store.get("favOnly", false),
    selected: null,
    hot: null,
    compare: store.json("compare", []).filter((x) => typeof x === "string").slice(0, MAX_CMP),
  };

  let DATA = { complexes: [], regions: null, zones: [], policy: {} };
  let BUDGETS = null;
  let COSTS = {};
  let MAP = null;
  let REGION_LAYER = null;
  const MARKERS = new Map();
  const CARD_EL = new Map();
  let calcSeq = 0;
  let calcTimer = null;
  let sparkSeq = 0;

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
    const price = c[state.size];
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
      case "gyeonggi": return c.zone === "gyeonggi";
      case "local": return c.zone === "local";
      case "gangwon_jeju": return c.zone === "gangwon_jeju";
      default: return true;
    }
  };

  const matchesQuery = (c, q) => {
    if (!q) return true;
    const hay = [c.name, c.region, c.district, c.dong, c.station, c.reg_label].join(" ").toLowerCase();
    return hay.includes(q.toLowerCase());
  };

  function filterRows() {
    const q = state.q.trim();
    return DATA.complexes.filter((c) => (
      zoneMatch(c)
      && matchesQuery(c, q)
      && (!state.noReg || !c.regulated)
      && (!state.noToheo || !c.toheo)
      && (!state.favOnly || FAVS.has(c.id))
    ));
  }

  function scoredList() {
    const rows = filterRows().map((c) => ({ c, ev: evalComplex(c) }));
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
    const items = DATA.complexes.map((c) => ({ id: c.id, p84: c.p84, p59: c.p59 }));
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
      out[c.id] = { p84: localClosing(c.p84), p59: localClosing(c.p59) };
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
            <div class="pc-price mono">${priceLine}</div>
            <div class="pc-price-k">${state.mode === "gap" && !c.toheo ? "필요 갭" : sizeLabel()}</div>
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

  const sizeLabel = () => (state.size === "p84" ? "84㎡" : "59㎡");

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
      el.innerHTML = `<div class="empty"><b>조건에 맞는 단지가 없습니다</b>검색어를 지우거나 권역·필터를 바꿔 보세요.</div>`;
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
      : `<span class="fhint">카드를 눌러 상세 · 하트로 찜 · 비교로 1:1 대조</span>`;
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
    declutterRaf = requestAnimationFrame(() => { declutterRaf = 0; declutter(); });
  }

  function declutter() {
    if (!MAP) return;
    const zoom = MAP.getZoom();
    const rank = { ok: 0, near: 1, over: 2, "toheo-no": 3 };
    const items = [];
    MARKERS.forEach((marker, id) => {
      const c = marker._c;
      if (!c) return;
      const ev = evalComplex(c);
      const p = MAP.latLngToContainerPoint([c.lat, c.lng]);
      const text = state.mode === "gap" ? (c.toheo ? "토허제" : "갭 " + fmtShort(ev.gapNeed)) : fmtShort(ev.price);
      items.push({
        marker, ev, c, x: p.x, y: p.y,
        w: Math.max(46, text.length * 8.6 + 22),
        h: zoom >= 13 ? 44 : 28,
        prio: (state.selected === id || state.hot === id ? -1000 : 0) + rank[ev.status] * 100 + Math.min(99, ev.price / 100000 * 99),
      });
    });
    items.sort((a, b) => a.prio - b.prio);
    const placed = [];
    items.forEach((it) => {
      const box = { l: it.x - it.w / 2, r: it.x + it.w / 2, t: it.y - it.h, b: it.y + 2 };
      const hit = placed.some((o) => !(box.r < o.l || box.l > o.r || box.b < o.t || box.t > o.b));
      const force = state.selected === it.c.id || state.hot === it.c.id;
      const el = it.marker.getElement();
      if (el) el.classList.toggle("pin--hidden", hit && !force);
      if (!hit || force) placed.push(box);
    });
  }

  function fitZone(animate = true) {
    if (!MAP) return;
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
      maxZoom: state.zone === "all" ? 8 : 14,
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
    state.selected = id;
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
    $("detailPanel").classList.remove("open");
    renderMarkers();
    document.querySelectorAll(".pcard").forEach((row) => row.classList.remove("selected"));
    if (isMobile()) setSheet(0.56);
  }

  function renderDetail(c, ev) {
    const regCls = c.reg_type === "toheo" ? "b-toheo" : c.reg_type === "reg" ? "b-reg" : "b-free";
    const stCls = ev.status === "ok" ? "b-ok" : ev.status === "near" ? "b-near" : ev.status === "toheo-no" ? "b-toheo" : "b-over";
    const other = state.size === "p84" ? c.p59 : c.p84;
    const otherLabel = state.size === "p84" ? "59㎡" : "84㎡";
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
      <div class="dcell"><div class="k">${otherLabel} 실거래</div><div class="v mono">${fmtEok(other)}</div></div>
      <div class="dcell"><div class="k">실거주 의무</div><div class="v" style="font-size:13px">${c.toheo ? "2년 (토허제)" : "없음"}</div></div>`
      : `
      <div class="dcell key"><div class="k">${sizeLabel()} 실거래</div><div class="v mono">${fmtEok(ev.price)}</div></div>
      <div class="dcell key"><div class="k">필요 대출</div><div class="v mono">${fmtEok(plan ? plan.loan : ev.needLoan)}${plan && plan.capped ? `<small>한도 초과</small>` : ""}</div></div>
      <div class="dcell"><div class="k">추정 전세 (${c.jeonse_ratio}%)</div><div class="v mono">${fmtEok(ev.jeonse)}</div></div>
      <div class="dcell"><div class="k">전세 끼고 갭</div><div class="v mono">${fmtEok(ev.gapNeed)}</div></div>
      <div class="dcell"><div class="k">월 원리금 (${state.years}년 · ${state.baseRate.toFixed(1)}%)</div><div class="v mono">${(plan ? plan.monthly : ev.monthly).toLocaleString("ko-KR")}만</div></div>
      <div class="dcell"><div class="k">${otherLabel} 실거래</div><div class="v mono">${fmtEok(other)}</div></div>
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
      <div class="detail-body">
        <div class="banner ${bannerCls}">
          ${bannerCls === "ok" ? ICON.check : ICON.alert}
          <span>${bannerText}</span>
        </div>
        ${cashCardHTML(c, ev, plan)}
        <div class="dgrid">${cells}</div>
        ${trendChart(c)}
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
      </div>`;

    $("detailClose").addEventListener("click", closeDetail);
    $("detailFav").addEventListener("click", () => toggleFav(c.id));
    $("detailCmp").addEventListener("click", () => toggleCompare(c.id));
  }

  /* ── 찜 · 비교 ─────────────────────────────────────────── */
  function toggleFav(id) {
    if (FAVS.has(id)) FAVS.delete(id); else FAVS.add(id);
    store.setJson("favs", [...FAVS]);
    syncFavCount();
    renderList();
    if (state.selected === id) {
      const c = DATA.complexes.find((x) => x.id === id);
      if (c) renderDetail(c, evalComplex(c));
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
      return c ? { c, ev: evalComplex(c), plan: cashPlan(c, evalComplex(c)) } : null;
    }).filter(Boolean);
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
        $("buyBox").scrollIntoView({ behavior: "smooth", block: "start" });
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
  }

  function closeDetailIfFilteredOut() {
    if (!state.selected) return;
    const c = DATA.complexes.find((x) => x.id === state.selected);
    if (!c || !zoneMatch(c)) closeDetail();
  }

  /* ── 전체 렌더 ─────────────────────────────────────────── */
  function renderAll() {
    renderHeader();
    renderBuyBox();
    renderList();
    renderCompareBar();
  }

  /* ── 이벤트 ────────────────────────────────────────────── */
  function bindEvents() {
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
        if (c) renderDetail(c, evalComplex(c));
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
      state.sort = e.target.value;
      store.set("sort", state.sort);
      $("sortSelect").value = state.sort;
    $("sortSelectMobile").value = state.sort;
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
        if (!$("cmpModal").hidden) closeCompare();
        else if ($("detailPanel").classList.contains("open")) closeDetail();
        else if (panel.classList.contains("open")) setCond(false);
      }
    });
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
    await refreshBudgets();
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
