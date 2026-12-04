"""오늘의 실거래 피드 — 국토교통부 실거래 신고 공개 자료(아파트미 apt2.me 일별 현황)를
가볍게 파싱해 HomeFit 카드로 정리한다.

- 하루 3개 권역(서울·인천·경기)만, 1시간 TTL 캐시로 최소 요청.
- 수집 실패 시 저장해 둔 스냅샷(static/daily_snapshot.json)으로 대체한다.
- 값은 아파트미가 국토부 실거래 신고분을 정리한 공개 수치이며, HomeFit은 출처를 표기해 보여 준다.
"""

from __future__ import annotations

import json
import os
import re
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone

KST = timezone(timedelta(hours=9))

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
SNAPSHOT_PATH = os.path.join(BASE_DIR, "static", "daily_snapshot.json")

DAILY_URL = "https://apt2.me/apt/AptDaily.jsp?area={area}"
USER_AGENT = "Mozilla/5.0 (compatible; HomeFitBot/6.0; +https://myhome-radar.onrender.com)"

# 권역 코드(법정동 코드 앞 2자리)
AREAS = [
    {"code": "11", "label": "서울", "full": "서울특별시"},
    {"code": "28", "label": "인천", "full": "인천광역시"},
    {"code": "41", "label": "경기", "full": "경기도"},
]
AREA_BY_CODE = {a["code"]: a for a in AREAS}

CARD_RE = re.compile(r'<article class="card([^"]*)">(.*?)</article>', re.S)
DISTRICT_SPLIT = re.compile(r'<div class="district">')
TAG_RE = re.compile(r"<[^>]+>")


def _text(raw: str) -> str:
    return re.sub(r"\s+", " ", TAG_RE.sub(" ", raw)).strip()


def parse_man(raw: str):
    """'3억 6,100만' / '11억7천' / '2억' 같은 표기를 만원 단위 정수로."""
    t = (raw or "").replace(",", "").replace(" ", "").replace("\u00a0", "")
    if not t:
        return None
    total = 0.0
    matched = False
    m = re.search(r"([0-9]+(?:\.[0-9]+)?)억", t)
    if m:
        total += float(m.group(1)) * 10000
        matched = True
        t = t.replace(m.group(0), "")
    m = re.search(r"([0-9]+(?:\.[0-9]+)?)만", t)
    if m:
        total += float(m.group(1))
        matched = True
        t = t.replace(m.group(0), "")
    m = re.search(r"([0-9]+(?:\.[0-9]+)?)천", t)
    if m:
        total += float(m.group(1)) * 1000
        matched = True
    if not matched:
        m = re.search(r"([0-9]+(?:\.[0-9]+)?)", t)
        if m:
            total = float(m.group(1))
    return int(round(total)) if total > 0 else None


def _first(pattern: str, raw: str, group: int = 1):
    m = re.search(pattern, raw, re.S)
    return m.group(group) if m else None


def _refs(card: str) -> dict:
    out = {}
    for key, value in re.findall(
        r'<div class="r"><span class="rk"[^>]*>(.*?)</span><span class="rv[^"]*"[^>]*>(.*?)</span></div>',
        card,
        re.S,
    ):
        out[_text(key)] = _text(value)
    return out


def _amount(card: str):
    block = _first(r'<div class="amount">(.*?)</div>\s*<div class="spec"', card)
    if block is None:
        block = _first(r'<div class="amount">(.*?)</div>', card) or ""
    won = _first(r'<span class="won">(.*?)</span>\s*(?:<span class="amt-(?:up|down)">|$)', block) or block
    price = parse_man(_text(won))
    delta_txt = _first(r'<span class="amt-(?:up|down)">(.*?)</span>', block)
    delta = None
    if delta_txt:
        sign = -1 if "▼" in delta_txt else 1
        val = parse_man(_text(delta_txt))
        delta = sign * val if val else None
    return price, delta


def _spec(card: str) -> dict:
    spec = _first(r'<div class="spec">(.*?)</div>', card) or ""
    area_txt = _first(r"<b>(.*?)</b>", spec) or ""
    body = _text(re.sub(r"<b>.*?</b>", "", spec))
    m = re.search(r"([0-9]+(?:\.[0-9]+)?)\s*㎡", _text(area_txt))
    area_m2 = float(m.group(1)) if m else None
    m = re.search(r"([0-9]+)\s*평", _text(area_txt))
    pyeong = int(m.group(1)) if m else None
    floor = _first(r"([0-9]+)층", body)
    deal = "직거래" if "직거래" in body else ("중개거래" if "중개거래" in body else "")
    date = _first(r"(\d{2}\.\d{2}\.\d{2})", body)
    return {
        "area_m2": area_m2,
        "pyeong": pyeong,
        "floor": int(floor) if floor else None,
        "deal": deal,
        "contract": date,
    }


def _meta(card: str) -> dict:
    meta = _text(_first(r'<div class="meta">(.*?)</div>', card) or "")
    year = _first(r"([0-9]{4})년", meta)
    age = _first(r"\(([0-9]+)년차\)", meta)
    units = _first(r"([0-9,]+)세대", meta)
    far = _first(r"용적\s*([0-9.]+)%", meta)
    bcr = _first(r"건폐\s*([0-9.]+)%", meta)
    return {
        "built": int(year) if year else None,
        "age": int(age) if age else None,
        "units": int(units.replace(",", "")) if units else None,
        "far": float(far) if far else None,
        "bcr": float(bcr) if bcr else None,
        "meta": meta,
    }


def _school(card: str) -> dict:
    # 카드에는 '교통' 팝업과 '학군' 팝업이 따로 있어, 카드 전체에서 초등학교·중학군을 찾는다.
    popup = card
    out = {"elementary": None, "walk_min": None, "distance_m": None, "mid_district": None}
    m = re.search(r"중학군:\s*([가-힣0-9]+학교군)", popup)
    if m:
        out["mid_district"] = m.group(1)
    for block in re.findall(r'<div class="subway-info">(.*?)</div>', popup, re.S):
        if "line-number" in block:
            continue
        label = _text(block)
        if "초등학교" in label:
            m = re.search(r"([가-힣0-9]+초등학교)", label)
            walk = _first(r"도보\s*([0-9]+)분", label)
            dist = _first(r"([0-9,]+)\s*m", label)
            if m:
                out["elementary"] = m.group(1)
                out["walk_min"] = int(walk) if walk else None
                out["distance_m"] = int(dist.replace(",", "")) if dist else None
            break
    return out


def parse_daily(html: str, area_code: str) -> dict:
    """일별 현황 HTML → {date, total, rows, districts}."""
    area = AREA_BY_CODE.get(area_code, {"code": area_code, "label": area_code, "full": ""})
    body = html
    total = None
    m = re.search(r'<span class="result-count">[^<]*<b>([0-9,]+)</b>', html)
    if m:
        total = int(m.group(1).replace(",", ""))
    date = None
    m = re.search(r"<strong>(\d{4})년\s*(\d{1,2})월\s*(\d{1,2})일</strong>\s*기준", html)
    if m:
        date = f"{m.group(1)}-{int(m.group(2)):02d}-{int(m.group(3)):02d}"

    # 사이트가 집계한 신고 현황(전 페이지 기준) — 표시 건수와 다를 수 있어 함께 보관
    reported = {"sin": None, "hot_sin": None, "direct": None, "top_name": None, "top_price": None}
    sin_counts = re.findall(r"신고가\s*<strong>([0-9,]+)건</strong>", html)
    if sin_counts:
        reported["sin"] = int(sin_counts[0].replace(",", ""))
    hot = re.search(r"🔥신고가\s*<strong>([0-9,]+)건</strong>|&#128293;신고가\s*<strong>([0-9,]+)건</strong>", html)
    if hot:
        reported["hot_sin"] = int((hot.group(1) or hot.group(2)).replace(",", ""))
    m = re.search(r"직거래\s*<strong>([0-9,]+)건</strong>", html)
    if m:
        reported["direct"] = int(m.group(1).replace(",", ""))
    m = re.search(r"최고가\s*<strong>([^<]+)</strong>", html)
    if m:
        top = _text(m.group(1))
        nm = re.match(r"(.+?)\s*([0-9]+억.*)$", top)
        if nm:
            reported["top_name"] = nm.group(1).strip()
            reported["top_price"] = parse_man(nm.group(2))
        else:
            reported["top_name"] = top

    rows = []
    districts = []
    for seg in DISTRICT_SPLIT.split(body)[1:]:
        dn = _first(r'<h2 class="dn">(.*?)</h2>', seg)
        bulk = _text(dn or "")
        # "인천광역시 제물포구 송림동" → 구 / 동
        parts = bulk.split()
        gu = parts[1] if len(parts) > 2 else (parts[0] if parts else "")
        dong = parts[-1] if parts else ""
        count = 0
        for cls, card in CARD_RE.findall(seg):
            name = _text(_first(r'<span class="nm">(.*?)</span>', card) or "")
            if not name:
                continue
            price, delta = _amount(card)
            refs = _refs(card)
            spec = _spec(card)
            meta = _meta(card)
            school = _school(card)
            ratio = refs.get("최고가대비")
            rows.append({
                "id": f"{area_code}-{len(rows)}",
                "code": area_code,
                "area": area["label"],
                "gu": gu,
                "dong": dong,
                "where": bulk,
                "name": name,
                "doro": _first(r"AptReal\.jsp\?area=([0-9]{5})", card),
                "price": price,
                "delta": delta,
                "sin": "sin-badge" in card,
                "ratio": float(ratio.replace("%", "")) if ratio else None,
                "vol3m": parse_man((refs.get("3개월건수") or "").replace("건", "").replace("▾", "")) if refs.get("3개월건수") else None,
                "type_peak": parse_man(refs.get("타입최고", "")) if refs.get("타입최고") else None,
                "pyeong_peak": parse_man(refs.get("평형최고", "")) if refs.get("평형최고") else None,
                "jeonse": parse_man(refs.get("전세가", "")) if refs.get("전세가") else None,
                **spec,
                **meta,
                **school,
            })
            count += 1
        if count:
            districts.append({"where": bulk, "gu": gu, "dong": dong, "count": count})
    return {"date": date, "total": total or len(rows), "rows": rows, "districts": districts,
            "reported": reported}


def summarize(parsed: dict) -> dict:
    rows = parsed.get("rows") or []
    priced = [r for r in rows if r.get("price")]
    top = max(priced, key=lambda r: r["price"]) if priced else None
    rep = parsed.get("reported") or {}
    return {
        "total": parsed.get("total") or len(rows),
        "shown": len(rows),
        "sin": rep.get("sin") if rep.get("sin") is not None else sum(1 for r in rows if r.get("sin")),
        "sin_shown": sum(1 for r in rows if r.get("sin")),
        "hot_sin": rep.get("hot_sin"),
        "direct": rep.get("direct") if rep.get("direct") is not None else sum(1 for r in rows if r.get("deal") == "직거래"),
        "up": sum(1 for r in rows if (r.get("delta") or 0) > 0),
        "top": ({"name": top["name"],
                 "price": top["price"],
                 "where": top.get("where"), "id": top["id"]} if top else None),
        "avg": int(round(sum(r["price"] for r in priced) / len(priced))) if priced else None,
    }


def fetch_daily(area_code: str, timeout: float = 9.0) -> str:
    url = DAILY_URL.format(area=urllib.parse.quote(str(area_code)))
    req = urllib.request.Request(url, headers={
        "User-Agent": USER_AGENT,
        "Accept": "text/html,application/xhtml+xml",
        "Accept-Language": "ko-KR,ko;q=0.9",
        "Accept-Encoding": "identity",
    })
    with urllib.request.urlopen(req, timeout=timeout) as res:
        raw = res.read()
    return raw.decode("utf-8", "replace")


def load_snapshot() -> dict:
    try:
        with open(SNAPSHOT_PATH, encoding="utf-8") as fp:
            data = json.load(fp)
        if isinstance(data, dict) and data.get("areas"):
            return data
    except Exception:
        pass
    return {"areas": {}, "saved_at": None}


if __name__ == "__main__":  # pragma: no cover - 수동 점검용
    for a in AREAS:
        parsed = parse_daily(fetch_daily(a["code"]), a["code"])
        print(a["label"], parsed["date"], parsed["total"], len(parsed["rows"]), summarize(parsed))
        print("  sample:", parsed["rows"][0] if parsed["rows"] else None)
