"""오늘의 실거래 스냅샷 저장 — 3개 권역(서울·인천·경기) 일별 현황을 미리 받아
static/daily_snapshot.json 에 둔다. 외부 수집이 막히거나 앱이 막 뜬 직후에도 피드가 비지 않는다.

    python scripts/build_daily_snapshot.py
"""

from __future__ import annotations

import json
import os
import sys
import time

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, BASE_DIR)

import apt2_feed  # noqa: E402


def main():
    areas = {}
    for a in apt2_feed.AREAS:
        try:
            parsed = apt2_feed.parse_daily(apt2_feed.fetch_daily(a["code"]), a["code"])
        except Exception as exc:
            print(f"{a['label']} 수집 실패: {exc}")
            continue
        if not parsed["rows"]:
            print(f"{a['label']} 행 없음 — 건너뜀")
            continue
        areas[a["code"]] = {
            "code": a["code"],
            "label": a["label"],
            "date": parsed["date"],
            "total": parsed["total"],
            "summary": apt2_feed.summarize(parsed),
            "districts": parsed["districts"],
            "rows": parsed["rows"],
        }
        print(f"{a['label']}: {parsed['date']} · {parsed['total']}건 · 표시 {len(parsed['rows'])}건")
        time.sleep(0.6)

    payload = {
        "saved_at": time.strftime("%Y-%m-%dT%H:%M:%S+09:00"),
        "source": "국토교통부 실거래 신고분 정리(아파트미 apt2.me 일별 현황)",
        "source_url": "https://apt2.me/apt/AptDaily.jsp",
        "areas": areas,
    }
    out = apt2_feed.SNAPSHOT_PATH
    with open(out, "w", encoding="utf-8") as fp:
        json.dump(payload, fp, ensure_ascii=False)
    size = os.path.getsize(out)
    print(f"저장 {out} ({size:,} bytes)")


if __name__ == "__main__":
    main()
