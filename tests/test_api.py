"""HomeFit API 회귀 테스트 (표준 라이브러리 unittest).

실행: python -m unittest tests.test_api -v
임시 SQLite 파일을 쓰므로 개발 DB(homefit.db)는 건드리지 않는다.
"""

import json
import os
import tempfile
import unittest


class HomeFitApiTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        os.environ["HOMEFIT_DB"] = os.path.join(cls.tmp.name, "test.db")
        import importlib

        import app as app_module

        cls.app_module = importlib.reload(app_module)
        cls.client = cls.app_module.app.test_client()

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    # ── 분양예정 데이터 ─────────────────────────────────────
    def test_load_has_presales(self):
        data = self.client.get("/api/load").get_json()
        presales = data["presales"]
        self.assertGreaterEqual(len(presales), 12)
        self.assertLessEqual(len(presales), 20)
        regions = {p["region"] for p in presales}
        for region in ("서울", "경기", "인천", "부산", "대구", "대전", "광주", "울산"):
            self.assertIn(region, regions)
        for p in presales:
            for key in ("id", "name", "lat", "lng", "units", "general_units", "price",
                        "price_kind", "sale_label", "stage", "area", "note", "source"):
                self.assertIn(key, p, f"{p.get('id')} 누락: {key}")
            self.assertIn(p["price_kind"], ("공고", "예상"))
            self.assertGreater(p["price"], 0)
            self.assertEqual(len(p["pay"]), 3)
            # 추정 분양가는 근거 문장을 반드시 남긴다
            if p["price_kind"] == "예상":
                self.assertTrue(p["price_note"])

    def test_story_counts_in_load(self):
        data = self.client.get("/api/load").get_json()
        counts = data["story_counts"]
        self.assertGreater(sum(counts.values()), 0)
        self.assertIn("general", counts)

    # ── 분양 자금 계산 ──────────────────────────────────────
    def test_presale_plan_arithmetic(self):
        payload = {
            "income": 8000, "cash": 30000, "buyer_type": "first",
            "rate_type": "periodic5", "base_rate": 4.2, "years": 30,
            "items": [{"id": "ps-byeongjeom", "price": 69218, "metro": True,
                       "regulated": True, "contract_rate": 0.1}],
        }
        res = self.client.post("/api/presale-plan", json=payload)
        plan = res.get_json()["plans"]["ps-byeongjeom"]
        self.assertAlmostEqual(plan["contract"], 6921.8, delta=1)
        self.assertAlmostEqual(plan["mid"], 69218 * 0.6, delta=1)
        self.assertAlmostEqual(plan["balance"], 69218 * 0.3, delta=1)
        self.assertGreater(plan["closing"], 0)
        self.assertEqual(plan["contract_ok"], True)
        self.assertGreater(plan["balance_cap"], 0)
        self.assertLessEqual(plan["balance_cap"], 69218 * plan["ltv_pct"] / 100 + 1)
        self.assertLessEqual(plan["balance_cap"], 60000 + 1)  # 수도권 6억 상한

    def test_presale_plan_not_feasible_without_cash(self):
        payload = {
            "income": 4500, "cash": 2000, "buyer_type": "general",
            "rate_type": "variable", "base_rate": 5.0, "years": 30,
            "items": [{"id": "ps-banpo-124", "price": 305000, "metro": True,
                       "regulated": True, "contract_rate": 0.2}],
        }
        plan = self.client.post("/api/presale-plan", json=payload).get_json()["plans"]["ps-banpo-124"]
        self.assertFalse(plan["contract_ok"])
        self.assertFalse(plan["feasible"])
        self.assertGreater(plan["balance_short"], 0)

    # ── 단지 이야기 ─────────────────────────────────────────
    def test_seed_stories_exist(self):
        data = self.client.get("/api/stories?limit=60").get_json()
        self.assertTrue(data["ok"])
        self.assertEqual(data["total"], len(data["stories"]))
        seeds = [s for s in data["stories"] if s["seed"]]
        self.assertGreaterEqual(len(seeds), 10)
        self.assertEqual(seeds[0]["nickname"], "HomeFit 안내")

    def test_post_story_and_filter(self):
        post = self.client.post("/api/stories", json={
            "complex_id": "ps-ilgwang-thes", "nickname": "  테스트 님 ",
            "tag": "학군·교통", "body": "  역까지 도보 거리와 차량 동선을 같이 봐야 합니다.  ",
            "client_id": "unit-test-1",
        })
        self.assertEqual(post.status_code, 201)
        story = post.get_json()["story"]
        self.assertEqual(story["nickname"], "테스트 님")
        self.assertEqual(story["tag"], "학군·교통")
        self.assertEqual(story["body"], "역까지 도보 거리와 차량 동선을 같이 봐야 합니다.")
        self.assertFalse(story["seed"])
        self.assertEqual(story["likes"], 0)

        listed = self.client.get("/api/stories?complex_id=ps-ilgwang-thes&client_id=unit-test-1").get_json()
        self.assertEqual(listed["total"], len(listed["stories"]))
        self.assertEqual(listed["stories"][0]["id"], story["id"])
        self.assertEqual(listed["stories"][0]["complex_name"], "일광 THE S")

    def test_story_validation(self):
        short = self.client.post("/api/stories", json={"complex_id": "general", "body": "가"})
        self.assertEqual(short.status_code, 400)
        long = self.client.post("/api/stories", json={"complex_id": "general", "body": "가" * 401})
        self.assertEqual(long.status_code, 400)
        unknown = self.client.post("/api/stories", json={"complex_id": "no-such", "body": "내용입니다"})
        self.assertEqual(unknown.status_code, 400)
        default_nick = self.client.post("/api/stories", json={
            "complex_id": "general", "body": "닉네임 없이 남긴 글입니다.", "client_id": "unit-test-2"})
        self.assertEqual(default_nick.get_json()["story"]["nickname"], "익명 예비매수자")

    def test_like_is_deduped_per_client(self):
        res = self.client.post("/api/stories", json={
            "complex_id": "general", "body": "좋아요 중복 테스트 글입니다.", "client_id": "unit-test-3"})
        pid = res.get_json()["story"]["id"]
        first = self.client.post(f"/api/stories/{pid}/like", json={"client_id": "unit-test-3"}).get_json()
        second = self.client.post(f"/api/stories/{pid}/like", json={"client_id": "unit-test-3"}).get_json()
        other = self.client.post(f"/api/stories/{pid}/like", json={"client_id": "unit-test-4"}).get_json()
        self.assertTrue(first["counted"])
        self.assertEqual(first["likes"], 1)
        self.assertFalse(second["counted"])
        self.assertEqual(second["likes"], 1)
        self.assertEqual(other["likes"], 2)
        self.assertEqual(
            self.client.post("/api/stories/999999/like", json={"client_id": "x"}).status_code, 404)
        self.assertEqual(self.client.post(f"/api/stories/{pid}/like", json={}).status_code, 400)

    def test_tag_filter(self):
        data = self.client.get("/api/stories?tag=분양&limit=60").get_json()
        self.assertTrue(all(s["tag"] == "분양" for s in data["stories"]))

    # ── 상태 ────────────────────────────────────────────────
    def test_healthz_cache_version(self):
        body = self.client.get("/healthz").get_json()
        self.assertTrue(body["ok"])
        self.assertEqual(body["cache"], "homefit-v5")
        self.assertGreater(body["stories"], 0)

    def test_service_worker_version(self):
        sw = self.client.get("/sw.js").get_data(as_text=True)
        self.assertIn('homefit-v5', sw)


    # ── v5: 송도 커버리지 · 4평형 · 고연봉 ────────────────────
    def test_songdo_coverage(self):
        data = self.client.get("/api/load").get_json()
        songdo = [c for c in data["complexes"] if c["zone"] == "songdo"]
        self.assertGreaterEqual(len(songdo), 30)
        self.assertGreaterEqual(len({c["dong"] for c in songdo}), 1)
        for c in songdo:
            for key in ("id", "name", "lat", "lng", "units", "year", "p84", "p114", "p150"):
                self.assertIn(key, c)
            self.assertGreater(c["units"], 0)
            self.assertTrue(37.2 < c["lat"] < 37.6)
            self.assertTrue(126.4 < c["lng"] < 126.8)
        self.assertGreaterEqual(sum(1 for c in songdo if c["p114"]), 20)
        self.assertGreaterEqual(sum(1 for c in songdo if c["p150"]), 4)
        self.assertIn("songdo", [z["id"] for z in data["zones"]])

    def test_four_size_tiers_present(self):
        data = self.client.get("/api/load").get_json()
        for key in ("p59", "p84", "p114"):
            priced = [c for c in data["complexes"] if c.get(key)]
            self.assertGreaterEqual(len(priced), 15, key)
        self.assertGreaterEqual(len([c for c in data["complexes"] if c.get("p150")]), 10)
        # 50평대·펜트는 실제 대형 평형이 있는 단지만
        pent = [c for c in data["complexes"] if c.get("p150")]
        self.assertGreaterEqual(len(pent), 10)

    def test_high_income_budget(self):
        payload = {"income": 50000, "cash": 100000, "buyer_type": "first",
                   "rate_type": "periodic5", "base_rate": 4.2, "years": 30}
        body = self.client.post("/api/calc", json=payload).get_json()
        metro = body["metro_nonreg"]
        # 연봉 5억은 DSR이 병목이 아니고 수도권 6억 상한이 먼저 걸린다 (현금 10억 → 15억)
        self.assertAlmostEqual(metro["max_price"], 150000, delta=1)
        self.assertLessEqual(metro["max_loan"], 60000 + 1)
        self.assertIn("상한", metro["bottleneck"])
        # 현금을 30억으로 늘리면 25억 초과 구간 2억 상한이 걸린다
        body2 = self.client.post("/api/calc", json={**payload, "cash": 300000}).get_json()
        self.assertGreater(body2["metro_nonreg"]["max_price"], 250000)
        self.assertLessEqual(body2["metro_nonreg"]["max_loan"], 20000 + 1)

    def test_costs_for_large_sizes(self):
        payload = {"buyer_type": "first", "items": [
            {"id": "songdo-centralpark-prugio", "p84": 104000, "p114": 185000, "p150": None},
            {"id": "songdo-thesharp-central1", "p150": 201000},
        ]}
        res = self.client.post("/api/costs", json=payload).get_json()["results"]
        self.assertIn("p114", res["songdo-centralpark-prugio"])
        self.assertNotIn("p150", res["songdo-centralpark-prugio"])
        self.assertIn("p150", res["songdo-thesharp-central1"])
        self.assertGreater(res["songdo-thesharp-central1"]["p150"]["closing"], 0)


if __name__ == "__main__":
    unittest.main()
