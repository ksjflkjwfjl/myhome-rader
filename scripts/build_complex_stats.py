"""단지별 핵심 지표 스냅샷 빌드 — 아파트미(apt2.me) 공개 JSON(단지 검색·평형·차트·최근 거래)에서
HomeFit v6 카드에 쓰는 값(최고가 대비·3개월 거래량·최근 거래)을 뽑아 static/complex_stats.json 저장.

런타임에는 저장된 스냅샷만 읽는다(외부 요청 없음). 갱신:

    python scripts/build_complex_stats.py            # 전체 101단지
    python scripts/build_complex_stats.py songdo     # zone=songdo 만
"""

from __future__ import annotations

import json
import os
import re
import sys
import time
import urllib.parse
import urllib.request
from datetime import date

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, BASE_DIR)

import app as homefit  # noqa: E402

API = "https://apt2.me/apt/RtnJson.jsp"
UA = "Mozilla/5.0 (compatible; HomeFitBot/6.0; +https://myhome-radar.onrender.com)"
OUT = os.path.join(BASE_DIR, "static", "complex_stats.json")


def _get(params: dict) -> list:
    url = API + "?" + urllib.parse.urlencode(params)
    req = urllib.request.Request(url, headers={
        "User-Agent": UA, "Accept": "application/json", "Accept-Encoding": "identity",
        "X-Requested-With": "XMLHttpRequest", "Referer": "https://apt2.me/apt/chart.jsp",
    })
    with urllib.request.urlopen(req, timeout=12) as res:
        raw = res.read().decode("utf-8", "replace").strip()
    if not raw:
        return []
    try:
        return json.loads(raw)
    except Exception:
        m = re.search(r"(\[.*\])", raw, re.S)
        return json.loads(m.group(1)) if m else []


def norm(s: str) -> str:
    return re.sub(r"[\s·.\-()&]", "", s or "")


def loose(s: str) -> str:
    """차/단지/블럭 표기를 떼어 낸 비교용 문자열."""
    t = norm(s)
    t = re.sub(r"\d+차|" r"\d+단지|블럭|블록|BL", "", t)
    return t


def match_score(candidate: str, ours: str) -> int | None:
    """0 = 동일, 1 = 차/단지 표기만 다름, 2 = 앞뒤 2자 이내 차이, 3 = 포함 관계. 불일치는 None."""
    a, b = norm(candidate), norm(ours)
    if not a or not b:
        return None
    if a == b:
        return 0
    if loose(a) == loose(b):
        return 1
    if abs(len(a) - len(b)) <= 2 and (a.startswith(b) or a.endswith(b) or b.startswith(a) or b.endswith(a)):
        return 2
    if (a in b or b in a) and abs(len(a) - len(b)) <= 6:
        return 3
    return None


def query_variants(name: str):
    cleaned = re.sub(r"\(.*?\)", "", name or "")
    raws = [name, cleaned, (name or "").replace("&", "앤"), cleaned.replace("&", "앤")]
    out = []
    for raw in raws:
        base = norm(raw)
        if not base:
            continue
        cands = [base]
        stripped = re.sub(r"(\d+)차$", r"\1", base)
        cands.append(stripped)
        for pref in ("인천송도", "송도", "인천"):
            if base.startswith(pref) and len(base) > len(pref) + 2:
                cands.append(base[len(pref):])
        if len(base) > 5:
            cands.append(base[:-2])
            cands.append(base[-4:])
            cands.append(base[-3:])
        for c in cands:
            if c not in out:
                out.append(c)
    return out[:8]


def search(name: str, alias: str, dong: str, district: str, used: set) -> dict | None:
    names = [n for n in (name, alias) if n]
    tried = set()
    best = None  # (score, bonus, row)
    for nm in names:
        for query in query_variants(nm):
            if query in tried:
                continue
            tried.add(query)
            try:
                rows = _get({"level": "searchAPT", "danjiNm": query})
            except Exception:
                rows = []
            scored = []
            for r in rows:
                if r.get("DANJI_NM") in used:
                    continue
                sc = min((s for s in (match_score(r.get("DANJI_NM", ""), n) for n in names) if s is not None), default=None)
                if sc is None:
                    continue
                si = r.get("SI", "")
                bonus = 0 if (dong and dong in si) else 1
                if district and district in si:
                    bonus -= 0.5
                scored.append((sc + bonus, sc, len(norm(r.get("DANJI_NM", ""))), r))
            if scored:
                scored.sort(key=lambda x: (x[0], x[1], x[2]))
                top = scored[0]
                if best is None or top[0] < best[0]:
                    best = (top[0], top[1], top[3])
                if top[1] == 0:
                    return top[3]
    if best is None:
        return None
    # 최선 후보가 여러 단지와 동점(블록 차이 등)이면 임의 선택하지 않는다
    score0, raw0, row0 = best
    if raw0 > 1:
        try:
            check = _get({"level": "searchAPT", "danjiNm": norm(row0.get("DANJI_NM", ""))})
        except Exception:
            check = []
        rivals = [r for r in check if r.get("DANJI_NM") != row0.get("DANJI_NM") and r.get("DANJI_NM") not in used
                  and norm(r.get("DANJI_NM", "")) == norm(row0.get("DANJI_NM", ""))]
        if rivals:
            return None
    return row0


def parse_series(spark: str):
    """'[아파트] 송도SKVIEW 84㎡,2019-10:51600,...' → [(month, 만원)]"""
    body = spark.split(",", 1)[1] if "," in spark else ""
    out = []
    for pair in body.split(","):
        if ":" not in pair:
            continue
        m, v = pair.split(":", 1)
        try:
            out.append((m.strip(), int(float(v))))
        except ValueError:
            continue
    return out


def parse_amt(txt: str):
    t = (txt or "").replace(",", "")
    total = 0.0
    hit = False
    m = re.search(r"([0-9.]+)억", t)
    if m:
        total += float(m.group(1)) * 10000
        hit = True
        t = t.replace(m.group(0), "")
    m = re.search(r"([0-9.]+)천", t)
    if m:
        total += float(m.group(1)) * 1000
        hit = True
        t = t.replace(m.group(0), "")
    m = re.search(r"([0-9.]+)만", t)
    if m:
        total += float(m.group(1))
        hit = True
    return int(round(total)) if hit else (int(float(t)) if t.isdigit() else None)


def d2(s: str):
    try:
        y, m, dd = s.split(".")
        return date(2000 + int(y), int(m), int(dd))
    except Exception:
        return None


def build_one(c: dict, used: set) -> dict | None:
    found = search(c["name"], c.get("alias") or "", c["dong"], c["district"], used)
    if not found:
        return None
    doro, danji = found["DORO"], found["DANJI_NM"]
    si = (found.get("SI") or "").strip()
    # 동 이름이 주소에 없고 이름도 완전히 같지 않으면 다른 지역 동명 단지로 본다
    name_ok = norm(danji) == norm(c["name"]) or (c.get("alias") and norm(danji) == norm(c["alias"]))
    if c.get("dong") and c["dong"] not in si and not (name_ok and c["district"] in si):
        return None
    entry = {"doro": doro, "danji": danji, "si": si}

    # 평형 목록
    try:
        sizes = _get({"level": "junsize", "doro": doro, "danjiNm": danji, "area": doro, "gubun": "A"})
    except Exception:
        sizes = []
    type_sizes = []
    for s in sizes:
        try:
            type_sizes.append(int(float(s.get("JUN_SIZE"))))
        except (TypeError, ValueError):
            pass
    entry["types"] = sorted(set(type_sizes))

    # 84㎡(34평) 우선, 없으면 59/75/99 중 가까운 값
    pick = None
    for want in (84, 59, 99, 75, 101, 114):
        if want in type_sizes:
            pick = want
            break
    if pick is None and type_sizes:
        pick = min(type_sizes, key=lambda v: abs(v - 84))
    if pick is None:
        pick = 84
    entry["type"] = pick

    # 가격 흐름 → 역대 최고 / 현재
    try:
        rows = _get({"level": "chart1", "gubun": "A", "area": doro, "danjiNm": danji, "junSize": str(pick)})
    except Exception:
        rows = []
    series = parse_series(rows[0]["SPARK"]) if rows and rows[0].get("SPARK") else []
    if series:
        peak_month, peak = max(series, key=lambda x: x[1])
        now_month, now = series[-1]
        entry.update({
            "peak": peak, "peak_month": peak_month, "now": now, "now_month": now_month,
            "ratio": round(now / peak * 100, 1) if peak else None,
            "months": len(series),
        })

    # 최근 3개월 거래
    try:
        deals = _get({"level": "aptDetail", "doro": doro, "danjiNm": danji})
    except Exception:
        deals = []
    parsed = []
    for d in deals:
        dt = d2(d.get("CON_DATE", ""))
        amt = parse_amt(d.get("AMT", ""))
        parsed.append({
            "date": d.get("CON_DATE", ""), "amt": amt, "type": d.get("JUN_SIZE_NM", ""),
            "floor": int(d["FLR"]) if str(d.get("FLR", "")).isdigit() else None,
            "deal": d.get("REQ_GBN", ""), "_dt": dt,
        })
    valid = [p for p in parsed if p["_dt"]]
    entry["vol3m"] = len(valid)
    if valid:
        latest = max(p["_dt"] for p in valid)
        cutoff = date(latest.year - (1 if latest.month <= 3 else 0), ((latest.month - 4) % 12) + 1, latest.day)
        entry["vol3m"] = sum(1 for p in valid if p["_dt"] >= cutoff)
        entry["latest"] = latest.isoformat()
        entry["latest_amt"] = max(valid, key=lambda p: p["_dt"])["amt"]
    entry["deals"] = [{k: v for k, v in p.items() if k != "_dt"} for p in valid[:8]]
    entry["as_of"] = entry.get("now_month") or entry.get("latest")

    # 가격 규모 검증 — 우리 실거래가와 2배 이상 차이 나면 다른 단지로 본다
    ours = c.get("p84") or c.get("p59") or c.get("p114") or c.get("p150")
    if ours and entry.get("now") and entry.get("type") == 84:
        ratio = entry["now"] / float(ours)
        if ratio < 0.55 or ratio > 1.8:
            return None
    return entry


def main(argv):
    zones = set(argv[1:])
    old = {}
    if os.path.exists(OUT):
        try:
            old = json.load(open(OUT, encoding="utf-8")).get("items", {})
        except Exception:
            old = {}
    items, misses = (dict(old) if zones else {}), []
    used = set()
    if zones:
        keep_ids = {t["id"] for t in homefit.COMPLEXES if t["zone"] in zones}
        used = {v.get("danji") for k, v in items.items() if k not in keep_ids}
    targets = [c for c in homefit.COMPLEXES if not zones or c["zone"] in zones]
    for i, c in enumerate(targets, 1):
        try:
            got = build_one(c, used)
        except Exception as exc:
            print(f"[{i}/{len(targets)}] ERR  {c['name']}: {exc}")
            misses.append(c["name"])
            time.sleep(1.0)
            continue
        if got and got.get("peak"):
            items[c["id"]] = got
            used.add(got["danji"])
            print(f"[{i}/{len(targets)}] OK   {c['name']} ← {got['danji']} {got['type']}㎡ "
                  f"현재 {got.get('now')} / 최고 {got['peak']} ({got.get('ratio')}%) · 3개월 {got.get('vol3m')}건")
        else:
            misses.append(c["name"])
            print(f"[{i}/{len(targets)}] MISS {c['name']}")
        time.sleep(0.3)

    payload = {
        "as_of": "2026-12",
        "source": "국토교통부 실거래 신고분 정리(아파트미 apt2.me 단지 시세·최근 거래, 2026년 11월 기준)",
        "source_url": "https://apt2.me/apt/",
        "built_at": time.strftime("%Y-%m-%dT%H:%M:%S+09:00"),
        "note": "ratio = 최근 월 실거래 평균가 ÷ 역대 월 최고가 × 100 (표시 평형 기준). vol3m = 최근 3개월 전체 평형 거래 건수.",
        "items": items,
    }
    with open(OUT, "w", encoding="utf-8") as fp:
        json.dump(payload, fp, ensure_ascii=False, indent=1)
    print(f"\n저장 {OUT} · 수집 {len(items)}/{len(homefit.COMPLEXES)}")
    if misses:
        print("미확인:", ", ".join(misses))


if __name__ == "__main__":
    main(sys.argv)
