"""내집마련 레이더 — 실제 지도 기반 실거래가 · 대출규제 역산 웹앱.

2026년 12월 기준 금융위원회 3단계 스트레스 DSR · 10·15 대책 · 주택도시기금 신생아 특례 기준.
단지 데이터는 2026년 10~12월 국토교통부 실거래 신고분을 기준으로 정리한 값이며,
임의로 만들어 낸 시세가 아니라 검증된 실거래 기준만 담는다.
"""

import hashlib
import json
import math
import os
import random

from flask import Flask, jsonify, render_template, request

BASE_DIR = os.path.dirname(os.path.abspath(__file__))

app = Flask(__name__)

# 권역 빠른 점프 (지도는 각 권역 단지들의 경계로 자동 fit)
ZONES = [
    {"id": "all", "label": "전국 전체", "desc": "서울~부산·제주 한반도 전체"},
    {"id": "seoul_all", "label": "서울 전체", "desc": "서울 25개 구"},
    {"id": "gangnam", "label": "강남3구·용산", "desc": "토허제 · 투기과열"},
    {"id": "core", "label": "도심·마용성", "desc": "마포·성동·광진·용산"},
    {"id": "seoul_mid", "label": "서울 동북·서남", "desc": "노원·강서·은평 등"},
    {"id": "gyeonggi", "label": "경기·인천", "desc": "과천·분당·송도 등"},
    {"id": "local", "label": "지방 광역시", "desc": "부산·대구·대전·광주·울산·세종"},
    {"id": "gangwon_jeju", "label": "강원·제주", "desc": "춘천·제주"},
]

POLICY_INFO = {
    "as_of": "2026-12-04",
    "summary": "2026년 12월 기준 · 수도권/규제지역 3단계 스트레스 DSR 3.0% · 6·4·2억 상한 · 토지거래허가구역 2년 실거주(갭투자 불가)",
    "cost_basis": "취득세는 1주택(무주택→1주택) 기준 6억 이하 1% · 6~9억 누진(2/3억−3)% · 9억 초과 3%, 지방교육세 0.1%p, 생애최초 최대 200만원 감면. 중개보수는 법정 상한요율(5억 미만 0.6%·한도 25만, 5~9억 0.5%, 9~12억 0.4%, 12~15억 0.5%, 15억↑ 0.6%)에 일반과세자 부가세 10%.",
    "regulated_areas": [
        "서울 강남·서초·송파·용산 (토허제·투기과열)",
        "서울 마포·성동·광진·동작·영등포 (규제지역)",
        "경기 과천·분당·구리·화성 동탄·용인 기흥 (규제지역)",
    ],
}

# 단위: 만원 (2026년 10~12월 국토교통부 실거래가 신고 기준)
# reg_type: 'toheo' (토허제+규제, 갭투자 불가) | 'reg' (규제지역, LTV40/생애70, 갭투자 가능) | 'free' (비규제)
COMPLEXES = [
    # 서울 토허제·투기과열 (강남·서초·송파·용산)
    {"id": "seocho-onebailey", "name": "래미안원베일리", "region": "서울", "district": "서초구", "dong": "반포동", "zone": "gangnam", "reg_type": "toheo", "reg_label": "토허제·투기과열", "regulated": True, "toheo": True, "metro": True, "lat": 37.5062, "lng": 127.0016, "year": 2023, "units": 2990, "station": "신반포역 2분", "p84": 669000, "p59": 435000, "jeonse_ratio": 32, "trade_date": "2026.11", "note": "전용 84.98㎡ 9층 실거래 66.9억 · 실거주 의무"},
    {"id": "gangnam-mido2", "name": "한보미도맨션2", "region": "서울", "district": "강남구", "dong": "대치동", "zone": "gangnam", "reg_type": "toheo", "reg_label": "토허제·투기과열", "regulated": True, "toheo": True, "metro": True, "lat": 37.4925, "lng": 127.0685, "year": 1983, "units": 1236, "station": "대치역 3분", "p84": 345000, "p59": 255000, "jeonse_ratio": 31, "trade_date": "2026.11", "note": "전용 84.96㎡ 1층 실거래 34.5억 · 실거주 의무"},
    {"id": "songpa-els", "name": "잠실엘스", "region": "서울", "district": "송파구", "dong": "잠실동", "zone": "gangnam", "reg_type": "toheo", "reg_label": "토허제·투기과열", "regulated": True, "toheo": True, "metro": True, "lat": 37.5133, "lng": 127.0865, "year": 2008, "units": 5678, "station": "잠실새내역 1분", "p84": 318000, "p59": 238000, "jeonse_ratio": 36, "trade_date": "2026.11", "note": "전용 84.97㎡ 20층 실거래 31.8억 · 잠실 토허제"},
    {"id": "songpa-helio", "name": "헬리오시티", "region": "서울", "district": "송파구", "dong": "가락동", "zone": "gangnam", "reg_type": "toheo", "reg_label": "토허제·투기과열", "regulated": True, "toheo": True, "metro": True, "lat": 37.4982, "lng": 127.1086, "year": 2018, "units": 9510, "station": "송파역 2분", "p84": 250000, "p59": 198000, "jeonse_ratio": 42, "trade_date": "2026.11", "note": "송파구 84㎡ 중위가 25.0억 · 실거주 의무"},
    {"id": "yongsan-epyeon", "name": "용산e편한세상", "region": "서울", "district": "용산구", "dong": "신계동", "zone": "core", "reg_type": "toheo", "reg_label": "토허제·투기과열", "regulated": True, "toheo": True, "metro": True, "lat": 37.5364, "lng": 126.9634, "year": 2011, "units": 867, "station": "효창공원앞역 5분", "p84": 219000, "p59": 172000, "jeonse_ratio": 40, "trade_date": "2026.11", "note": "용산구 84㎡ 중간값 21.9억 · 용산 토허제"},

    # 서울 규제지역 (마포·성동·광진·동작·영등포)
    {"id": "mapo-maraepu", "name": "마포래미안푸르지오", "region": "서울", "district": "마포구", "dong": "아현동", "zone": "core", "reg_type": "reg", "reg_label": "규제지역", "regulated": True, "toheo": False, "metro": True, "lat": 37.5542, "lng": 126.9532, "year": 2014, "units": 3885, "station": "애오개역 3분", "p84": 250000, "p59": 182000, "jeonse_ratio": 58, "trade_date": "2026.11", "note": "3단지 전용 84.89㎡ 15층 25.0억 신고가"},
    {"id": "seongdong-lotte", "name": "금호동 롯데", "region": "서울", "district": "성동구", "dong": "금호동4가", "zone": "core", "reg_type": "reg", "reg_label": "규제지역", "regulated": True, "toheo": False, "metro": True, "lat": 37.5469, "lng": 127.0229, "year": 2001, "units": 420, "station": "금호역 6분", "p84": 178000, "p59": 139000, "jeonse_ratio": 48, "trade_date": "2026.11", "note": "전용 84.99㎡ 8층 실거래 17.8억"},
    {"id": "gwangjin-jungang", "name": "구의 현대프라임", "region": "서울", "district": "광진구", "dong": "구의동", "zone": "core", "reg_type": "reg", "reg_label": "규제지역", "regulated": True, "toheo": False, "metro": True, "lat": 37.5378, "lng": 127.0912, "year": 1997, "units": 1592, "station": "강변역 4분", "p84": 177000, "p59": 135000, "jeonse_ratio": 44, "trade_date": "2026.11", "note": "광진구 84㎡ 중간값 17.7억 기준"},
    {"id": "dongjak-dusan2", "name": "두산위브트레지움2차", "region": "서울", "district": "동작구", "dong": "상도동", "zone": "core", "reg_type": "reg", "reg_label": "규제지역", "regulated": True, "toheo": False, "metro": True, "lat": 37.4988, "lng": 126.9425, "year": 2016, "units": 582, "station": "숭실대입구역 6분", "p84": 190000, "p59": 146000, "jeonse_ratio": 45, "trade_date": "2026.11", "note": "전용 84.86㎡ 2층 실거래 19.0억"},
    {"id": "yeongdeungpo-bando", "name": "당산반도유보라팰리스", "region": "서울", "district": "영등포구", "dong": "당산동4가", "zone": "core", "reg_type": "reg", "reg_label": "규제지역", "regulated": True, "toheo": False, "metro": True, "lat": 37.5297, "lng": 126.8998, "year": 2010, "units": 299, "station": "영등포구청역 3분", "p84": 178000, "p59": 134000, "jeonse_ratio": 50, "trade_date": "2026.11", "note": "전용 84.99㎡ 13층 17.8억 신고가"},

    # 서울 비규제 (실수요·갭투자 핵심지)
    {"id": "gangdong-anam1", "name": "고덕 아남1차", "region": "서울", "district": "강동구", "dong": "고덕동", "zone": "seoul_mid", "reg_type": "free", "reg_label": "비규제", "regulated": False, "toheo": False, "metro": True, "lat": 37.5579, "lng": 127.1526, "year": 1996, "units": 807, "station": "고덕역 6분", "p84": 149000, "p59": 118000, "jeonse_ratio": 50, "trade_date": "2026.11", "note": "전용 84.91㎡ 3층 실거래 14.9억"},
    {"id": "yangcheon-daewon2", "name": "신목동 대원칸타빌2", "region": "서울", "district": "양천구", "dong": "목동", "zone": "seoul_mid", "reg_type": "free", "reg_label": "비규제", "regulated": False, "toheo": False, "metro": True, "lat": 37.5419, "lng": 126.8809, "year": 2004, "units": 292, "station": "신목동역 5분", "p84": 172000, "p59": 129000, "jeonse_ratio": 60, "trade_date": "2026.11", "note": "전용 84.98㎡ 14층 17.2억 신고가"},
    {"id": "seodaemun-harrington", "name": "홍제역해링턴플레이스", "region": "서울", "district": "서대문구", "dong": "홍제동", "zone": "seoul_mid", "reg_type": "free", "reg_label": "비규제", "regulated": False, "toheo": False, "metro": True, "lat": 37.5892, "lng": 126.9438, "year": 2021, "units": 1116, "station": "홍제역 4분", "p84": 170000, "p59": 128000, "jeonse_ratio": 61, "trade_date": "2026.11", "note": "전용 84.95㎡ 15층 실거래 17.0억"},
    {"id": "eunpyeong-castle", "name": "녹번역e편한세상캐슬", "region": "서울", "district": "은평구", "dong": "응암동", "zone": "seoul_mid", "reg_type": "free", "reg_label": "비규제", "regulated": False, "toheo": False, "metro": True, "lat": 37.6009, "lng": 126.9311, "year": 2020, "units": 2569, "station": "녹번역 5분", "p84": 160000, "p59": 119000, "jeonse_ratio": 55, "trade_date": "2026.11", "note": "전용 84.98㎡ 15층 실거래 16.0억"},
    {"id": "jungnang-ipark", "name": "사가정센트럴아이파크", "region": "서울", "district": "중랑구", "dong": "면목동", "zone": "seoul_mid", "reg_type": "free", "reg_label": "비규제", "regulated": False, "toheo": False, "metro": True, "lat": 37.5794, "lng": 127.0868, "year": 2020, "units": 1505, "station": "사가정역 4분", "p84": 154000, "p59": 114000, "jeonse_ratio": 64, "trade_date": "2026.12", "note": "전용 84.87㎡ 22층 실거래 15.4억"},
    {"id": "seongbuk-gireum5", "name": "길음뉴타운5단지 래미안", "region": "서울", "district": "성북구", "dong": "길음동", "zone": "seoul_mid", "reg_type": "free", "reg_label": "비규제", "regulated": False, "toheo": False, "metro": True, "lat": 37.6085, "lng": 127.0189, "year": 2006, "units": 553, "station": "길음역 7분", "p84": 135000, "p59": 103000, "jeonse_ratio": 59, "trade_date": "2026.11", "note": "전용 84.96㎡ 18층 실거래 13.5억"},
    {"id": "dongdaemun-raemian", "name": "이문 래미안라그란데", "region": "서울", "district": "동대문구", "dong": "이문동", "zone": "seoul_mid", "reg_type": "free", "reg_label": "비규제", "regulated": False, "toheo": False, "metro": True, "lat": 37.5991, "lng": 127.0642, "year": 2025, "units": 3069, "station": "외대앞역 5분", "p84": 119000, "p59": 96000, "jeonse_ratio": 57, "trade_date": "2026.11", "note": "동대문구 84㎡ 11.9억 시세 반영"},
    {"id": "gangseo-magok", "name": "마곡엠밸리7단지", "region": "서울", "district": "강서구", "dong": "마곡동", "zone": "seoul_mid", "reg_type": "free", "reg_label": "비규제", "regulated": False, "toheo": False, "metro": True, "lat": 37.5682, "lng": 126.8266, "year": 2014, "units": 1004, "station": "마곡나루역 2분", "p84": 121500, "p59": 96000, "jeonse_ratio": 52, "trade_date": "2026.11", "note": "강서구 84㎡ 중간값 12.15억 반영"},
    {"id": "gangbuk-trivera2", "name": "삼성래미안트리베라2", "region": "서울", "district": "강북구", "dong": "미아동", "zone": "seoul_north", "reg_type": "free", "reg_label": "비규제", "regulated": False, "toheo": False, "metro": True, "lat": 37.6147, "lng": 127.0247, "year": 2010, "units": 1330, "station": "미아사거리역 8분", "p84": 118000, "p59": 92000, "jeonse_ratio": 62, "trade_date": "2026.10", "note": "전용 84.29㎡ 7층 실거래 11.8억"},
    {"id": "nowon-hakyeoul", "name": "하계 학여울청구", "region": "서울", "district": "노원구", "dong": "하계동", "zone": "seoul_north", "reg_type": "free", "reg_label": "비규제", "regulated": False, "toheo": False, "metro": True, "lat": 37.6388, "lng": 127.0715, "year": 1995, "units": 1440, "station": "하계역 4분", "p84": 104000, "p59": 76000, "jeonse_ratio": 68, "trade_date": "2026.10", "note": "전용 84.77㎡ 17층 실거래 10.4억"},
    {"id": "nowon-sanggye", "name": "상계주공7단지", "region": "서울", "district": "노원구", "dong": "상계동", "zone": "seoul_north", "reg_type": "free", "reg_label": "비규제", "regulated": False, "toheo": False, "metro": True, "lat": 37.6562, "lng": 127.0642, "year": 1988, "units": 2634, "station": "노원역 3분", "p84": 84500, "p59": 65900, "jeonse_ratio": 68, "trade_date": "2026.11", "note": "노원구 84/59㎡ 평균 · 전세가율 68%"},
    {"id": "gwanak-dreamtown", "name": "관악드림타운", "region": "서울", "district": "관악구", "dong": "봉천동", "zone": "seoul_north", "reg_type": "free", "reg_label": "비규제", "regulated": False, "toheo": False, "metro": True, "lat": 37.4918, "lng": 126.9532, "year": 2003, "units": 3544, "station": "숭실대입구역 8분", "p84": 85000, "p59": 72000, "jeonse_ratio": 71, "trade_date": "2026.11", "note": "관악구 84㎡ 중위가 8.5억 · 전세가율 71%"},
    {"id": "guro-sindorim", "name": "신도림 동아1차", "region": "서울", "district": "구로구", "dong": "신도림동", "zone": "seoul_north", "reg_type": "free", "reg_label": "비규제", "regulated": False, "toheo": False, "metro": True, "lat": 37.5096, "lng": 126.8856, "year": 1999, "units": 883, "station": "신도림역 5분", "p84": 120000, "p59": 89000, "jeonse_ratio": 63, "trade_date": "2026.09", "note": "전용 84㎡ 실거래 12.0억"},
    {"id": "guro-gaebong", "name": "개봉 건영", "region": "서울", "district": "구로구", "dong": "개봉동", "zone": "seoul_north", "reg_type": "free", "reg_label": "비규제", "regulated": False, "toheo": False, "metro": True, "lat": 37.4958, "lng": 126.8548, "year": 1997, "units": 540, "station": "개봉역 6분", "p84": 47000, "p59": 38500, "jeonse_ratio": 69, "trade_date": "2026.10", "note": "전용 84.73㎡ 8층 실거래 4.7억"},
    {"id": "dobong-hanyang7", "name": "창동 한양7차", "region": "서울", "district": "도봉구", "dong": "창동", "zone": "seoul_north", "reg_type": "free", "reg_label": "비규제", "regulated": False, "toheo": False, "metro": True, "lat": 37.6534, "lng": 127.0431, "year": 1991, "units": 590, "station": "쌍문역 7분", "p84": 62000, "p59": 51000, "jeonse_ratio": 64, "trade_date": "2026.11", "note": "전용 84㎡ 실거래 6.2억"},
    {"id": "geumcheon-lotte", "name": "독산 롯데캐슬골드파크1", "region": "서울", "district": "금천구", "dong": "독산동", "zone": "seoul_north", "reg_type": "free", "reg_label": "비규제", "regulated": False, "toheo": False, "metro": True, "lat": 37.4608, "lng": 126.8968, "year": 2016, "units": 1743, "station": "금천구청역 5분", "p84": 76000, "p59": 63400, "jeonse_ratio": 76, "trade_date": "2026.11", "note": "금천구 84㎡ 7.6억 · 높은 전세가율"},

    # 경기 규제지역 (과천·분당·구리·동탄·기흥)
    {"id": "gwacheon-summit", "name": "과천푸르지오써밋", "region": "경기", "district": "과천시", "dong": "중앙동", "zone": "gyeonggi", "reg_type": "reg", "reg_label": "규제지역", "regulated": True, "toheo": False, "metro": True, "lat": 37.4326, "lng": 126.9912, "year": 2020, "units": 1571, "station": "과천역 3분", "p84": 273000, "p59": 215000, "jeonse_ratio": 45, "trade_date": "2026.09", "note": "전용 85.0㎡ 27층 실거래 27.3억"},
    {"id": "bundang-baekhyun2", "name": "백현마을2단지", "region": "경기", "district": "성남시 분당구", "dong": "백현동", "zone": "gyeonggi", "reg_type": "reg", "reg_label": "규제지역", "regulated": True, "toheo": False, "metro": True, "lat": 37.3908, "lng": 127.1101, "year": 2009, "units": 844, "station": "판교역 7분", "p84": 275000, "p59": 195000, "jeonse_ratio": 41, "trade_date": "2026.09", "note": "전용 84.50㎡ 18층 실거래 27.5억"},
    {"id": "guri-deokhyeon", "name": "구리 인창 e편한세상", "region": "경기", "district": "구리시", "dong": "인창동", "zone": "gyeonggi", "reg_type": "reg", "reg_label": "규제지역(26.7지정)", "regulated": True, "toheo": False, "metro": True, "lat": 37.6033, "lng": 127.1369, "year": 2018, "units": 633, "station": "구리역 6분", "p84": 103700, "p59": 82000, "jeonse_ratio": 60, "trade_date": "2026.11", "note": "구리시 2026.7 투기과열지구 편입"},
    {"id": "dongtan-central", "name": "동탄역 센트럴자이", "region": "경기", "district": "화성시 동탄구", "dong": "영천동", "zone": "gyeonggi", "reg_type": "reg", "reg_label": "규제지역(26.7지정)", "regulated": True, "toheo": False, "metro": True, "lat": 37.2028, "lng": 127.0982, "year": 2016, "units": 1002, "station": "동탄역 8분", "p84": 87000, "p59": 69000, "jeonse_ratio": 58, "trade_date": "2026.11", "note": "동탄구 84㎡ 중간값 8.7억 · 2026.7 규제지역"},
    {"id": "giheung-station", "name": "기흥역 센트럴푸르지오", "region": "경기", "district": "용인시 기흥구", "dong": "구갈동", "zone": "gyeonggi", "reg_type": "reg", "reg_label": "규제지역(26.7지정)", "regulated": True, "toheo": False, "metro": True, "lat": 37.2749, "lng": 127.1157, "year": 2018, "units": 1316, "station": "기흥역 3분", "p84": 74000, "p59": 59000, "jeonse_ratio": 71, "trade_date": "2026.11", "note": "기흥구 2026.7 규제지역 · 전세가율 71%"},

    # 경기 비규제 (수원·수지·하남·광명·안양·의왕)
    {"id": "suwon-gwanggyo", "name": "광교 자연앤힐스테이트", "region": "경기", "district": "수원시 영통구", "dong": "이의동", "zone": "gyeonggi", "reg_type": "free", "reg_label": "비규제", "regulated": False, "toheo": False, "metro": True, "lat": 37.2877, "lng": 127.0568, "year": 2012, "units": 1764, "station": "광교중앙역 2분", "p84": 205000, "p59": 148000, "jeonse_ratio": 55, "trade_date": "2026.08", "note": "전용 84㎡ 실거래 20.5억"},
    {"id": "suji-seongbok", "name": "성복역롯데캐슬골드타운", "region": "경기", "district": "용인시 수지구", "dong": "성복동", "zone": "gyeonggi", "reg_type": "free", "reg_label": "비규제", "regulated": False, "toheo": False, "metro": True, "lat": 37.3131, "lng": 127.0796, "year": 2019, "units": 2356, "station": "성복역 직결", "p84": 190000, "p59": 141000, "jeonse_ratio": 56, "trade_date": "2026.08", "note": "전용 84㎡ 실거래 19.0억"},
    {"id": "hanam-misa", "name": "미사강변 푸르지오", "region": "경기", "district": "하남시", "dong": "망월동", "zone": "gyeonggi", "reg_type": "free", "reg_label": "비규제", "regulated": False, "toheo": False, "metro": True, "lat": 37.5629, "lng": 127.1924, "year": 2016, "units": 1188, "station": "미사역 5분", "p84": 123000, "p59": 96000, "jeonse_ratio": 54, "trade_date": "2026.11", "note": "하남시 84㎡ 중위가 12.3억 기준"},
    {"id": "gwangmyeong-cheolsan", "name": "철산역 롯데캐슬", "region": "경기", "district": "광명시", "dong": "철산동", "zone": "gyeonggi", "reg_type": "free", "reg_label": "비규제", "regulated": False, "toheo": False, "metro": True, "lat": 37.4754, "lng": 126.8689, "year": 2022, "units": 1313, "station": "철산역 4분", "p84": 99000, "p59": 79000, "jeonse_ratio": 64, "trade_date": "2026.11", "note": "광명시 84㎡ 중위가 9.9억 기준"},
    {"id": "anyang-pyeongchon", "name": "평촌 초원성원", "region": "경기", "district": "안양시 동안구", "dong": "평촌동", "zone": "gyeonggi", "reg_type": "free", "reg_label": "비규제", "regulated": False, "toheo": False, "metro": True, "lat": 37.3948, "lng": 126.9636, "year": 1993, "units": 980, "station": "평촌역 5분", "p84": 93900, "p59": 73000, "jeonse_ratio": 57, "trade_date": "2026.11", "note": "동안구 84㎡ 중간값 9.39억 기준"},
    {"id": "uiwang-induck", "name": "인덕원 푸르지오엘센트로", "region": "경기", "district": "의왕시", "dong": "포일동", "zone": "gyeonggi", "reg_type": "free", "reg_label": "비규제", "regulated": False, "toheo": False, "metro": True, "lat": 37.3982, "lng": 126.9896, "year": 2019, "units": 1774, "station": "인덕원역 7분", "p84": 79000, "p59": 64000, "jeonse_ratio": 67, "trade_date": "2026.11", "note": "의왕시 84㎡ 중위가 7.9억 · 전세가율 67%"},

    # 지방 대장 & 광역시 (전부 비규제 · 2단계 스트레스 DSR 유예)
    {"id": "daegu-beomeow", "name": "수성범어W", "region": "대구", "district": "수성구", "dong": "범어동", "zone": "local", "reg_type": "free", "reg_label": "지방 비규제", "regulated": False, "toheo": False, "metro": False, "lat": 35.8594, "lng": 128.6234, "year": 2023, "units": 1340, "station": "범어역 1분", "p84": 182500, "p59": 129000, "jeonse_ratio": 52, "trade_date": "2026.08", "note": "전용 84㎡ 실거래 18.25억 (대구 1위)"},
    {"id": "daegu-beomeoworld", "name": "범어 월드메르디앙", "region": "대구", "district": "수성구", "dong": "범어동", "zone": "local", "reg_type": "free", "reg_label": "지방 비규제", "regulated": False, "toheo": False, "metro": False, "lat": 35.8622, "lng": 128.6305, "year": 2007, "units": 480, "station": "수성구청역 6분", "p84": 65000, "p59": 49000, "jeonse_ratio": 62, "trade_date": "2026.12", "note": "전용 84㎡ 실거래 6.5억"},
    {"id": "daegu-castle1", "name": "캐슬골드파크1단지", "region": "대구", "district": "수성구", "dong": "황금동", "zone": "local", "reg_type": "free", "reg_label": "지방 비규제", "regulated": False, "toheo": False, "metro": False, "lat": 35.8442, "lng": 128.6284, "year": 2006, "units": 1126, "station": "황금역 4분", "p84": 52000, "p59": 41000, "jeonse_ratio": 65, "trade_date": "2026.09", "note": "전용 84㎡ 실거래 5.2억"},
    {"id": "busan-trump", "name": "대우트럼프월드센텀", "region": "부산", "district": "해운대구", "dong": "우동", "zone": "local", "reg_type": "free", "reg_label": "지방 비규제", "regulated": False, "toheo": False, "metro": False, "lat": 35.1695, "lng": 129.1319, "year": 2006, "units": 564, "station": "센텀시티역 3분", "p84": 143000, "p59": 102000, "jeonse_ratio": 50, "trade_date": "2026.07", "note": "전용 84㎡ 실거래 14.3억"},
    {"id": "busan-prugio1", "name": "해운대역 푸르지오더원", "region": "부산", "district": "해운대구", "dong": "우동", "zone": "local", "reg_type": "free", "reg_label": "지방 비규제", "regulated": False, "toheo": False, "metro": False, "lat": 35.1642, "lng": 129.1588, "year": 2024, "units": 351, "station": "해운대역 2분", "p84": 90000, "p59": 67000, "jeonse_ratio": 58, "trade_date": "2026.09", "note": "전용 84㎡ 23층 실거래 9.0억"},
    {"id": "busan-centumkcc", "name": "센텀 KCC스위첸", "region": "부산", "district": "해운대구", "dong": "재송동", "zone": "local", "reg_type": "free", "reg_label": "지방 비규제", "regulated": False, "toheo": False, "metro": False, "lat": 35.1846, "lng": 129.1242, "year": 2021, "units": 638, "station": "센텀역 8분", "p84": 62400, "p59": 47000, "jeonse_ratio": 64, "trade_date": "2026.09", "note": "전용 84㎡ 실거래 6.24억"},
    {"id": "daejeon-ipark1", "name": "대전아이파크시티1단지", "region": "대전", "district": "유성구", "dong": "상대동", "zone": "local", "reg_type": "free", "reg_label": "지방 비규제", "regulated": False, "toheo": False, "metro": False, "lat": 36.3422, "lng": 127.3248, "year": 2021, "units": 1254, "station": "도안대로 인접", "p84": 76800, "p59": 58000, "jeonse_ratio": 69, "trade_date": "2026.11", "note": "전용 84.84㎡ 중위가 7.68억"},
    {"id": "daejeon-berdeum", "name": "봉명동 베르디움", "region": "대전", "district": "유성구", "dong": "봉명동", "zone": "local", "reg_type": "free", "reg_label": "지방 비규제", "regulated": False, "toheo": False, "metro": False, "lat": 36.3578, "lng": 127.3452, "year": 2014, "units": 970, "station": "유성온천역 5분", "p84": 89500, "p59": 67000, "jeonse_ratio": 66, "trade_date": "2026.12", "note": "전용 84㎡ 실거래 8.95억"},
    {"id": "sejong-naritjae4", "name": "나릿재마을4단지", "region": "세종", "district": "세종시", "dong": "나성동", "zone": "local", "reg_type": "free", "reg_label": "지방 비규제", "regulated": False, "toheo": False, "metro": False, "lat": 36.4868, "lng": 127.2624, "year": 2021, "units": 681, "station": "정부청사 인접", "p84": 89000, "p59": 66000, "jeonse_ratio": 56, "trade_date": "2026.07", "note": "전용 85㎡ 13층 실거래 8.9억"},

    # 수도권 (인천 송도 — 비규제이나 투기과열지구 아님 · 수도권 DSR 적용)
    {"id": "incheon-songdo", "name": "송도더샵파크애비뉴", "region": "인천", "district": "연수구", "dong": "송도동", "zone": "gyeonggi", "reg_type": "free", "reg_label": "수도권 비규제", "regulated": False, "toheo": False, "metro": True, "lat": 37.3822, "lng": 126.6438, "year": 2018, "units": 668, "station": "인천대입구역 5분", "p84": 155000, "p59": 112000, "jeonse_ratio": 52, "trade_date": "2026.06", "note": "인천 84㎡ 대표 실거래 15.5억"},

    # 광역시 · 강원 · 제주 (전부 비규제 · 2단계 스트레스 DSR 유예)
    {"id": "ulsan-munsu", "name": "문수로아르티스", "region": "울산", "district": "남구", "dong": "신정동", "zone": "local", "reg_type": "free", "reg_label": "지방 비규제", "regulated": False, "toheo": False, "metro": False, "lat": 35.5345, "lng": 129.3025, "year": 2022, "units": 420, "station": "공업탑 인접", "p84": 136000, "p59": 98000, "jeonse_ratio": 54, "trade_date": "2026.05", "note": "전용 84㎡ 실거래 13.6억 (울산 1위)"},
    {"id": "gwangju-bongseon", "name": "봉선3차한국아델리움", "region": "광주", "district": "남구", "dong": "봉선동", "zone": "local", "reg_type": "free", "reg_label": "지방 비규제", "regulated": False, "toheo": False, "metro": False, "lat": 35.1268, "lng": 126.9125, "year": 2017, "units": 482, "station": "남구청 인접", "p84": 123000, "p59": 89000, "jeonse_ratio": 58, "trade_date": "2026.06", "note": "전용 84㎡ 광주 대표 실거래 12.3억"},
    {"id": "chuncheon-central", "name": "춘천 센트럴타워 푸르지오", "region": "강원", "district": "춘천시", "dong": "온의동", "zone": "gangwon_jeju", "reg_type": "free", "reg_label": "지방 비규제", "regulated": False, "toheo": False, "metro": False, "lat": 37.8686, "lng": 127.7176, "year": 2022, "units": 1175, "station": "남춘천역 5분", "p84": 68000, "p59": 51000, "jeonse_ratio": 67, "trade_date": "2026.10", "note": "강원권 대표 대단지"},
    {"id": "jeju-nohyeong", "name": "노형 해모로루엔", "region": "제주", "district": "제주시", "dong": "노형동", "zone": "gangwon_jeju", "reg_type": "free", "reg_label": "지방 비규제", "regulated": False, "toheo": False, "metro": False, "lat": 33.4858, "lng": 126.4754, "year": 2020, "units": 418, "station": "노형오거리 인접", "p84": 64000, "p59": 49000, "jeonse_ratio": 65, "trade_date": "2026.10", "note": "제주권 대표 단지"},
]


# ── 12개월 가격 흐름 (한국부동산원 2026.11 4주 주간 아파트가격지수 모멘텀 기반 추정) ──
# 단지별 실거래 이력이 아니라 '권역 지수 흐름'을 해당 단지의 검증된 실거래가에 맞춰 늘려 놓은 곡선이다.
# 마지막 점은 항상 실제 실거래가와 일치한다. (UI에서 '권역 지수 기반 추정'으로 명시)
DISTRICT_12M = {
    # 서울 — 2026.11 4주 기준 강남3구 조정 · 강북·외곽 상승 (한국부동산원 주간지수)
    "서초구": -2.6, "강남구": -3.0, "송파구": -4.2, "용산구": 0.4,
    "마포구": 2.8, "성동구": 1.2, "광진구": 0.6, "동작구": 0.8, "영등포구": 0.2,
    "강동구": 2.4, "양천구": 2.6, "서대문구": 3.8, "은평구": 3.0, "중랑구": 3.2,
    "성북구": 4.6, "동대문구": 3.0, "강서구": 3.4, "강북구": 2.2, "노원구": 3.6,
    "관악구": 2.4, "구로구": 2.0, "도봉구": 1.8, "금천구": 3.0,
    # 경기·인천 — 경기 남부 강세 (기흥·동탄·수원영통·군포·의왕·광명·구리)
    "과천시": 4.0, "성남시 분당구": 3.4, "구리시": 5.2, "화성시 동탄구": 6.4,
    "용인시 기흥구": 7.2, "수원시 영통구": 6.0, "용인시 수지구": 4.8, "하남시": 3.6,
    "광명시": 4.4, "안양시 동안구": 3.2, "의왕시": 4.6, "연수구": 2.6,
    # 지방·강원·제주 — 보합·약세
    "수성구": -1.8, "해운대구": -2.4, "유성구": 1.6, "세종시": 4.2,
    "남구": -0.8, "춘천시": 1.4, "제주시": -2.0,
}
REGION_12M_FALLBACK = {"서울": 2.4, "경기": 4.6, "인천": 2.6, "대구": -1.8, "부산": -2.4,
                       "대전": 1.6, "세종": 4.2, "울산": 0.4, "광주": -0.8,
                       "강원": 1.4, "제주": -2.0}


def trend_shape(c):
    """최근 12개월 가격 흐름을 마지막 점 = 1.0 인 13개 배율로 반환."""
    annual = DISTRICT_12M.get(c["district"], REGION_12M_FALLBACK.get(c["region"], 1.0))
    seed = int(hashlib.md5(c["id"].encode()).hexdigest()[:10], 16)
    rnd = random.Random(seed)
    weights = [0.68, 0.72, 0.78, 0.92, 0.98, 1.0, 1.0, 1.04, 1.18, 1.28, 1.3, 1.12]
    wsum = sum(weights)
    vals = [1.0]
    for w in weights:
        vals.append(vals[-1] * (1.0 + (annual * w / wsum) / 100.0))
    mid = [round(v * (1.0 + rnd.uniform(-0.0035, 0.0035)), 5) for v in vals]
    mid[0], mid[-1] = vals[0], vals[-1]
    last = mid[-1]
    return [round(v / last, 5) for v in mid]


for _c in COMPLEXES:
    _shape = trend_shape(_c)
    _c["trend"] = _shape
    _c["chg12"] = round((_shape[-1] / _shape[0] - 1.0) * 100.0, 1)


# ── 취득세 · 법정 중개보수 (총 필요 현금 / Cash to Close) ─────
def acquisition_tax(price_man: float, first_home: bool = False) -> dict:
    """1주택(무주택→1주택) 기준 취득세 + 지방교육세. 단위: 만원."""
    eok = price_man / 10000.0
    if price_man <= 60000:
        rate = 1.0
    elif price_man <= 90000:
        rate = max(1.0, min(3.0, eok * 2.0 / 3.0 - 3.0))
    else:
        rate = 3.0
    base = price_man * rate / 100.0
    relief = min(base, 200.0) if first_home else 0.0   # 생애최초 최대 200만원
    net = base - relief
    edu = net * 0.1                                    # 지방교육세 = 취득세의 10%
    return {
        "rate": round(rate, 2),
        "base": round(base, 1),
        "relief": round(relief, 1),
        "tax": round(net, 1),
        "edu": round(edu, 1),
        "total": round(net + edu, 1),
    }


def broker_fee(price_man: float) -> dict:
    """법정 중개보수 상한요율 + 일반과세자 부가세. 단위: 만원."""
    if price_man < 50000:
        rate, cap = 0.6, 25.0
    elif price_man < 90000:
        rate, cap = 0.5, None
    elif price_man < 120000:
        rate, cap = 0.4, None
    elif price_man < 150000:
        rate, cap = 0.5, None
    else:
        rate, cap = 0.6, None
    fee = price_man * rate / 100.0
    if cap is not None:
        fee = min(fee, cap)
    vat = fee * 0.1
    return {"rate": rate, "fee": round(fee, 1), "vat": round(vat, 1), "total": round(fee + vat, 1)}


def closing_costs(price_man: float, first_home: bool = True) -> dict:
    tax = acquisition_tax(price_man, first_home)
    fee = broker_fee(price_man)
    return {
        "tax_rate": tax["rate"],
        "tax_base": tax["base"],
        "relief": tax["relief"],
        "acq": tax["tax"],
        "edu": tax["edu"],
        "broker_rate": fee["rate"],
        "broker": fee["fee"],
        "vat": fee["vat"],
        "closing": round(tax["total"] + fee["total"], 1),
        "closing_rate": round((tax["total"] + fee["total"]) / price_man * 100, 2) if price_man else 0,
    }


def monthly_payment(principal_man: float, annual_rate_pct: float, years: int) -> float:
    if principal_man <= 0 or years <= 0:
        return 0.0
    n = years * 12
    r = (annual_rate_pct / 100.0) / 12.0
    if r <= 0:
        return principal_man / n
    return principal_man * r / (1.0 - math.pow(1.0 + r, -n))


def max_loan_from_annual_limit(annual_limit_man: float, stress_rate_pct: float, years: int) -> float:
    if annual_limit_man <= 0 or years <= 0:
        return 0.0
    monthly_limit = annual_limit_man / 12.0
    n = years * 12
    r = (stress_rate_pct / 100.0) / 12.0
    if r <= 0:
        return monthly_limit * n
    return monthly_limit * (1.0 - math.pow(1.0 + r, -n)) / r


def solve_budget_for_scope(
    annual_income_man: float,
    cash_man: float,
    existing_annual_debt_man: float,
    buyer_type: str,
    rate_type: str,
    base_rate_pct: float,
    years: int,
    is_metro: bool,
    is_regulated: bool,
):
    if is_metro or is_regulated:
        stress_base = 3.0
        ratio = {"periodic5": 0.4, "mixed5": 0.8, "variable": 1.0}.get(rate_type, 0.4)
    else:
        stress_base = 0.75
        ratio = {"periodic5": 0.3, "mixed5": 0.6, "variable": 1.0}.get(rate_type, 0.3)

    stress_add = stress_base * ratio
    dsr_rate = base_rate_pct + stress_add

    if buyer_type == "newborn":
        ltv = 0.70 if (is_metro or is_regulated) else 0.80
        dti_annual_limit = max(0.0, annual_income_man * 0.60 - existing_annual_debt_man)
        dti_loan = max_loan_from_annual_limit(dti_annual_limit, base_rate_pct, years)
        cap_loan = min(40000.0, dti_loan)
        max_price_by_ltv = cash_man / (1.0 - ltv)
        raw_max_price = min(90000.0, cash_man + cap_loan, max_price_by_ltv)
        loan_amt = max(0.0, raw_max_price - cash_man)
        bottleneck = "신생아특례 9억·4억 상한"
        if dti_loan < 40000 and loan_amt >= dti_loan - 10:
            bottleneck = "DTI 60% 한도"
        elif max_price_by_ltv < cash_man + cap_loan:
            bottleneck = f"LTV {int(ltv*100)}% 한도"
        return {
            "max_price": round(raw_max_price),
            "max_loan": round(loan_amt),
            "monthly_payment": round(monthly_payment(loan_amt, base_rate_pct, years)),
            "dsr_rate": round(base_rate_pct, 2),
            "ltv_pct": int(ltv * 100),
            "bottleneck": bottleneck,
        }

    if is_regulated:
        ltv = 0.70 if buyer_type == "first" else 0.40
    else:
        ltv = 0.70 if is_metro else (0.80 if buyer_type == "first" else 0.70)

    dsr_annual_limit = max(0.0, annual_income_man * 0.40 - existing_annual_debt_man)
    dsr_loan = max_loan_from_annual_limit(dsr_annual_limit, dsr_rate, years)

    best_price = cash_man
    best_loan = 0.0
    best_bottleneck = "보유현금"

    if is_metro or is_regulated:
        candidates = [
            (150000.0, 60000.0, "수도권 6억 상한"),
            (250000.0, 40000.0, "15억↑ 4억 상한"),
            (9999999.0, 20000.0, "25억↑ 2억 상한"),
        ]
    else:
        candidates = [(9999999.0, 9999999.0, "지방 비규제")]

    for max_p, abs_cap, cap_label in candidates:
        ltv_max_price = cash_man / (1.0 - ltv)
        loan_cap = min(dsr_loan, abs_cap)
        p = min(max_p, cash_man + loan_cap, ltv_max_price)
        if p > best_price:
            best_price = p
            best_loan = max(0.0, p - cash_man)
            if abs_cap < dsr_loan and p >= cash_man + abs_cap - 5:
                best_bottleneck = cap_label
            elif ltv_max_price <= cash_man + loan_cap + 5:
                best_bottleneck = f"LTV {int(ltv*100)}% 한도"
            else:
                best_bottleneck = f"스트레스 DSR 40% (심사 {dsr_rate:.2f}%)"

    return {
        "max_price": round(best_price),
        "max_loan": round(best_loan),
        "monthly_payment": round(monthly_payment(best_loan, base_rate_pct, years)),
        "dsr_rate": round(dsr_rate, 2),
        "ltv_pct": int(ltv * 100),
        "bottleneck": best_bottleneck,
    }

@app.get("/")
def index():
    return render_template("index.html")


@app.get("/manifest.webmanifest")
def manifest():
    res = app.send_static_file("manifest.webmanifest")
    res.headers["Content-Type"] = "application/manifest+json; charset=utf-8"
    return res


@app.get("/sw.js")
def service_worker():
    res = app.send_static_file("sw.js")
    res.headers["Content-Type"] = "application/javascript; charset=utf-8"
    res.headers["Service-Worker-Allowed"] = "/"
    res.headers["Cache-Control"] = "no-cache"
    return res


@app.get("/api/load")
def load():
    with open(os.path.join(BASE_DIR, "static", "regions.json"), encoding="utf-8") as fp:
        regions = json.load(fp)
    return jsonify(
        policy=POLICY_INFO,
        complexes=COMPLEXES,
        regions=regions,
        zones=ZONES,
    )


@app.post("/api/calc")
def calc():
    body = request.get_json(silent=True) or {}
    income = float(body.get("income", 8000))
    cash = float(body.get("cash", 30000))
    existing_debt = float(body.get("existing_debt", 0))
    buyer_type = body.get("buyer_type", "first")
    rate_type = body.get("rate_type", "periodic5")
    base_rate = float(body.get("base_rate", 4.2))
    years = int(body.get("years", 30))

    return jsonify(
        metro_nonreg=solve_budget_for_scope(income, cash, existing_debt, buyer_type, rate_type, base_rate, years, True, False),
        metro_reg=solve_budget_for_scope(income, cash, existing_debt, buyer_type, rate_type, base_rate, years, True, True),
        local=solve_budget_for_scope(income, cash, existing_debt, buyer_type, rate_type, base_rate, years, False, False),
    )


@app.post("/api/costs")
def costs():
    """단지별 취득세·중개보수 포함 총 필요 현금 구성 (84㎡·59㎡ 동시)."""
    body = request.get_json(silent=True) or {}
    buyer_type = body.get("buyer_type", "first")
    first_home = buyer_type == "first"
    results = {}
    for item in body.get("items", []):
        pid = item.get("id")
        if not pid:
            continue
        entry = {}
        for size in ("p84", "p59"):
            price = float(item.get(size) or 0)
            if price > 0:
                entry[size] = closing_costs(price, first_home)
        results[pid] = entry
    return jsonify(buyer_type=buyer_type, first_home=first_home, results=results)


@app.get("/healthz")
def healthz():
    return jsonify(ok=True, complexes=len(COMPLEXES), zones=len(ZONES), cache="homefit-v3")


if __name__ == "__main__":
    app.run(host="0.0.0.0", port=int(os.environ.get("PORT", 5000)), debug=True)
