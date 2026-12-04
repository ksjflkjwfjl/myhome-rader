/* 내집마련 레이더 — 프론트엔드
   데이터: /api/load (단지·규제경계·정책) / 예산: /api/calc (서버 역산) */

(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const PREFIX = "myhome_radar_v2_";

  const store = {
    get(k, def) {
      try {
        const v = localStorage.getItem(PREFIX + k);
        if (v === null) return def;
        return typeof def === "number" ? (isNaN(Number(v)) ? def : Number(v)) : v;
      } catch (e) { return def; }
    },
    set(k, v) { try { localStorage.setItem(PREFIX + k, String(v)); } catch (e) {} },
  };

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
    zone: store.get("zone", "seoul_all"),
    sort: store.get("sort", "fit"),
    q: "",
    selected: null,
  };

  let DATA = { complexes: [], regions: null, zones: [], policy: {} };
  let BUDGETS = null;
  let MAP = null;
  let REGION_LAYER = null;
  let TILE_OK = false;
  const MARKERS = new Map();
  let calcSeq = 0;
  let calcTimer = null;

  /* ── 숫자 서식 ─────────────────────────────────────────── */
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
  const fmtWon = (man) => Math.round(man).toLocaleString("ko-KR") + "만원";

  /* ── 대출 계산 (서버 /api/calc 와 동일 수식 · 상세 표시용) ── */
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
    const b = BUDGETS || { metro_nonreg: { max_price: 0, bottleneck: "" }, metro_reg: { max_price: 0 }, local: { max_price: 0 } };

    if (state.mode === "gap") {
      if (c.toheo) {
        return { status: "toheo-no", price, jeonse, gapNeed, diff: gapNeed - state.cash, label: "토허제", scope: b[scopeKeyFor(c)] };
      }
      const diff = gapNeed - state.cash;
      const status = diff <= 0 ? "ok" : diff <= 10000 ? "near" : "over";
      return {
        status, price, jeonse, gapNeed, diff, scope: b[scopeKeyFor(c)],
        label: diff <= 0 ? "갭투자 가능" : "+" + fmtShort(diff) + " 부족",
      };
    }

    const scope = b[scopeKeyFor(c)];
    const diff = price - scope.max_price;
    const status = diff <= 0 ? "ok" : diff <= 10000 ? "near" : "over";
    const needLoan = Math.max(0, price - state.cash);
    const monthly = Math.round(monthlyPayment(needLoan, state.baseRate, state.years));
    return {
      status, price, jeonse, gapNeed, diff, scope, needLoan, monthly,
      label: diff <= 0 ? "매수 가능" : "+" + fmtShort(diff) + " 부족",
    };
  }

  /* ── 필터 ──────────────────────────────────────────────── */
  const zoneMatch = (c) => {
    switch (state.zone) {
      case "seoul_all": return c.region === "서울";
      case "gangnam": return c.zone === "gangnam";
      case "core": return c.zone === "core";
      case "seoul_mid": return c.zone === "seoul_mid" || c.zone === "seoul_north";
      case "gyeonggi": return c.zone === "gyeonggi";
      case "local": return c.zone === "local";
      default: return true;
    }
  };

  const matchesQuery = (c, q) => {
    if (!q) return true;
    const hay = [c.name, c.region, c.district, c.dong, c.station, c.reg_label].join(" ").toLowerCase();
    return hay.includes(q.toLowerCase());
  };

  function scoredList() {
    const q = state.q.trim();
    const list = DATA.complexes.filter((c) => zoneMatch(c) && matchesQuery(c, q));
    const rows = list.map((c) => ({ c, ev: evalComplex(c) }));
    const order = { ok: 0, near: 1, over: 2, "toheo-no": 3 };
    if (state.sort === "fit") {
      rows.sort((a, b) => (order[a.ev.status] - order[b.ev.status]) || (Math.abs(a.ev.diff) - Math.abs(b.ev.diff)));
    } else if (state.sort === "price_asc") {
      rows.sort((a, b) => a.ev.price - b.ev.price);
    } else if (state.sort === "jeonse_desc") {
      rows.sort((a, b) => b.c.jeonse_ratio - a.c.jeonse_ratio);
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
    calcTimer = setTimeout(refreshBudgets, 160);
  }

  let errorShown = false;
  function flashBudgetError() {
    if (errorShown) return;
    errorShown = true;
    const el = $("budgetCards");
    if (el) el.innerHTML = '<div class="empty" style="padding:16px 0"><b>예산 계산 연결 실패</b>잠시 후 조건을 다시 움직여 주세요.</div>';
  }

  /* ── 예산 카드 ─────────────────────────────────────────── */
  function renderBudgets() {
    if (!BUDGETS) return;
    const sel = state.selected ? DATA.complexes.find((c) => c.id === state.selected) : null;
    const hlKey = sel ? scopeKeyFor(sel) : null;

    const card = (key, title, tag, b) => {
      if (!b) return "";
      const hl = key === hlKey ? " hl" : "";
      return `
        <div class="bcard${hl}">
          <div class="bcard-top">
            <span class="bcard-k">${title}${tag ? `<span class="tag">${tag}</span>` : ""}</span>
            <span class="bcard-v mono">${fmtShort(b.max_price)}</span>
          </div>
          <div class="bcard-meta">
            <span>대출 <b>${fmtShort(b.max_loan)}</b></span>
            <span>월 <b>${Math.round(b.monthly_payment).toLocaleString("ko-KR")}만</b></span>
            ${b.ltv_pct ? `<span>LTV <b>${b.ltv_pct}%</b></span>` : ""}
          </div>
          <div class="bcard-bn">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" aria-hidden="true">
              <path d="M12 8v5M12 16.5v.5"></path><circle cx="12" cy="12" r="9"></circle>
            </svg>
            ${b.bottleneck}
          </div>
        </div>`;
    };

    $("budgetCards").innerHTML =
      card("metro_nonreg", "수도권 비규제", "", BUDGETS.metro_nonreg) +
      card("metro_reg", "서울·경기 규제지역", "토허제 포함", BUDGETS.metro_reg) +
      card("local", "지방 비규제", "", BUDGETS.local);
  }

  /* ── 갭 요약 ───────────────────────────────────────────── */
  function renderGapStrip() {
    const strip = $("gapStrip");
    if (state.mode !== "gap") { strip.hidden = true; strip.innerHTML = ""; return; }
    strip.hidden = false;
    const rows = scoredList().filter((r) => !r.c.toheo);
    const okRows = rows.filter((r) => r.ev.status === "ok");
    const minGap = rows.length ? Math.min(...rows.map((r) => r.ev.gapNeed)) : 0;
    const avgRatio = rows.length ? Math.round(rows.reduce((s, r) => s + r.c.jeonse_ratio, 0) / rows.length) : 0;
    strip.innerHTML = `
      <div class="gap-cell accent"><div class="k">갭투자 가능</div><div class="v mono">${okRows.length}곳</div></div>
      <div class="gap-cell"><div class="k">최소 필요 갭</div><div class="v mono">${fmtShort(minGap)}</div></div>
      <div class="gap-cell"><div class="k">평균 전세가율</div><div class="v mono">${avgRatio}%</div></div>`;
  }

  /* ── 목록 ──────────────────────────────────────────────── */
  function renderList() {
    const rows = scoredList();
    const okCount = rows.filter((r) => r.ev.status === "ok").length;
    const verb = state.mode === "gap" ? "갭투자 가능" : "매수 가능";
    $("listTitle").innerHTML = `${verb} <b>${okCount}</b>곳`;
    $("listCount").textContent = `전체 ${rows.length}곳 · ${state.size === "p84" ? "84㎡" : "59㎡"} 기준`;
    $("peekTitle").textContent = `${verb} ${okCount}곳`;
    const badge = state.mode === "gap"
      ? `갭 기준 ${fmtShort(state.cash)}`
      : (BUDGETS ? `예산 ${fmtShort(BUDGETS.metro_nonreg.max_price)}` : "예산 계산 중");
    $("peekSub").textContent = badge;

    const el = $("aptList");
    if (!rows.length) {
      el.innerHTML = `<div class="empty"><b>조건에 맞는 단지가 없습니다</b>검색어를 지우거나 권역·평형을 바꿔 보세요.</div>`;
      renderMarkers();
      return;
    }

    el.innerHTML = rows.map(({ c, ev }) => {
      const regCls = c.reg_type === "toheo" ? "b-toheo" : c.reg_type === "reg" ? "b-reg" : "b-free";
      const stCls = ev.status === "ok" ? "b-ok" : ev.status === "near" ? "b-near" : ev.status === "toheo-no" ? "b-toheo" : "b-over";
      let main, sub, subCls;
      if (state.mode === "gap") {
        main = c.toheo ? fmtEok(ev.price) : `갭 ${fmtShort(ev.gapNeed)}`;
        sub = c.toheo ? "실거주 2년 의무" : `전세 ${fmtShort(ev.jeonse)} · ${c.jeonse_ratio}%`;
        subCls = c.toheo ? "bad" : ev.status === "ok" ? "ok" : "warn";
      } else {
        main = fmtEok(ev.price);
        sub = ev.status === "ok"
          ? `월 ${ev.monthly.toLocaleString("ko-KR")}만 · 대출 ${fmtShort(ev.needLoan)}`
          : ev.label;
        subCls = ev.status === "ok" ? "ok" : ev.status === "near" ? "warn" : "";
      }
      return `
        <div class="apt-item${state.selected === c.id ? " selected" : ""}" data-id="${c.id}" role="button" tabindex="0">
          <div class="apt-l">
            <div class="apt-badges">
              <span class="badge ${regCls}">${c.reg_label}</span>
              <span class="badge ${stCls}">${ev.label}</span>
            </div>
            <div class="apt-name">${c.name}</div>
            <div class="apt-meta">${c.district} ${c.dong} · ${c.year}년 · ${c.units.toLocaleString("ko-KR")}세대</div>
          </div>
          <div class="apt-r">
            <div class="apt-price mono">${main}</div>
            <div class="apt-sub ${subCls}">${sub}</div>
          </div>
        </div>`;
    }).join("");

    el.querySelectorAll(".apt-item").forEach((row) => {
      const id = row.dataset.id;
      row.addEventListener("click", () => openDetail(id, true));
      row.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openDetail(id, true); }
      });
    });

    renderMarkers();
  }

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
    }).setView([37.55, 126.98], 11);

    const osm = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19,
      crossOrigin: true,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    }).addTo(MAP);

    let tileErrors = 0;
    let fallbackUsed = false;
    osm.on("tileerror", () => {
      tileErrors += 1;
      if (tileErrors >= 3 && !fallbackUsed) {
        fallbackUsed = true;
        MAP.removeLayer(osm);
        L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}", {
          maxZoom: 19,
          attribution: 'Tiles &copy; Esri &mdash; Esri, DeLorme, NAVTEQ',
        }).addTo(MAP);
      }
    });
    osm.on("tileload", () => { TILE_OK = true; });

    MAP.on("zoomend", () => {
      const z = MAP.getZoom();
      $("mapPane").classList.toggle("map--detail", z >= 13);
      scheduleDeclutter();
    });
    MAP.on("moveend", scheduleDeclutter);

    MAP.on("click", () => {
      if (state.selected) closeDetail();
      else if (isMobile()) setSheet(0.34);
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
          weight: 1.6,
          opacity: 0.62,
          fillColor: toheo ? "#DC2626" : "#D97706",
          fillOpacity: toheo ? 0.11 : 0.085,
          interactive: true,
        };
      },
      onEachFeature: (f, layer) => {
        const p = f.properties;
        const label = p.level === "toheo" ? "토허제 · 투기과열지구" : "규제지역 (LTV 40%)";
        layer.bindTooltip(`<b>${p.name}</b><br>${label}`, {
          className: "region-tip", sticky: true, direction: "top", opacity: 1,
        });
        layer.on("mouseover", () => layer.setStyle({ fillOpacity: p.level === "toheo" ? 0.19 : 0.16 }));
        layer.on("mouseout", () => layer.setStyle({ fillOpacity: p.level === "toheo" ? 0.11 : 0.085 }));
        layer.on("click", (e) => {
          L.DomEvent.stopPropagation(e);
          MAP.fitBounds(layer.getBounds(), { padding: [36, 36], maxZoom: 14 });
        });
      },
    }).addTo(MAP);
  }

  function pinHTML(c, ev, dim) {
    let text;
    if (state.mode === "gap") text = c.toheo ? "토허제" : "갭 " + fmtShort(ev.gapNeed);
    else text = fmtShort(ev.price);
    return `<div class="pin pin--${ev.status}${state.selected === c.id ? " selected" : ""}${dim ? " pin--dim" : ""}">
      <span class="pin-body"><span class="pin-price">${text}</span></span>
      <span class="pin-tail"></span>
      <span class="pin-name">${c.name}</span>
    </div>`;
  }

  const zOrder = { ok: 400, near: 300, over: 200, "toheo-no": 100 };

  function renderMarkers() {
    if (!MAP) return;
    const q = state.q.trim();
    const zoneRows = DATA.complexes.filter(zoneMatch);
    const seen = new Set();

    zoneRows.forEach((c) => {
      const ev = evalComplex(c);
      const dim = q && !matchesQuery(c, q);
      const html = pinHTML(c, ev, dim);
      let marker = MARKERS.get(c.id);
      if (!marker) {
        marker = L.marker([c.lat, c.lng], {
          icon: L.divIcon({ className: "pin-wrap", html, iconSize: [0, 0], iconAnchor: [0, 0] }),
          riseOnHover: true,
        });
        marker._c = c;
        marker.on("click", (e) => {
          L.DomEvent.stopPropagation(e);
          openDetail(c.id, true);
        });
        marker.addTo(MAP);
        MARKERS.set(c.id, marker);
      } else {
        marker._c = c;
        marker.setIcon(L.divIcon({ className: "pin-wrap", html, iconSize: [0, 0], iconAnchor: [0, 0] }));
      }
      marker.setZIndexOffset(zOrder[ev.status] || 0);
      seen.add(c.id);
    });

    MARKERS.forEach((marker, id) => {
      if (!seen.has(id)) { MAP.removeLayer(marker); MARKERS.delete(id); }
    });

    scheduleDeclutter();
  }

  /* 가격 말풍선 겹침 정리 — 상태·가격 순으로 우선 배치, 겹치는 말풍선은 숨김 */
  let declutterRaf = 0;
  function scheduleDeclutter() {
    if (declutterRaf) return;
    declutterRaf = requestAnimationFrame(() => {
      declutterRaf = 0;
      declutter();
    });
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
        marker, ev, c,
        x: p.x, y: p.y,
        w: Math.max(44, text.length * 8.4 + 20),
        h: zoom >= 13 ? 44 : 28,
        prio: (state.selected === id ? -1000 : 0) + rank[ev.status] * 100 + Math.min(99, ev.price / 100000 * 99),
      });
    });
    items.sort((a, b) => a.prio - b.prio);
    const placed = [];
    items.forEach((it) => {
      const box = { l: it.x - it.w / 2, r: it.x + it.w / 2, t: it.y - it.h, b: it.y + 2 };
      const hit = placed.some((o) => !(box.r < o.l || box.l > o.r || box.b < o.t || box.t > o.b));
      const el = it.marker.getElement();
      if (el) el.classList.toggle("pin--hidden", hit);
      if (!hit) placed.push(box);
    });
  }

  function fitZone(animate = true) {
    if (!MAP) return;
    const pts = DATA.complexes.filter(zoneMatch).map((c) => [c.lat, c.lng]);
    if (!pts.length) return;
    const mapH = MAP.getSize().y || 1;
    const bottomPad = isMobile() ? Math.round(Math.min(viewportH() * 0.42, mapH * 0.46)) : 50;
    const bounds = L.latLngBounds(pts);
    MAP.fitBounds(bounds, {
      paddingTopLeft: [46, 76],
      paddingBottomRight: [46, bottomPad],
      maxZoom: 14,
      animate,
    });
  }

  function flyToComplex(c) {
    if (!MAP) return;
    const targetZoom = Math.max(MAP.getZoom(), 14);
    const bottomPad = isMobile() ? viewportH() * 0.55 : 120;
    const pt = MAP.project([c.lat, c.lng], targetZoom);
    pt.y += bottomPad / 2 - 40;
    const target = MAP.unproject(pt, targetZoom);
    MAP.flyTo(target, targetZoom, { duration: 0.55 });
  }

  /* ── 상세 패널 ─────────────────────────────────────────── */
  const ICON = {
    check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6L9 17l-5-5"></path></svg>',
    alert: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M12 8v5M12 16.4v.6"></path><path d="M10.3 3.9L2.5 17.4A1.8 1.8 0 004 20h16a1.8 1.8 0 001.5-2.6L13.7 3.9a1.9 1.9 0 00-3.4 0z"></path></svg>',
    close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M15 6l-6 6 6 6"></path></svg>',
    ext: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" aria-hidden="true"><path d="M7 17L17 7M9 7h8v8"></path></svg>',
  };

  function openDetail(id, fromList) {
    const c = DATA.complexes.find((x) => x.id === id);
    if (!c) return;
    state.selected = id;
    const ev = evalComplex(c);
    renderMarkers();
    renderBudgets();
    document.querySelectorAll(".apt-item").forEach((row) => {
      row.classList.toggle("selected", row.dataset.id === id);
    });
    renderDetail(c, ev);
    $("detailPanel").classList.add("open");
    if (isMobile()) setSheet(0.92);
    if (fromList || isMobile()) flyToComplex(c);
    const scroller = $("detailPanel").querySelector(".detail-body");
    if (scroller) scroller.scrollTop = 0;
  }

  function closeDetail() {
    state.selected = null;
    $("detailPanel").classList.remove("open");
    renderMarkers();
    renderBudgets();
    document.querySelectorAll(".apt-item").forEach((row) => row.classList.remove("selected"));
    if (isMobile()) setSheet(0.56);
  }

  function renderDetail(c, ev) {
    const regCls = c.reg_type === "toheo" ? "b-toheo" : c.reg_type === "reg" ? "b-reg" : "b-free";
    const stCls = ev.status === "ok" ? "b-ok" : ev.status === "near" ? "b-near" : ev.status === "toheo-no" ? "b-toheo" : "b-over";
    const sizeLabel = state.size === "p84" ? "84㎡" : "59㎡";
    const other = state.size === "p84" ? c.p59 : c.p84;
    const otherLabel = state.size === "p84" ? "59㎡" : "84㎡";
    let bannerCls = "warn", bannerText = "";

    if (state.mode === "gap") {
      if (c.toheo) {
        bannerCls = "bad";
        bannerText = `토지거래허가구역(${c.district})입니다. 매수 시 2년 실거주 의무가 붙어 전세 승계 갭투자가 원칙적으로 불가합니다.`;
      } else if (ev.diff <= 0) {
        bannerCls = "ok";
        bannerText = `보유 현금 ${fmtEok(state.cash)}으로 갭투자 가능합니다. 필요 갭 ${fmtEok(ev.gapNeed)}, 여유 ${fmtEok(-ev.diff)}.`;
      } else {
        bannerText = `갭투자에 현금 ${fmtEok(ev.diff)}이 더 필요합니다. (매매 ${fmtEok(ev.price)} − 전세 ${fmtEok(ev.jeonse)})`;
      }
    } else if (ev.status === "ok") {
      bannerCls = "ok";
      bannerText = `내 조건으로 매수 가능합니다. 현금 ${fmtEok(state.cash)} + 대출 ${fmtEok(ev.needLoan)}, 월 원리금 약 ${ev.monthly.toLocaleString("ko-KR")}만원.`;
    } else {
      bannerText = `이 지역 예산 한도(${fmtEok(ev.scope.max_price)})보다 ${fmtEok(ev.diff)} 높습니다. 병목: ${ev.scope.bottleneck}.`;
    }

    const cells = state.mode === "gap"
      ? `
        <div class="dcell key"><div class="k">${sizeLabel} 실거래</div><div class="v mono">${fmtEok(ev.price)}</div></div>
        <div class="dcell key"><div class="k">전세 끼고 필요 갭</div><div class="v mono">${fmtEok(ev.gapNeed)}</div></div>
        <div class="dcell"><div class="k">추정 전세 (${c.jeonse_ratio}%)</div><div class="v mono">${fmtEok(ev.jeonse)}</div></div>
        <div class="dcell"><div class="k">보유현금 대비</div><div class="v mono">${ev.diff <= 0 ? "여유 " + fmtShort(-ev.diff) : "부족 " + fmtShort(ev.diff)}</div></div>
        <div class="dcell"><div class="k">${otherLabel} 실거래</div><div class="v mono">${fmtEok(other)}</div></div>
        <div class="dcell"><div class="k">실거주 의무</div><div class="v" style="font-size:13px">${c.toheo ? "2년 (토허제)" : "없음"}</div></div>`
      : `
        <div class="dcell key"><div class="k">${sizeLabel} 실거래</div><div class="v mono">${fmtEok(ev.price)}</div></div>
        <div class="dcell key"><div class="k">필요 대출</div><div class="v mono">${fmtEok(ev.needLoan)}</div></div>
        <div class="dcell"><div class="k">추정 전세 (${c.jeonse_ratio}%)</div><div class="v mono">${fmtEok(ev.jeonse)}</div></div>
        <div class="dcell"><div class="k">전세 끼고 갭</div><div class="v mono">${fmtEok(ev.gapNeed)}</div></div>
        <div class="dcell"><div class="k">월 원리금 (${state.years}년 · ${state.baseRate.toFixed(1)}%)</div><div class="v mono">${ev.monthly.toLocaleString("ko-KR")}만</div></div>
        <div class="dcell"><div class="k">${otherLabel} 실거래</div><div class="v mono">${fmtEok(other)}</div></div>
        <div class="dcell wide"><div class="k">이 지역 예산 한도</div><div class="v mono">${fmtEok(ev.scope.max_price)} <small>${ev.scope.bottleneck}</small></div></div>`;

    const lat = c.lat.toFixed(6);
    const lng = c.lng.toFixed(6);
    const kakao = `https://map.kakao.com/link/map/${encodeURIComponent(c.name)},${lat},${lng}`;
    const naver = `https://land.naver.com/search/search.naver?query=${encodeURIComponent(c.name + " " + c.dong)}`;
    const google = `https://www.google.com/maps/search/?api=1&query=${lat},${lng}`;

    $("detailPanel").innerHTML = `
      <div class="detail-head">
        <div>
          <div class="badges">
            <span class="badge ${regCls}">${c.reg_label}</span>
            <span class="badge b-free">${c.trade_date} 실거래</span>
            <span class="badge ${stCls}">${ev.label}</span>
          </div>
          <div class="detail-title">${c.name}</div>
          <div class="detail-meta">${c.region} ${c.district} ${c.dong} · ${c.year}년 · ${c.units.toLocaleString("ko-KR")}세대 · ${c.station}</div>
        </div>
        <button class="icon-btn" id="detailClose" aria-label="목록으로 돌아가기" style="padding:0 9px;height:32px">
          ${ICON.close}
        </button>
      </div>
      <div class="detail-body">
        <div class="banner ${bannerCls}">
          ${bannerCls === "ok" ? ICON.check : ICON.alert}
          <span>${bannerText}</span>
        </div>
        <div class="dgrid">${cells}</div>
        <div class="note"><b>실거래 기록</b> · ${c.note} (${c.trade_date} 신고 기준)</div>
        <div class="section-label">지도에서 더 보기</div>
        <div class="link-row">
          <a class="link-btn primary" href="${kakao}" target="_blank" rel="noopener">카카오맵 ${ICON.ext}</a>
          <a class="link-btn" href="${naver}" target="_blank" rel="noopener">네이버부동산</a>
          <a class="link-btn" href="${google}" target="_blank" rel="noopener">구글맵</a>
        </div>
        <div class="rate-note">
          <b>산출 기준</b> · 2026년 12월 금융위원회 3단계 스트레스 DSR(수도권·규제지역 3.0%, 주기형 40% 반영) ·
          주담대 상한 6억/4억/2억 · LTV 규제지역 40%(생애최초 70%) · 신생아특례는 DTI 60%·9억/4억 상한.
          전세가는 국토부 전세가율 기반 추정치이며 실제 계약과 다를 수 있습니다.
        </div>
      </div>`;

    $("detailClose").addEventListener("click", closeDetail);
  }

  /* ── 모바일 바텀시트 ───────────────────────────────────── */
  const isMobile = () => window.matchMedia("(max-width: 1020px)").matches;
  let sheetPx = 0;

  // 모바일 브라우저의 실제 보이는 높이 (innerHeight 왜곡 방지)
  function viewportH() {
    const vv = window.visualViewport;
    return Math.round(Math.min(window.innerHeight, (vv && vv.height) || window.innerHeight));
  }

  function sheetSnaps() {
    const h = viewportH();
    return [h * 0.30, h * 0.56, h * 0.92];
  }

  function setSheet(ratio, animate = true) {
    if (!isMobile()) { $("sidePane").style.height = ""; sheetPx = 0; return; }
    const h = viewportH();
    const px = Math.max(140, Math.min(h * 0.92, Math.round(h * ratio)));
    sheetPx = px;
    const pane = $("sidePane");
    pane.classList.toggle("dragging", !animate);
    pane.style.height = px + "px";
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
      const h = viewportH();
      const next = Math.max(80, Math.min(h * 0.94, startH + dy));
      sheetPx = next;
      $("sidePane").style.height = next + "px";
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
        $("budgetSection").scrollIntoView({ behavior: "smooth", block: "start" });
      } else {
        setSheet(snaps[0] / viewportH());
      }
    });
  }

  /* ── 헤더·조건 UI ──────────────────────────────────────── */
  const BUYER_LABEL = { first: "생애최초", newborn: "신생아특례", general: "일반무주택" };
  const RATE_LABEL = { periodic5: "5년 주기형", mixed5: "5년 혼합형", variable: "변동형" };

  function renderHeader() {
    document.querySelectorAll(".mode-btn").forEach((b) => {
      const on = b.dataset.mode === state.mode;
      b.classList.toggle("active", on);
      b.setAttribute("aria-selected", on ? "true" : "false");
    });
    if (BUDGETS) {
      $("mapBadgeText").textContent = state.mode === "gap"
        ? `갭 ${fmtShort(state.cash)} 보유`
        : `예산 ${fmtShort(BUDGETS.metro_nonreg.max_price)}`;
      $("mapModeBadge").querySelector(".k").textContent = state.mode === "gap" ? "갭투자" : "실거주";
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
        renderList();
        renderGapStrip();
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
    renderBudgets();
    renderGapStrip();
    renderList();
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

    const panel = $("filterPanel");
    $("filterBtn").addEventListener("click", () => {
      const open = panel.classList.toggle("open");
      $("filterBtn").setAttribute("aria-expanded", open ? "true" : "false");
      if (isMobile()) setSheet(0.30);
    });
    $("applyBtn").addEventListener("click", () => {
      panel.classList.remove("open");
      $("filterBtn").setAttribute("aria-expanded", "false");
      refreshBudgets();
    });
    $("resetBtn").addEventListener("click", () => {
      state.income = 8000; state.cash = 30000; state.buyer = "first";
      state.rateType = "periodic5"; state.baseRate = 4.2; state.years = 30;
      store.set("income", state.income); store.set("cash", state.cash);
      store.set("buyer", state.buyer); store.set("rate", state.rateType);
      store.set("baseRate", state.baseRate); store.set("years", state.years);
      renderHeader();
      refreshBudgets();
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
      renderHeader(); scheduleBudgets();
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

    let searchTimer = null;
    $("searchInput").addEventListener("input", (e) => {
      clearTimeout(searchTimer);
      const v = e.target.value;
      searchTimer = setTimeout(() => {
        state.q = v;
        renderList();
      }, 110);
    });

    $("sortSelect").addEventListener("change", (e) => {
      state.sort = e.target.value;
      store.set("sort", state.sort);
      renderList();
    });

    $("detailPanel").addEventListener("click", (e) => {
      if (e.target.classList.contains("detail-panel")) closeDetail();
    });

    window.addEventListener("resize", () => {
      if (MAP) MAP.invalidateSize();
      if (!isMobile()) $("sidePane").style.height = "";
    });

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        if ($("detailPanel").classList.contains("open")) closeDetail();
        else if (panel.classList.contains("open")) {
          panel.classList.remove("open");
          $("filterBtn").setAttribute("aria-expanded", "false");
        }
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
    const wait = Math.max(0, 900 - (performance.now() - minDelayFrom));
    setTimeout(() => {
      el.classList.add("is-hidden");
      setTimeout(() => el.remove(), 620);
    }, wait);
  }

  async function boot() {
    const startedAt = performance.now();
    window.__HF__ = { get map() { return MAP; }, get state() { return state; }, get data() { return DATA; }, fitZone, evalComplex };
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

    if (DATA.policy && DATA.policy.summary) {
      $("policyPill").textContent = "2026.12 · 스트레스 DSR 3.0% · 6·4·2억 상한";
      $("policyNote").innerHTML =
        `<strong>2026년 12월 기준</strong> · ${DATA.policy.summary.replace(/^2026년 12월 기준 · /, "")}`;
    }

    $("sortSelect").value = state.sort;
    if (isMobile()) setSheet(0.34, false);

    initRegions();
    renderZoneChips();
    renderHeader();
    await refreshBudgets();
    fitZone(false);
    setTimeout(() => { if (MAP) MAP.invalidateSize(); fitZone(false); }, 300);
    hideSplash(startedAt);
  }

  document.addEventListener("DOMContentLoaded", boot);

  // PWA — 서비스워커 등록 (설치 조건 충족)
  if ("serviceWorker" in navigator) {
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("/sw.js").catch(() => {});
    });
  }
})();
