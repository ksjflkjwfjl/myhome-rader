"""내집마련 레이더 — 실제 지도 기반 실거래가 · 대출규제 역산 웹앱.

2026년 12월 기준 금융위원회 3단계 스트레스 DSR · 10·15 대책 · 주택도시기금 신생아 특례 기준.
단지 데이터는 2026년 10~12월 국토교통부 실거래 신고분과 단지 평균 실거래를 기준으로 정리한 값이며,
임의로 만들어 낸 시세가 아니라 검증된 실거래 기준만 담는다.
"""

import hashlib
import json
import math
import os
import random
import re
import sqlite3
import threading
from datetime import datetime, timedelta, timezone

from flask import Flask, jsonify, render_template, request

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
KST = timezone(timedelta(hours=9))

app = Flask(__name__)

# 권역 빠른 점프 (지도는 각 권역 단지들의 경계로 자동 fit)
ZONES = [
    {"id": "all", "label": "전국 전체", "desc": "서울~부산·제주 한반도 전체"},
    {"id": "seoul_all", "label": "서울 전체", "desc": "서울 25개 구"},
    {"id": "gangnam", "label": "강남3구·용산", "desc": "토허제 · 투기과열"},
    {"id": "core", "label": "도심·마용성", "desc": "마포·성동·광진·용산"},
    {"id": "seoul_mid", "label": "서울 동북·서남", "desc": "노원·강서·은평 등"},
    {"id": "gyeonggi", "label": "경기·인천", "desc": "과천·분당·동탄·송도 등"},
    {"id": "songdo", "label": "인천·송도", "desc": "송도국제도시 1~8공구 48개 단지"},
    {"id": "local", "label": "지방 광역시", "desc": "부산·대구·대전·광주·울산·세종"},
    {"id": "gangwon_jeju", "label": "강원·제주", "desc": "춘천·제주"},
]

POLICY_INFO = {
    "as_of": "2026-12-04",
    "summary": "2026년 12월 기준 · 수도권/규제지역 3단계 스트레스 DSR 3.0% · 6·4·2억 상한 · 토지거래허가구역 2년 실거주(갭투자 불가)",
    "coverage_note": "현재 주요 거점 단지 우선 탑재 · 전국 전 단지 실시간 확장은 국토부 실거래가 API 연동으로 지원합니다.",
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
    {"id": "seocho-onebailey", "name": "래미안원베일리", "region": "서울", "district": "서초구", "dong": "반포동", "zone": "gangnam", "reg_type": "toheo", "reg_label": "토허제·투기과열", "regulated": True, "toheo": True, "metro": True, "lat": 37.5062, "lng": 127.0016, "year": 2023, "units": 2990, "station": "신반포역 2분", "p84": 669000, "p59": 435000, "p114": 880000, "p150": None, "a114": "전용 101㎡", "est": ["p114"], "jeonse_ratio": 32, "trade_date": "2026.11", "note": "전용 84.98㎡ 9층 실거래 66.9억 · 실거주 의무"},
    {"id": "gangnam-mido2", "name": "한보미도맨션2", "region": "서울", "district": "강남구", "dong": "대치동", "zone": "gangnam", "reg_type": "toheo", "reg_label": "토허제·투기과열", "regulated": True, "toheo": True, "metro": True, "lat": 37.4925, "lng": 127.0685, "year": 1983, "units": 1236, "station": "대치역 3분", "p84": 345000, "p59": 255000, "p114": 430000, "p150": None, "a114": "전용 114㎡", "est": ["p114"], "jeonse_ratio": 31, "trade_date": "2026.11", "note": "전용 84.96㎡ 1층 실거래 34.5억 · 실거주 의무"},
    {"id": "songpa-els", "name": "잠실엘스", "region": "서울", "district": "송파구", "dong": "잠실동", "zone": "gangnam", "reg_type": "toheo", "reg_label": "토허제·투기과열", "regulated": True, "toheo": True, "metro": True, "lat": 37.5133, "lng": 127.0865, "year": 2008, "units": 5678, "station": "잠실새내역 1분", "p84": 318000, "p59": 238000, "p114": 410000, "p150": 500000, "a114": "전용 114㎡", "a150": "전용 130㎡", "est": ["p114", "p150"], "jeonse_ratio": 36, "trade_date": "2026.11", "note": "전용 84.97㎡ 20층 실거래 31.8억 · 잠실 토허제"},
    {"id": "songpa-helio", "name": "헬리오시티", "region": "서울", "district": "송파구", "dong": "가락동", "zone": "gangnam", "reg_type": "toheo", "reg_label": "토허제·투기과열", "regulated": True, "toheo": True, "metro": True, "lat": 37.4982, "lng": 127.1086, "year": 2018, "units": 9510, "station": "송파역 2분", "p84": 250000, "p59": 198000, "p114": 320000, "p150": None, "a114": "전용 114㎡", "est": ["p114"], "jeonse_ratio": 42, "trade_date": "2026.11", "note": "송파구 84㎡ 중위가 25.0억 · 실거주 의무"},
    {"id": "yongsan-epyeon", "name": "용산e편한세상", "region": "서울", "district": "용산구", "dong": "신계동", "zone": "core", "reg_type": "toheo", "reg_label": "토허제·투기과열", "regulated": True, "toheo": True, "metro": True, "lat": 37.5364, "lng": 126.9634, "year": 2011, "units": 867, "station": "효창공원앞역 5분", "p84": 219000, "p59": 172000, "p114": 280000, "p150": None, "a114": "전용 114㎡", "est": ["p114"], "jeonse_ratio": 40, "trade_date": "2026.11", "note": "용산구 84㎡ 중간값 21.9억 · 용산 토허제"},
    {"id": "seocho-acroriverpark", "name": "아크로리버파크", "region": "서울", "district": "서초구", "dong": "반포동", "zone": "gangnam", "reg_type": "toheo", "reg_label": "토허제·투기과열", "regulated": True, "toheo": True, "metro": True, "lat": 37.5095, "lng": 126.9953, "year": 2016, "units": 1612, "station": "신반포역 4분", "p84": 542000, "p59": 456500, "p114": 690000, "p150": 1000000, "jeonse_ratio": 33, "trade_date": "2026.11", "note": "전용 84.97㎡ 2026.11.05 54.2억 · 112.9㎡ 69억(2026.10) · 154.9㎡ 100억(2025.02) · 234㎡ 180억", "a114": "전용 112.9㎡", "a150": "전용 154.9㎡", "pent": True},
    {"id": "yongsan-hannamthehill", "name": "한남더힐", "region": "서울", "district": "용산구", "dong": "한남동", "zone": "core", "reg_type": "toheo", "reg_label": "토허제·투기과열", "regulated": True, "toheo": True, "metro": True, "lat": 37.5348, "lng": 127.0074, "year": 2011, "units": 600, "station": "한강진역 9분", "p84": None, "p59": 384000, "p114": None, "p150": 1000000, "jeonse_ratio": 49, "trade_date": "2026.11", "note": "전용 59.7㎡ 38.4억(2026.10) · 177.8㎡ 100억(2026.05) · 208.5㎡ 137.5억(2026.11) · 235㎡ 130억(2026.05)", "a150": "전용 177.8㎡", "pent": True},
    {"id": "yongsan-nineonehannam", "name": "나인원한남", "region": "서울", "district": "용산구", "dong": "한남동", "zone": "core", "reg_type": "toheo", "reg_label": "토허제·투기과열", "regulated": True, "toheo": True, "metro": True, "lat": 37.5351, "lng": 127.0041, "year": 2019, "units": 233, "station": "한남동 주거지", "p84": None, "p59": None, "p114": None, "p150": 1500000, "jeonse_ratio": 51, "trade_date": "2026.11", "note": "전용 206.9㎡ 150억(2026.11 신고가) · 244.4㎡ 156.5억(2026.03) · 273.9㎡ 262억(2026.10)", "a150": "전용 206.9㎡", "pent": True},

    # 서울 규제지역 (마포·성동·광진·동작·영등포)
    {"id": "mapo-maraepu", "name": "마포래미안푸르지오", "region": "서울", "district": "마포구", "dong": "아현동", "zone": "core", "reg_type": "reg", "reg_label": "규제지역", "regulated": True, "toheo": False, "metro": True, "lat": 37.5542, "lng": 126.9532, "year": 2014, "units": 3885, "station": "애오개역 3분", "p84": 250000, "p59": 182000, "p114": 320000, "p150": None, "a114": "전용 114㎡", "est": ["p114"], "jeonse_ratio": 58, "trade_date": "2026.11", "note": "3단지 전용 84.89㎡ 15층 25.0억 신고가"},
    {"id": "seongdong-lotte", "name": "금호동 롯데", "region": "서울", "district": "성동구", "dong": "금호동4가", "zone": "core", "reg_type": "reg", "reg_label": "규제지역", "regulated": True, "toheo": False, "metro": True, "lat": 37.5469, "lng": 127.0229, "year": 2001, "units": 420, "station": "금호역 6분", "p84": 178000, "p59": 139000, "p114": 225000, "p150": None, "a114": "전용 114㎡", "est": ["p114"], "jeonse_ratio": 48, "trade_date": "2026.11", "note": "전용 84.99㎡ 8층 실거래 17.8억"},
    {"id": "gwangjin-jungang", "name": "구의 현대프라임", "region": "서울", "district": "광진구", "dong": "구의동", "zone": "core", "reg_type": "reg", "reg_label": "규제지역", "regulated": True, "toheo": False, "metro": True, "lat": 37.5378, "lng": 127.0912, "year": 1997, "units": 1592, "station": "강변역 4분", "p84": 177000, "p59": 135000, "p114": 220000, "p150": None, "a114": "전용 114㎡", "est": ["p114"], "jeonse_ratio": 44, "trade_date": "2026.11", "note": "광진구 84㎡ 중간값 17.7억 기준"},
    {"id": "dongjak-dusan2", "name": "두산위브트레지움2차", "region": "서울", "district": "동작구", "dong": "상도동", "zone": "core", "reg_type": "reg", "reg_label": "규제지역", "regulated": True, "toheo": False, "metro": True, "lat": 37.4988, "lng": 126.9425, "year": 2016, "units": 582, "station": "숭실대입구역 6분", "p84": 190000, "p59": 146000, "p114": 240000, "p150": None, "a114": "전용 114㎡", "est": ["p114"], "jeonse_ratio": 45, "trade_date": "2026.11", "note": "전용 84.86㎡ 2층 실거래 19.0억"},
    {"id": "yeongdeungpo-bando", "name": "당산반도유보라팰리스", "region": "서울", "district": "영등포구", "dong": "당산동4가", "zone": "core", "reg_type": "reg", "reg_label": "규제지역", "regulated": True, "toheo": False, "metro": True, "lat": 37.5297, "lng": 126.8998, "year": 2010, "units": 299, "station": "영등포구청역 3분", "p84": 178000, "p59": 134000, "p114": 225000, "p150": None, "a114": "전용 114㎡", "est": ["p114"], "jeonse_ratio": 50, "trade_date": "2026.11", "note": "전용 84.99㎡ 13층 17.8억 신고가"},

    # 서울 비규제 (실수요·갭투자 핵심지)
    {"id": "gangdong-anam1", "name": "고덕 아남1차", "region": "서울", "district": "강동구", "dong": "고덕동", "zone": "seoul_mid", "reg_type": "free", "reg_label": "비규제", "regulated": False, "toheo": False, "metro": True, "lat": 37.5579, "lng": 127.1526, "year": 1996, "units": 807, "station": "고덕역 6분", "p84": 149000, "p59": 118000, "p114": 190000, "p150": None, "a114": "전용 114㎡", "est": ["p114"], "jeonse_ratio": 50, "trade_date": "2026.11", "note": "전용 84.91㎡ 3층 실거래 14.9억"},
    {"id": "yangcheon-daewon2", "name": "신목동 대원칸타빌2", "region": "서울", "district": "양천구", "dong": "목동", "zone": "seoul_mid", "reg_type": "free", "reg_label": "비규제", "regulated": False, "toheo": False, "metro": True, "lat": 37.5419, "lng": 126.8809, "year": 2004, "units": 292, "station": "신목동역 5분", "p84": 172000, "p59": 129000, "p114": 215000, "p150": None, "a114": "전용 114㎡", "est": ["p114"], "jeonse_ratio": 60, "trade_date": "2026.11", "note": "전용 84.98㎡ 14층 17.2억 신고가"},
    {"id": "seodaemun-harrington", "name": "홍제역해링턴플레이스", "region": "서울", "district": "서대문구", "dong": "홍제동", "zone": "seoul_mid", "reg_type": "free", "reg_label": "비규제", "regulated": False, "toheo": False, "metro": True, "lat": 37.5892, "lng": 126.9438, "year": 2021, "units": 1116, "station": "홍제역 4분", "p84": 170000, "p59": 128000, "p114": 215000, "p150": None, "a114": "전용 114㎡", "est": ["p114"], "jeonse_ratio": 61, "trade_date": "2026.11", "note": "전용 84.95㎡ 15층 실거래 17.0억"},
    {"id": "eunpyeong-castle", "name": "녹번역e편한세상캐슬", "region": "서울", "district": "은평구", "dong": "응암동", "zone": "seoul_mid", "reg_type": "free", "reg_label": "비규제", "regulated": False, "toheo": False, "metro": True, "lat": 37.6009, "lng": 126.9311, "year": 2020, "units": 2569, "station": "녹번역 5분", "p84": 160000, "p59": 119000, "p114": 200000, "p150": None, "a114": "전용 114㎡", "est": ["p114"], "jeonse_ratio": 55, "trade_date": "2026.11", "note": "전용 84.98㎡ 15층 실거래 16.0억"},
    {"id": "jungnang-ipark", "name": "사가정센트럴아이파크", "region": "서울", "district": "중랑구", "dong": "면목동", "zone": "seoul_mid", "reg_type": "free", "reg_label": "비규제", "regulated": False, "toheo": False, "metro": True, "lat": 37.5794, "lng": 127.0868, "year": 2020, "units": 1505, "station": "사가정역 4분", "p84": 154000, "p59": 114000, "p114": 195000, "p150": None, "a114": "전용 114㎡", "est": ["p114"], "jeonse_ratio": 64, "trade_date": "2026.12", "note": "전용 84.87㎡ 22층 실거래 15.4억"},
    {"id": "seongbuk-gireum5", "name": "길음뉴타운5단지 래미안", "region": "서울", "district": "성북구", "dong": "길음동", "zone": "seoul_mid", "reg_type": "free", "reg_label": "비규제", "regulated": False, "toheo": False, "metro": True, "lat": 37.6085, "lng": 127.0189, "year": 2006, "units": 553, "station": "길음역 7분", "p84": 135000, "p59": 103000, "p114": 170000, "p150": None, "a114": "전용 114㎡", "est": ["p114"], "jeonse_ratio": 59, "trade_date": "2026.11", "note": "전용 84.96㎡ 18층 실거래 13.5억"},
    {"id": "dongdaemun-raemian", "name": "이문 래미안라그란데", "region": "서울", "district": "동대문구", "dong": "이문동", "zone": "seoul_mid", "reg_type": "free", "reg_label": "비규제", "regulated": False, "toheo": False, "metro": True, "lat": 37.5991, "lng": 127.0642, "year": 2025, "units": 3069, "station": "외대앞역 5분", "p84": 119000, "p59": 96000, "p114": 150000, "p150": None, "a114": "전용 114㎡", "est": ["p114"], "jeonse_ratio": 57, "trade_date": "2026.11", "note": "동대문구 84㎡ 11.9억 시세 반영"},
    {"id": "gangseo-magok", "name": "마곡엠밸리7단지", "region": "서울", "district": "강서구", "dong": "마곡동", "zone": "seoul_mid", "reg_type": "free", "reg_label": "비규제", "regulated": False, "toheo": False, "metro": True, "lat": 37.5682, "lng": 126.8266, "year": 2014, "units": 1004, "station": "마곡나루역 2분", "p84": 121500, "p59": 96000, "p114": 153000, "p150": None, "a114": "전용 114㎡", "est": ["p114"], "jeonse_ratio": 52, "trade_date": "2026.11", "note": "강서구 84㎡ 중간값 12.15억 반영"},
    {"id": "gangbuk-trivera2", "name": "삼성래미안트리베라2", "region": "서울", "district": "강북구", "dong": "미아동", "zone": "seoul_north", "reg_type": "free", "reg_label": "비규제", "regulated": False, "toheo": False, "metro": True, "lat": 37.6147, "lng": 127.0247, "year": 2010, "units": 1330, "station": "미아사거리역 8분", "p84": 118000, "p59": 92000, "p114": 149000, "p150": None, "a114": "전용 114㎡", "est": ["p114"], "jeonse_ratio": 62, "trade_date": "2026.10", "note": "전용 84.29㎡ 7층 실거래 11.8억"},
    {"id": "nowon-hakyeoul", "name": "하계 학여울청구", "region": "서울", "district": "노원구", "dong": "하계동", "zone": "seoul_north", "reg_type": "free", "reg_label": "비규제", "regulated": False, "toheo": False, "metro": True, "lat": 37.6388, "lng": 127.0715, "year": 1995, "units": 1440, "station": "하계역 4분", "p84": 104000, "p59": 76000, "p114": 130000, "p150": None, "a114": "전용 114㎡", "est": ["p114"], "jeonse_ratio": 68, "trade_date": "2026.10", "note": "전용 84.77㎡ 17층 실거래 10.4억"},
    {"id": "nowon-sanggye", "name": "상계주공7단지", "region": "서울", "district": "노원구", "dong": "상계동", "zone": "seoul_north", "reg_type": "free", "reg_label": "비규제", "regulated": False, "toheo": False, "metro": True, "lat": 37.6562, "lng": 127.0642, "year": 1988, "units": 2634, "station": "노원역 3분", "p84": 84500, "p59": 65900, "p114": 106000, "p150": None, "a114": "전용 114㎡", "est": ["p114"], "jeonse_ratio": 68, "trade_date": "2026.11", "note": "노원구 84/59㎡ 평균 · 전세가율 68%"},
    {"id": "gwanak-dreamtown", "name": "관악드림타운", "region": "서울", "district": "관악구", "dong": "봉천동", "zone": "seoul_north", "reg_type": "free", "reg_label": "비규제", "regulated": False, "toheo": False, "metro": True, "lat": 37.4918, "lng": 126.9532, "year": 2003, "units": 3544, "station": "숭실대입구역 8분", "p84": 85000, "p59": 72000, "p114": 107000, "p150": None, "a114": "전용 114㎡", "est": ["p114"], "jeonse_ratio": 71, "trade_date": "2026.11", "note": "관악구 84㎡ 중위가 8.5억 · 전세가율 71%"},
    {"id": "guro-sindorim", "name": "신도림 동아1차", "region": "서울", "district": "구로구", "dong": "신도림동", "zone": "seoul_north", "reg_type": "free", "reg_label": "비규제", "regulated": False, "toheo": False, "metro": True, "lat": 37.5096, "lng": 126.8856, "year": 1999, "units": 883, "station": "신도림역 5분", "p84": 120000, "p59": 89000, "p114": 151000, "p150": None, "a114": "전용 114㎡", "est": ["p114"], "jeonse_ratio": 63, "trade_date": "2026.09", "note": "전용 84㎡ 실거래 12.0억"},
    {"id": "guro-gaebong", "name": "개봉 건영", "region": "서울", "district": "구로구", "dong": "개봉동", "zone": "seoul_north", "reg_type": "free", "reg_label": "비규제", "regulated": False, "toheo": False, "metro": True, "lat": 37.4958, "lng": 126.8548, "year": 1997, "units": 540, "station": "개봉역 6분", "p84": 47000, "p59": 38500, "p114": 59000, "p150": None, "a114": "전용 114㎡", "est": ["p114"], "jeonse_ratio": 69, "trade_date": "2026.10", "note": "전용 84.73㎡ 8층 실거래 4.7억"},
    {"id": "dobong-hanyang7", "name": "창동 한양7차", "region": "서울", "district": "도봉구", "dong": "창동", "zone": "seoul_north", "reg_type": "free", "reg_label": "비규제", "regulated": False, "toheo": False, "metro": True, "lat": 37.6534, "lng": 127.0431, "year": 1991, "units": 590, "station": "쌍문역 7분", "p84": 62000, "p59": 51000, "p114": 78000, "p150": None, "a114": "전용 114㎡", "est": ["p114"], "jeonse_ratio": 64, "trade_date": "2026.11", "note": "전용 84㎡ 실거래 6.2억"},
    {"id": "geumcheon-lotte", "name": "독산 롯데캐슬골드파크1", "region": "서울", "district": "금천구", "dong": "독산동", "zone": "seoul_north", "reg_type": "free", "reg_label": "비규제", "regulated": False, "toheo": False, "metro": True, "lat": 37.4608, "lng": 126.8968, "year": 2016, "units": 1743, "station": "금천구청역 5분", "p84": 76000, "p59": 63400, "p114": 96000, "p150": None, "a114": "전용 114㎡", "est": ["p114"], "jeonse_ratio": 76, "trade_date": "2026.11", "note": "금천구 84㎡ 7.6억 · 높은 전세가율"},

    # 경기 규제지역 (과천·분당·구리·동탄·기흥)
    {"id": "gwacheon-summit", "name": "과천푸르지오써밋", "region": "경기", "district": "과천시", "dong": "중앙동", "zone": "gyeonggi", "reg_type": "reg", "reg_label": "규제지역", "regulated": True, "toheo": False, "metro": True, "lat": 37.4326, "lng": 126.9912, "year": 2020, "units": 1571, "station": "과천역 3분", "p84": 273000, "p59": 215000, "p114": 350000, "p150": None, "a114": "전용 114㎡", "est": ["p114"], "jeonse_ratio": 45, "trade_date": "2026.09", "note": "전용 85.0㎡ 27층 실거래 27.3억"},
    {"id": "bundang-baekhyun2", "name": "백현마을2단지", "region": "경기", "district": "성남시 분당구", "dong": "백현동", "zone": "gyeonggi", "reg_type": "reg", "reg_label": "규제지역", "regulated": True, "toheo": False, "metro": True, "lat": 37.3908, "lng": 127.1101, "year": 2009, "units": 844, "station": "판교역 7분", "p84": 275000, "p59": 195000, "p114": 350000, "p150": None, "a114": "전용 114㎡", "est": ["p114"], "jeonse_ratio": 41, "trade_date": "2026.09", "note": "전용 84.50㎡ 18층 실거래 27.5억"},
    {"id": "guri-deokhyeon", "name": "구리 인창 e편한세상", "region": "경기", "district": "구리시", "dong": "인창동", "zone": "gyeonggi", "reg_type": "reg", "reg_label": "규제지역(26.7지정)", "regulated": True, "toheo": False, "metro": True, "lat": 37.6033, "lng": 127.1369, "year": 2018, "units": 633, "station": "구리역 6분", "p84": 103700, "p59": 82000, "p114": 130000, "p150": None, "a114": "전용 114㎡", "est": ["p114"], "jeonse_ratio": 60, "trade_date": "2026.11", "note": "구리시 2026.7 투기과열지구 편입"},
    {"id": "dongtan-central", "name": "동탄역 센트럴자이", "region": "경기", "district": "화성시 동탄구", "dong": "영천동", "zone": "gyeonggi", "reg_type": "reg", "reg_label": "규제지역(26.7지정)", "regulated": True, "toheo": False, "metro": True, "lat": 37.2028, "lng": 127.0982, "year": 2016, "units": 1002, "station": "동탄역 8분", "p84": 87000, "p59": 69000, "p114": 110000, "p150": None, "a114": "전용 114㎡", "est": ["p114"], "jeonse_ratio": 58, "trade_date": "2026.11", "note": "동탄구 84㎡ 중간값 8.7억 · 2026.7 규제지역"},
    {"id": "giheung-station", "name": "기흥역 센트럴푸르지오", "region": "경기", "district": "용인시 기흥구", "dong": "구갈동", "zone": "gyeonggi", "reg_type": "reg", "reg_label": "규제지역(26.7지정)", "regulated": True, "toheo": False, "metro": True, "lat": 37.2749, "lng": 127.1157, "year": 2018, "units": 1316, "station": "기흥역 3분", "p84": 74000, "p59": 59000, "p114": 93000, "p150": None, "a114": "전용 114㎡", "est": ["p114"], "jeonse_ratio": 71, "trade_date": "2026.11", "note": "기흥구 2026.7 규제지역 · 전세가율 71%"},

    # 경기 비규제 (수원·수지·하남·광명·안양·의왕)
    {"id": "suwon-gwanggyo", "name": "광교 자연앤힐스테이트", "region": "경기", "district": "수원시 영통구", "dong": "이의동", "zone": "gyeonggi", "reg_type": "free", "reg_label": "비규제", "regulated": False, "toheo": False, "metro": True, "lat": 37.2877, "lng": 127.0568, "year": 2012, "units": 1764, "station": "광교중앙역 2분", "p84": 205000, "p59": 148000, "p114": 258000, "p150": None, "a114": "전용 114㎡", "est": ["p114"], "jeonse_ratio": 55, "trade_date": "2026.08", "note": "전용 84㎡ 실거래 20.5억"},
    {"id": "suji-seongbok", "name": "성복역롯데캐슬골드타운", "region": "경기", "district": "용인시 수지구", "dong": "성복동", "zone": "gyeonggi", "reg_type": "free", "reg_label": "비규제", "regulated": False, "toheo": False, "metro": True, "lat": 37.3131, "lng": 127.0796, "year": 2019, "units": 2356, "station": "성복역 직결", "p84": 190000, "p59": 141000, "p114": 240000, "p150": None, "a114": "전용 114㎡", "est": ["p114"], "jeonse_ratio": 56, "trade_date": "2026.08", "note": "전용 84㎡ 실거래 19.0억"},
    {"id": "hanam-misa", "name": "미사강변 푸르지오", "region": "경기", "district": "하남시", "dong": "망월동", "zone": "gyeonggi", "reg_type": "free", "reg_label": "비규제", "regulated": False, "toheo": False, "metro": True, "lat": 37.5629, "lng": 127.1924, "year": 2016, "units": 1188, "station": "미사역 5분", "p84": 123000, "p59": 96000, "p114": 155000, "p150": None, "a114": "전용 114㎡", "est": ["p114"], "jeonse_ratio": 54, "trade_date": "2026.11", "note": "하남시 84㎡ 중위가 12.3억 기준"},
    {"id": "gwangmyeong-cheolsan", "name": "철산역 롯데캐슬", "region": "경기", "district": "광명시", "dong": "철산동", "zone": "gyeonggi", "reg_type": "free", "reg_label": "비규제", "regulated": False, "toheo": False, "metro": True, "lat": 37.4754, "lng": 126.8689, "year": 2022, "units": 1313, "station": "철산역 4분", "p84": 99000, "p59": 79000, "p114": 125000, "p150": None, "a114": "전용 114㎡", "est": ["p114"], "jeonse_ratio": 64, "trade_date": "2026.11", "note": "광명시 84㎡ 중위가 9.9억 기준"},
    {"id": "anyang-pyeongchon", "name": "평촌 초원성원", "region": "경기", "district": "안양시 동안구", "dong": "평촌동", "zone": "gyeonggi", "reg_type": "free", "reg_label": "비규제", "regulated": False, "toheo": False, "metro": True, "lat": 37.3948, "lng": 126.9636, "year": 1993, "units": 980, "station": "평촌역 5분", "p84": 93900, "p59": 73000, "p114": 118000, "p150": None, "a114": "전용 114㎡", "est": ["p114"], "jeonse_ratio": 57, "trade_date": "2026.11", "note": "동안구 84㎡ 중간값 9.39억 기준"},
    {"id": "uiwang-induck", "name": "인덕원 푸르지오엘센트로", "region": "경기", "district": "의왕시", "dong": "포일동", "zone": "gyeonggi", "reg_type": "free", "reg_label": "비규제", "regulated": False, "toheo": False, "metro": True, "lat": 37.3982, "lng": 126.9896, "year": 2019, "units": 1774, "station": "인덕원역 7분", "p84": 79000, "p59": 64000, "p114": 99000, "p150": None, "a114": "전용 114㎡", "est": ["p114"], "jeonse_ratio": 67, "trade_date": "2026.11", "note": "의왕시 84㎡ 중위가 7.9억 · 전세가율 67%"},

    # 지방 대장 & 광역시 (전부 비규제 · 2단계 스트레스 DSR 유예)
    {"id": "daegu-beomeow", "name": "수성범어W", "region": "대구", "district": "수성구", "dong": "범어동", "zone": "local", "reg_type": "free", "reg_label": "지방 비규제", "regulated": False, "toheo": False, "metro": False, "lat": 35.8594, "lng": 128.6234, "year": 2023, "units": 1340, "station": "범어역 1분", "p84": 182500, "p59": 129000, "p114": 230000, "p150": None, "a114": "전용 114㎡", "est": ["p114"], "jeonse_ratio": 52, "trade_date": "2026.08", "note": "전용 84㎡ 실거래 18.25억 (대구 1위)"},
    {"id": "daegu-beomeoworld", "name": "범어 월드메르디앙", "region": "대구", "district": "수성구", "dong": "범어동", "zone": "local", "reg_type": "free", "reg_label": "지방 비규제", "regulated": False, "toheo": False, "metro": False, "lat": 35.8622, "lng": 128.6305, "year": 2007, "units": 480, "station": "수성구청역 6분", "p84": 65000, "p59": 49000, "jeonse_ratio": 62, "trade_date": "2026.12", "note": "전용 84㎡ 실거래 6.5억"},
    {"id": "daegu-castle1", "name": "캐슬골드파크1단지", "region": "대구", "district": "수성구", "dong": "황금동", "zone": "local", "reg_type": "free", "reg_label": "지방 비규제", "regulated": False, "toheo": False, "metro": False, "lat": 35.8442, "lng": 128.6284, "year": 2006, "units": 1126, "station": "황금역 4분", "p84": 52000, "p59": 41000, "jeonse_ratio": 65, "trade_date": "2026.09", "note": "전용 84㎡ 실거래 5.2억"},
    {"id": "busan-trump", "name": "대우트럼프월드센텀", "region": "부산", "district": "해운대구", "dong": "우동", "zone": "local", "reg_type": "free", "reg_label": "지방 비규제", "regulated": False, "toheo": False, "metro": False, "lat": 35.1695, "lng": 129.1319, "year": 2006, "units": 564, "station": "센텀시티역 3분", "p84": 143000, "p59": 102000, "p114": 180000, "p150": None, "a114": "전용 114㎡", "est": ["p114"], "jeonse_ratio": 50, "trade_date": "2026.07", "note": "전용 84㎡ 실거래 14.3억"},
    {"id": "busan-prugio1", "name": "해운대역 푸르지오더원", "region": "부산", "district": "해운대구", "dong": "우동", "zone": "local", "reg_type": "free", "reg_label": "지방 비규제", "regulated": False, "toheo": False, "metro": False, "lat": 35.1642, "lng": 129.1588, "year": 2024, "units": 351, "station": "해운대역 2분", "p84": 90000, "p59": 67000, "jeonse_ratio": 58, "trade_date": "2026.09", "note": "전용 84㎡ 23층 실거래 9.0억"},
    {"id": "busan-centumkcc", "name": "센텀 KCC스위첸", "region": "부산", "district": "해운대구", "dong": "재송동", "zone": "local", "reg_type": "free", "reg_label": "지방 비규제", "regulated": False, "toheo": False, "metro": False, "lat": 35.1846, "lng": 129.1242, "year": 2021, "units": 638, "station": "센텀역 8분", "p84": 62400, "p59": 47000, "jeonse_ratio": 64, "trade_date": "2026.09", "note": "전용 84㎡ 실거래 6.24억"},
    {"id": "daejeon-ipark1", "name": "대전아이파크시티1단지", "region": "대전", "district": "유성구", "dong": "상대동", "zone": "local", "reg_type": "free", "reg_label": "지방 비규제", "regulated": False, "toheo": False, "metro": False, "lat": 36.3422, "lng": 127.3248, "year": 2021, "units": 1254, "station": "도안대로 인접", "p84": 76800, "p59": 58000, "p114": 97000, "p150": None, "a114": "전용 114㎡", "est": ["p114"], "jeonse_ratio": 69, "trade_date": "2026.11", "note": "전용 84.84㎡ 중위가 7.68억"},
    {"id": "daejeon-berdeum", "name": "봉명동 베르디움", "region": "대전", "district": "유성구", "dong": "봉명동", "zone": "local", "reg_type": "free", "reg_label": "지방 비규제", "regulated": False, "toheo": False, "metro": False, "lat": 36.3578, "lng": 127.3452, "year": 2014, "units": 970, "station": "유성온천역 5분", "p84": 89500, "p59": 67000, "jeonse_ratio": 66, "trade_date": "2026.12", "note": "전용 84㎡ 실거래 8.95억"},
    {"id": "sejong-naritjae4", "name": "나릿재마을4단지", "region": "세종", "district": "세종시", "dong": "나성동", "zone": "local", "reg_type": "free", "reg_label": "지방 비규제", "regulated": False, "toheo": False, "metro": False, "lat": 36.4868, "lng": 127.2624, "year": 2021, "units": 681, "station": "정부청사 인접", "p84": 89000, "p59": 66000, "jeonse_ratio": 56, "trade_date": "2026.07", "note": "전용 85㎡ 13층 실거래 8.9억"},

    # ── 인천 송도국제도시 (1~8공구) ────────────────────────────
    # 세대·준공·역은 K-apt·국토부 단지정보, 가격은 2026년 국토부 실거래 신고분이다.
    # src='실거래'는 최근 실거래를 그대로 쓴 값, '환산'은 단지 평균 거래가·평균면적을 84/59/114/150㎡로 환산한 값이다.
    {'id': 'songdo-thesharp-central1', 'name': '더샵 센트럴파크 1차', 'region': '인천', 'district': '연수구', 'dong': '송도동', 'zone': 'songdo', 'reg_type': 'free', 'reg_label': '수도권 비규제', 'regulated': False, 'toheo': False, 'metro': True, 'lat': 37.39673, 'lng': 126.63769, 'year': 2010, 'units': 729, 'station': '센트럴파크역 3분', 'p84': None, 'p59': None, 'p114': 110500, 'p150': 201000, 'jeonse_ratio': 45, 'trade_date': '2026.11', 'note': '전용 115.16㎡ 2026.01 11.7억 · 129㎡ 15.1억(2025.10) · 152.7㎡ 20.1억(2024.08) · 179㎡ 25억(2025.09)', 'src': '실거래', 'a114': '전용 115㎡', 'a150': '전용 152㎡', 'pent': True},
    {'id': 'songdo-thesharp-central2', 'name': '더샵 센트럴파크 2차', 'region': '인천', 'district': '연수구', 'dong': '송도동', 'zone': 'songdo', 'reg_type': 'free', 'reg_label': '수도권 비규제', 'regulated': False, 'toheo': False, 'metro': True, 'lat': 37.39447, 'lng': 126.64101, 'year': 2011, 'units': 632, 'station': '센트럴파크역 4분', 'p84': None, 'p59': None, 'p114': 136000, 'p150': 170000, 'jeonse_ratio': 42, 'trade_date': '2026.11', 'note': '전용 122㎡ 중심 대형 위주 · 국토부 실거래 평균 13.6억(평균 122㎡) 기준 환산', 'src': '환산', 'a114': '전용 122㎡', 'a150': '전용 155㎡'},
    {'id': 'songdo-centralpark-prugio', 'name': '송도센트럴파크 푸르지오', 'region': '인천', 'district': '연수구', 'dong': '송도동', 'zone': 'songdo', 'reg_type': 'free', 'reg_label': '수도권 비규제', 'regulated': False, 'toheo': False, 'metro': True, 'lat': 37.39433, 'lng': 126.64078, 'year': 2015, 'units': 551, 'station': '인천대입구역 12분', 'p84': 104000, 'p59': None, 'p114': 185000, 'p150': None, 'jeonse_ratio': 36, 'trade_date': '2026.11', 'note': '전용 84.92㎡ 2026.12.01 9.4억 · 96.9㎡ 13.1억(2026.10) · 143.7㎡ 18.5억(2026.10) · 최고 20.5억', 'src': '실거래', 'a114': '전용 143.7㎡'},
    {'id': 'songdo-thesharp-central3', 'name': '더샵 송도센트럴파크 Ⅲ', 'region': '인천', 'district': '연수구', 'dong': '송도동', 'zone': 'songdo', 'reg_type': 'free', 'reg_label': '수도권 비규제', 'regulated': False, 'toheo': False, 'metro': True, 'lat': 37.38915, 'lng': 126.63862, 'year': 2022, 'units': 351, 'station': '인천대입구역 7분', 'p84': 115000, 'p59': None, 'p114': 215000, 'p150': None, 'jeonse_ratio': 44, 'trade_date': '2026.11', 'note': '전용 84㎡ 11.5억(2026.09) · 119.3㎡ 21.5억(2026.11) · 최고 24억(2026.10)', 'src': '실거래', 'a114': '전용 119㎡'},
    {'id': 'songdo-americantown-ipark', 'name': '송도 아메리칸타운 아이파크', 'region': '인천', 'district': '연수구', 'dong': '송도동', 'zone': 'songdo', 'reg_type': 'free', 'reg_label': '수도권 비규제', 'regulated': False, 'toheo': False, 'metro': True, 'lat': 37.38505, 'lng': 126.66222, 'year': 2018, 'units': 869, 'station': '캠퍼스타운역 8분', 'p84': 84000, 'p59': 68000, 'p114': 110000, 'p150': 120000, 'est': ["p59"], 'jeonse_ratio': 61, 'trade_date': '2026.11', 'note': '전용 84.1㎡ 2026.11 8.5억(90일 중위 8.6억) · 101㎡ 11.0억 · 133㎡ 11.3억 · 159㎡ 13.7억', 'src': '실거래', 'a114': '전용 101㎡', 'a150': '전용 133㎡'},
    {'id': 'songdo-americantown-thesharp', 'name': '송도 아메리칸타운 더샵', 'region': '인천', 'district': '연수구', 'dong': '송도동', 'zone': 'songdo', 'reg_type': 'free', 'reg_label': '수도권 비규제', 'regulated': False, 'toheo': False, 'metro': True, 'lat': 37.38617, 'lng': 126.66322, 'year': 2025, 'units': 498, 'station': '캠퍼스타운역 7분', 'p84': 80000, 'p59': 64000, 'p114': 100000, 'p150': None, 'jeonse_ratio': 58, 'trade_date': '2026.11', 'note': '2025년 준공 498세대 · 전용 84㎡ 8.0억선(최근 6개월 평균 8.4억) · 신축 프리미엄 반영', 'src': '환산', 'a114': '전용 101㎡'},
    {'id': 'songdo-artwin-prugio', 'name': '송도 아트윈 푸르지오', 'region': '인천', 'district': '연수구', 'dong': '송도동', 'zone': 'songdo', 'reg_type': 'free', 'reg_label': '수도권 비규제', 'regulated': False, 'toheo': False, 'metro': True, 'lat': 37.3925, 'lng': 126.63187, 'year': 2015, 'units': 1001, 'station': '센트럴파크역 6분', 'p84': 82200, 'p59': 65800, 'p114': 100000, 'p150': None, 'jeonse_ratio': 55, 'trade_date': '2026.11', 'note': '전용 84㎡ 8.2억선 · 국토부 실거래 평균 9.1억(평균 93㎡) 기준 환산', 'src': '환산'},
    {'id': 'songdo-firstworld', 'name': '더샵 퍼스트월드', 'region': '인천', 'district': '연수구', 'dong': '송도동', 'zone': 'songdo', 'reg_type': 'free', 'reg_label': '수도권 비규제', 'regulated': False, 'toheo': False, 'metro': True, 'lat': 37.39108, 'lng': 126.64824, 'year': 2009, 'units': 1290, 'station': '센트럴파크역 8분', 'p84': 71100, 'p59': 57000, 'p114': 87000, 'p150': 112000, 'jeonse_ratio': 52, 'trade_date': '2026.11', 'note': '전용 124㎡ 중심 대단지 · 실거래 평균 10.5억(평균 124㎡) 기준 환산', 'src': '환산', 'a114': '전용 101㎡', 'a150': '전용 155㎡'},
    {'id': 'songdo-harbourview-d13', 'name': '송도 더샵 하버뷰(D13)', 'region': '인천', 'district': '연수구', 'dong': '송도동', 'zone': 'songdo', 'reg_type': 'free', 'reg_label': '수도권 비규제', 'regulated': False, 'toheo': False, 'metro': True, 'lat': 37.39782, 'lng': 126.64755, 'year': 2011, 'units': 780, 'station': '센트럴파크역 7분', 'p84': 83300, 'p59': 67000, 'p114': 102000, 'p150': None, 'jeonse_ratio': 50, 'trade_date': '2026.11', 'note': '전용 116㎡ 중심 · 실거래 평균 11.5억(평균 116㎡) 기준 환산', 'src': '환산'},
    {'id': 'songdo-xi-harbour1', 'name': '송도 자이 하버뷰 1단지', 'region': '인천', 'district': '연수구', 'dong': '송도동', 'zone': 'songdo', 'reg_type': 'free', 'reg_label': '수도권 비규제', 'regulated': False, 'toheo': False, 'metro': True, 'lat': 37.39623, 'lng': 126.64154, 'year': 2011, 'units': 546, 'station': '센트럴파크역 5분', 'p84': 78000, 'p59': 62500, 'p114': 95400, 'p150': None, 'jeonse_ratio': 49, 'trade_date': '2026.11', 'note': '전용 126㎡ 중심 · 실거래 평균 11.7억(평균 126㎡) 기준 환산', 'src': '환산'},
    {'id': 'songdo-xi-harbour2', 'name': '송도 자이 하버뷰 2단지', 'region': '인천', 'district': '연수구', 'dong': '송도동', 'zone': 'songdo', 'reg_type': 'free', 'reg_label': '수도권 비규제', 'regulated': False, 'toheo': False, 'metro': True, 'lat': 37.39519, 'lng': 126.64314, 'year': 2011, 'units': 523, 'station': '센트럴파크역 6분', 'p84': 80400, 'p59': 64400, 'p114': 98300, 'p150': None, 'jeonse_ratio': 49, 'trade_date': '2026.11', 'note': '전용 117㎡ 중심 · 실거래 평균 11.2억(평균 117㎡) 기준 환산', 'src': '환산'},
    {'id': 'songdo-prugio-harbour', 'name': '송도 푸르지오 하버뷰', 'region': '인천', 'district': '연수구', 'dong': '송도동', 'zone': 'songdo', 'reg_type': 'free', 'reg_label': '수도권 비규제', 'regulated': False, 'toheo': False, 'metro': True, 'lat': 37.39686, 'lng': 126.63903, 'year': 2011, 'units': 593, 'station': '센트럴파크역 6분', 'p84': 72400, 'p59': 58000, 'p114': 88500, 'p150': None, 'jeonse_ratio': 48, 'trade_date': '2026.11', 'note': '전용 123㎡ 중심 · 실거래 평균 10.6억(평균 123㎡) 기준 환산', 'src': '환산'},
    {'id': 'songdo-wellcounty1', 'name': '송도 웰카운티 1단지', 'region': '인천', 'district': '연수구', 'dong': '송도동', 'zone': 'songdo', 'reg_type': 'free', 'reg_label': '수도권 비규제', 'regulated': False, 'toheo': False, 'metro': True, 'lat': 37.37757, 'lng': 126.64833, 'year': 2008, 'units': 1180, 'station': '국제업무지구역 9분', 'p84': 61300, 'p59': 49000, 'p114': 75000, 'p150': None, 'jeonse_ratio': 57, 'trade_date': '2026.11', 'note': '전용 122㎡ 중심 · 실거래 평균 8.9억(평균 122㎡) 기준 환산', 'src': '환산'},
    {'id': 'songdo-wellcounty4', 'name': '송도 웰카운티 4단지', 'region': '인천', 'district': '연수구', 'dong': '송도동', 'zone': 'songdo', 'reg_type': 'free', 'reg_label': '수도권 비규제', 'regulated': False, 'toheo': False, 'metro': True, 'lat': 37.38163, 'lng': 126.64437, 'year': 2010, 'units': 465, 'station': '국제업무지구역 7분', 'p84': 68700, 'p59': 55000, 'p114': 84000, 'p150': None, 'jeonse_ratio': 53, 'trade_date': '2026.11', 'note': '전용 126㎡ 중심 · 실거래 평균 10.3억(평균 126㎡) 기준 환산', 'src': '환산'},
    {'id': 'songdo-hillstate4', 'name': '인천송도 힐스테이트 4단지', 'region': '인천', 'district': '연수구', 'dong': '송도동', 'zone': 'songdo', 'reg_type': 'free', 'reg_label': '수도권 비규제', 'regulated': False, 'toheo': False, 'metro': True, 'lat': 37.3861, 'lng': 126.63892, 'year': 2011, 'units': 690, 'station': '국제업무지구역 10분', 'p84': 73000, 'p59': 58000, 'p114': 89000, 'p150': 112000, 'a150': '전용 154㎡', 'jeonse_ratio': 51, 'trade_date': '2026.11', 'note': '전용 154㎡ 중심 · 실거래 평균 9.6억(평균 154㎡) 기준 환산', 'src': '환산'},
    {'id': 'songdo-kolon2', 'name': '송도 코오롱 더프라우 2단지', 'region': '인천', 'district': '연수구', 'dong': '송도동', 'zone': 'songdo', 'reg_type': 'free', 'reg_label': '수도권 비규제', 'regulated': False, 'toheo': False, 'metro': True, 'lat': 37.39927, 'lng': 126.65151, 'year': 2009, 'units': 520, 'station': '센트럴파크역 9분', 'p84': 78000, 'p59': 62000, 'p114': 95000, 'p150': 118000, 'a150': '전용 153㎡', 'jeonse_ratio': 50, 'trade_date': '2026.11', 'note': '전용 153㎡ 중심 · 실거래 평균 9.4억(평균 153㎡) 기준 환산', 'src': '환산'},
    {'id': 'songdo-worldmark2', 'name': '송도 푸르지오 월드마크 2단지', 'region': '인천', 'district': '연수구', 'dong': '송도동', 'zone': 'songdo', 'reg_type': 'free', 'reg_label': '수도권 비규제', 'regulated': False, 'toheo': False, 'metro': True, 'lat': 37.39268, 'lng': 126.64638, 'year': 2010, 'units': 480, 'station': '센트럴파크역 7분', 'p84': 70000, 'p59': 56000, 'p114': 85000, 'p150': 105000, 'a150': '전용 138㎡', 'jeonse_ratio': 52, 'trade_date': '2026.11', 'note': '전용 138㎡ 중심 · 실거래 평균 8.0억(평균 138㎡) 기준 환산', 'src': '환산'},
    {'id': 'songdo-poongrim2', 'name': '송도 풍림 아이원 2단지', 'region': '인천', 'district': '연수구', 'dong': '송도동', 'zone': 'songdo', 'reg_type': 'free', 'reg_label': '수도권 비규제', 'regulated': False, 'toheo': False, 'metro': True, 'lat': 37.39283, 'lng': 126.65183, 'year': 2005, 'units': 700, 'station': '국제업무지구역 12분', 'p84': 58300, 'p59': 46600, 'p114': 71000, 'p150': None, 'jeonse_ratio': 62, 'trade_date': '2026.11', 'note': '전용 85㎡ 중심 · 실거래 평균 5.9억(평균 85㎡) 기준 환산', 'src': '환산'},
    {'id': 'songdo-ipark', 'name': '아이파크 송도', 'region': '인천', 'district': '연수구', 'dong': '송도동', 'zone': 'songdo', 'reg_type': 'free', 'reg_label': '수도권 비규제', 'regulated': False, 'toheo': False, 'metro': True, 'lat': 37.38663, 'lng': 126.65943, 'year': 2005, 'units': 616, 'station': '캠퍼스타운역 6분', 'p84': 59700, 'p59': 47800, 'p114': 73000, 'p150': None, 'jeonse_ratio': 60, 'trade_date': '2026.11', 'note': '전용 107㎡ 중심 · 실거래 평균 7.6억(평균 107㎡) 기준 환산', 'src': '환산'},
    {'id': 'songdo-centralcity', 'name': '송도 더샵 센트럴시티', 'region': '인천', 'district': '연수구', 'dong': '송도동', 'zone': 'songdo', 'reg_type': 'free', 'reg_label': '수도권 비규제', 'regulated': False, 'toheo': False, 'metro': True, 'lat': 37.37376, 'lng': 126.65104, 'year': 2018, 'units': 2610, 'station': '국제업무지구역 6분', 'p84': 93000, 'p59': 71500, 'p114': 107000, 'p150': None, 'jeonse_ratio': 62, 'trade_date': '2026.11', 'note': '전용 59.97㎡ 2026.11 7.15억 · 84.97㎡ 9.3억(2026.09) · 101㎡ 10.7억 · 2,610세대', 'src': '실거래'},
    {'id': 'songdo-verdium-first', 'name': '베르디움 더퍼스트', 'region': '인천', 'district': '연수구', 'dong': '송도동', 'zone': 'songdo', 'reg_type': 'free', 'reg_label': '수도권 비규제', 'regulated': False, 'toheo': False, 'metro': True, 'lat': 37.3693, 'lng': 126.65663, 'year': 2017, 'units': 1834, 'station': '송도역 8분', 'p84': 74200, 'p59': 59400, 'p114': None, 'p150': None, 'alias': '송도 호반베르디움 1차', 'jeonse_ratio': 60, 'trade_date': '2026.11', 'note': '전용 77㎡ 중심 · 실거래 평균 6.8억(평균 77㎡) 기준 환산', 'src': '환산'},
    {'id': 'songdo-oceanpark-verdium', 'name': '송도 오션파크 베르디움', 'region': '인천', 'district': '연수구', 'dong': '송도동', 'zone': 'songdo', 'reg_type': 'free', 'reg_label': '수도권 비규제', 'regulated': False, 'toheo': False, 'metro': True, 'lat': 37.41396, 'lng': 126.61692, 'year': 2020, 'units': 1530, 'station': '랜드마크시티 인접', 'p84': 63500, 'p59': 50800, 'p114': None, 'p150': None, 'alias': '송도 호반베르디움 3차', 'jeonse_ratio': 58, 'trade_date': '2026.11', 'note': '전용 82㎡ 중심 · 실거래 평균 6.2억(평균 82㎡) 기준 환산', 'src': '환산'},
    {'id': 'songdo-globalpark-verdium', 'name': '송도 글로벌파크 베르디움', 'region': '인천', 'district': '연수구', 'dong': '송도동', 'zone': 'songdo', 'reg_type': 'free', 'reg_label': '수도권 비규제', 'regulated': False, 'toheo': False, 'metro': True, 'lat': 37.37551, 'lng': 126.65631, 'year': 2017, 'units': 1153, 'station': '글로벌캠퍼스 인접', 'p84': 86000, 'p59': 68000, 'p114': None, 'p150': None, 'alias': '송도 호반베르디움 2차', 'jeonse_ratio': 57, 'trade_date': '2026.11', 'note': '전용 73㎡ 중심 · 실거래 평균 7.7억(평균 73㎡) · 84㎡ 8.6억선 환산', 'src': '환산'},
    {'id': 'songdo-xi-crystal-ocean', 'name': '송도 자이 크리스탈오션', 'region': '인천', 'district': '연수구', 'dong': '송도동', 'zone': 'songdo', 'reg_type': 'free', 'reg_label': '수도권 비규제', 'regulated': False, 'toheo': False, 'metro': True, 'lat': 37.38786, 'lng': 126.61243, 'year': 2024, 'units': 1503, 'station': '랜드마크시티역 10분', 'p84': 107000, 'p59': 85600, 'p114': 123000, 'p150': 147000, 'est': ["p59"], 'jeonse_ratio': 45, 'trade_date': '2026.11', 'note': '전용 84.97㎡ 2026.10 10.69억(6개월 10.7~11.2억) · 110.92㎡ 12.3억 · 132.93㎡ 14.69억(2025)', 'src': '실거래', 'a114': '전용 110.9㎡', 'a150': '전용 132.9㎡', 'pent': True},
    {'id': 'songdo-xi-thestar', 'name': '송도 자이 더스타', 'region': '인천', 'district': '연수구', 'dong': '송도동', 'zone': 'songdo', 'reg_type': 'free', 'reg_label': '수도권 비규제', 'regulated': False, 'toheo': False, 'metro': True, 'lat': 37.38337, 'lng': 126.61494, 'year': 2024, 'units': 1533, 'station': '송도역 5분', 'p84': 104000, 'p59': 83000, 'p114': 120000, 'p150': None, 'jeonse_ratio': 47, 'trade_date': '2026.11', 'note': '전용 88㎡ 중심 · 실거래 평균 10.4억(평균 88㎡) 기준 환산', 'src': '환산'},
    {'id': 'songdo-hillstate-thesky', 'name': '힐스테이트 송도 더스카이', 'region': '인천', 'district': '연수구', 'dong': '송도동', 'zone': 'songdo', 'reg_type': 'free', 'reg_label': '수도권 비규제', 'regulated': False, 'toheo': False, 'metro': True, 'lat': 37.40128, 'lng': 126.62832, 'year': 2024, 'units': 1205, 'station': '센트럴파크역 8분', 'p84': 119000, 'p59': 95000, 'p114': 138000, 'p150': None, 'jeonse_ratio': 42, 'trade_date': '2026.11', 'note': '전용 97㎡ 중심 · 실거래 평균 13.8억(평균 97㎡) 기준 환산 · 송도 최고가 신축', 'src': '환산'},
    {'id': 'songdo-thesharp-arcbay', 'name': '더샵 송도 아크베이', 'region': '인천', 'district': '연수구', 'dong': '송도동', 'zone': 'songdo', 'reg_type': 'free', 'reg_label': '수도권 비규제', 'regulated': False, 'toheo': False, 'metro': True, 'lat': 37.39825, 'lng': 126.6291, 'year': 2025, 'units': 775, 'station': '센트럴파크역 9분', 'p84': 118000, 'p59': 94400, 'p114': 142000, 'p150': None, 'est': ['p59', 'p114'], 'jeonse_ratio': 44, 'trade_date': '2026.11', 'note': '전용 84㎡ 2026.11.25 11.8억 · 2025년 준공 775세대', 'src': '실거래'},
    {'id': 'songdo-dietre-signature', 'name': '디에트르 송도 시그니처뷰', 'region': '인천', 'district': '연수구', 'dong': '송도동', 'zone': 'songdo', 'reg_type': 'free', 'reg_label': '수도권 비규제', 'regulated': False, 'toheo': False, 'metro': True, 'lat': 37.40367, 'lng': 126.62687, 'year': 2023, 'units': 581, 'station': '센트럴파크역 8분', 'p84': 115000, 'p59': 92000, 'p114': 137000, 'p150': None, 'jeonse_ratio': 45, 'trade_date': '2026.11', 'note': '전용 100㎡ 중심 · 실거래 평균 11.5억(평균 100㎡) · 84㎡ 11.5억선 환산', 'src': '환산'},
    {'id': 'songdo-marinabay', 'name': '더샵 송도 마리나베이', 'region': '인천', 'district': '연수구', 'dong': '송도동', 'zone': 'songdo', 'reg_type': 'free', 'reg_label': '수도권 비규제', 'regulated': False, 'toheo': False, 'metro': True, 'lat': 37.41194, 'lng': 126.61156, 'year': 2020, 'units': 3100, 'station': '랜드마크시티역 12분', 'p84': 68000, 'p59': 54000, 'p114': 122000, 'p150': None, 'est': ["p59"], 'jeonse_ratio': 59, 'trade_date': '2026.11', 'note': '전용 84.9㎡ 2026.11 중위 6.85억 · 124.98㎡ 12.2억(2025.09) · 3,100세대', 'src': '실거래', 'a114': '전용 125㎡'},
    {'id': 'songdo-epyeon', 'name': 'e편한세상 송도', 'region': '인천', 'district': '연수구', 'dong': '송도동', 'zone': 'songdo', 'reg_type': 'free', 'reg_label': '수도권 비규제', 'regulated': False, 'toheo': False, 'metro': True, 'lat': 37.40969, 'lng': 126.61684, 'year': 2018, 'units': 2708, 'station': '랜드마크시티역 8분', 'p84': 71700, 'p59': 57000, 'p114': None, 'p150': None, 'jeonse_ratio': 60, 'trade_date': '2026.11', 'note': '전용 75㎡ 중심 · 실거래 평균 6.4억(평균 75㎡) · 84㎡ 7.2억선 환산', 'src': '환산'},
    {'id': 'songdo-edufore', 'name': '송도 에듀포레 푸르지오', 'region': '인천', 'district': '연수구', 'dong': '송도동', 'zone': 'songdo', 'reg_type': 'free', 'reg_label': '수도권 비규제', 'regulated': False, 'toheo': False, 'metro': True, 'lat': 37.37275, 'lng': 126.65991, 'year': 2016, 'units': 1406, 'station': '인천대입구역 6분', 'p84': 80600, 'p59': 64500, 'p114': None, 'p150': None, 'jeonse_ratio': 55, 'trade_date': '2026.11', 'note': '전용 74㎡ 중심 · 실거래 평균 7.1억(평균 74㎡) · 84㎡ 8.1억선 환산', 'src': '환산'},
    {'id': 'songdo-skview', 'name': '송도 SK뷰', 'region': '인천', 'district': '연수구', 'dong': '송도동', 'zone': 'songdo', 'reg_type': 'free', 'reg_label': '수도권 비규제', 'regulated': False, 'toheo': False, 'metro': True, 'lat': 37.41355, 'lng': 126.6264, 'year': 2019, 'units': 2100, 'station': '랜드마크시티역 6분', 'p84': 73100, 'p59': 58500, 'p114': None, 'p150': None, 'alias': '송도SKVIEW', 'jeonse_ratio': 58, 'trade_date': '2026.11', 'note': '전용 85㎡ 중심 · 실거래 평균 7.4억(평균 85㎡) 기준 환산', 'src': '환산'},
    {'id': 'songdo-globalcampus-prugio', 'name': '글로벌캠퍼스 푸르지오', 'region': '인천', 'district': '연수구', 'dong': '송도동', 'zone': 'songdo', 'reg_type': 'free', 'reg_label': '수도권 비규제', 'regulated': False, 'toheo': False, 'metro': True, 'lat': 37.37673, 'lng': 126.65376, 'year': 2013, 'units': 980, 'station': '글로벌캠퍼스 인접', 'p84': 67200, 'p59': 53800, 'p114': 88000, 'p150': None, 'jeonse_ratio': 60, 'trade_date': '2026.11', 'note': '전용 110㎡ 중심 · 실거래 평균 8.8억(평균 110㎡) 기준 환산', 'src': '환산'},
    {'id': 'songdo-lotte-campus', 'name': '롯데캐슬 캠퍼스타운', 'region': '인천', 'district': '연수구', 'dong': '송도동', 'zone': 'songdo', 'reg_type': 'free', 'reg_label': '수도권 비규제', 'regulated': False, 'toheo': False, 'metro': True, 'lat': 37.39118, 'lng': 126.64509, 'year': 2016, 'units': 1230, 'station': '캠퍼스타운역 3분', 'p84': 78800, 'p59': 63000, 'p114': None, 'p150': None, 'jeonse_ratio': 56, 'trade_date': '2026.11', 'note': '전용 80㎡ 중심 · 실거래 평균 7.5억(평균 80㎡) · 84㎡ 7.9억선 환산', 'src': '환산'},
    {'id': 'songdo-hillstate-lake2', 'name': '힐스테이트 레이크 송도 2차', 'region': '인천', 'district': '연수구', 'dong': '송도동', 'zone': 'songdo', 'reg_type': 'free', 'reg_label': '수도권 비규제', 'regulated': False, 'toheo': False, 'metro': True, 'lat': 37.3965, 'lng': 126.6203, 'year': 2020, 'units': 889, 'station': '캠퍼스타운역 9분', 'p84': 72400, 'p59': 57900, 'p114': None, 'p150': None, 'jeonse_ratio': 58, 'trade_date': '2026.11', 'note': '전용 86㎡ 중심 · 실거래 평균 7.4억(평균 86㎡) 기준 환산', 'src': '환산'},
    {'id': 'songdo-firstpark', 'name': '송도 더샵 퍼스트파크', 'region': '인천', 'district': '연수구', 'dong': '송도동', 'zone': 'songdo', 'reg_type': 'free', 'reg_label': '수도권 비규제', 'regulated': False, 'toheo': False, 'metro': True, 'lat': 37.38727, 'lng': 126.63363, 'year': 2017, 'units': 1728, 'station': '센트럴파크역 5분', 'p84': 122000, 'p59': 88800, 'p114': 140000, 'p150': None, 'jeonse_ratio': 42, 'trade_date': '2026.11', 'note': '전용 84.9㎡ 2026.11 12.2억(6개월 중위 12.2억) · 100㎡ 13.95억 · 110㎡ 14.5억', 'src': '실거래', 'a114': '전용 108~110㎡'},
    {'id': 'songdo-primeview20', 'name': '더샵 송도 프라임뷰 20BL', 'region': '인천', 'district': '연수구', 'dong': '송도동', 'zone': 'songdo', 'reg_type': 'free', 'reg_label': '수도권 비규제', 'regulated': False, 'toheo': False, 'metro': True, 'lat': 37.38393, 'lng': 126.62674, 'year': 2022, 'units': 662, 'station': '캠퍼스타운역 6분', 'p84': 93100, 'p59': 74500, 'p114': 113000, 'p150': None, 'jeonse_ratio': 52, 'trade_date': '2026.11', 'note': '전용 92㎡ 중심 · 실거래 평균 10.2억(평균 92㎡) · 84㎡ 9.3억선 환산', 'src': '환산'},
    {'id': 'songdo-greenwalk1', 'name': '송도 더샵 그린워크 1차', 'region': '인천', 'district': '연수구', 'dong': '송도동', 'zone': 'songdo', 'reg_type': 'free', 'reg_label': '수도권 비규제', 'regulated': False, 'toheo': False, 'metro': True, 'lat': 37.40177, 'lng': 126.64051, 'year': 2014, 'units': 990, 'station': '센트럴파크역 8분', 'p84': 76000, 'p59': 60700, 'p114': None, 'p150': None, 'jeonse_ratio': 58, 'trade_date': '2026.11', 'note': '전용 79㎡ 중심 · 실거래 평균 7.6억(평균 79㎡) · 84㎡ 8.1억선 환산', 'src': '환산'},
    {'id': 'songdo-greenwalk3', 'name': '송도 더샵 그린워크 3차', 'region': '인천', 'district': '연수구', 'dong': '송도동', 'zone': 'songdo', 'reg_type': 'free', 'reg_label': '수도권 비규제', 'regulated': False, 'toheo': False, 'metro': True, 'lat': 37.39851, 'lng': 126.63828, 'year': 2015, 'units': 1100, 'station': '센트럴파크역 7분', 'p84': 80400, 'p59': 64300, 'p114': 98000, 'p150': None, 'jeonse_ratio': 55, 'trade_date': '2026.11', 'note': '전용 94㎡ 중심 · 실거래 평균 9.0억(평균 94㎡) 기준 환산', 'src': '환산'},
    {'id': 'songdo-greensquare', 'name': '더샵 그린스퀘어', 'region': '인천', 'district': '연수구', 'dong': '송도동', 'zone': 'songdo', 'reg_type': 'free', 'reg_label': '수도권 비규제', 'regulated': False, 'toheo': False, 'metro': True, 'lat': 37.37377, 'lng': 126.65398, 'year': 2014, 'units': 780, 'station': '인천대입구역 9분', 'p84': 74900, 'p59': 60000, 'p114': 93000, 'p150': None, 'jeonse_ratio': 57, 'trade_date': '2026.11', 'note': '전용 92㎡ 중심 · 실거래 평균 8.2억(평균 92㎡) 기준 환산', 'src': '환산'},
    {'id': 'songdo-castle-haemoro', 'name': '송도 캐슬&해모로', 'region': '인천', 'district': '연수구', 'dong': '송도동', 'zone': 'songdo', 'reg_type': 'free', 'reg_label': '수도권 비규제', 'regulated': False, 'toheo': False, 'metro': True, 'lat': 37.38838, 'lng': 126.66244, 'year': 2013, 'units': 1439, 'station': '캠퍼스타운역 10분', 'p84': 59600, 'p59': 47700, 'p114': 72000, 'p150': None, 'jeonse_ratio': 60, 'trade_date': '2026.11', 'note': '전용 93㎡ 중심 · 실거래 평균 6.6억(평균 93㎡) 기준 환산', 'src': '환산'},
    {'id': 'songdo-haemoro-worldview', 'name': '해모로 월드뷰', 'region': '인천', 'district': '연수구', 'dong': '송도동', 'zone': 'songdo', 'reg_type': 'free', 'reg_label': '수도권 비규제', 'regulated': False, 'toheo': False, 'metro': True, 'lat': 37.38413, 'lng': 126.66324, 'year': 2012, 'units': 520, 'station': '캠퍼스타운역 11분', 'p84': 68600, 'p59': 54900, 'p114': 83700, 'p150': None, 'jeonse_ratio': 59, 'trade_date': '2026.11', 'note': '전용 93㎡ 중심 · 실거래 평균 7.6억(평균 93㎡) 기준 환산', 'src': '환산'},
    {"id": "incheon-songdo", "name": "송도더샵파크애비뉴", "region": "인천", "district": "연수구", "dong": "송도동", "zone": "songdo", "reg_type": "free", "reg_label": "수도권 비규제", "regulated": False, "toheo": False, "metro": True, "lat": 37.3852, "lng": 126.63667, "year": 2018, "units": 668, "station": "인천대입구역 5분", "p84": 126000, "p59": 100800, "p114": 160000, "p150": None, "jeonse_ratio": 52, "trade_date": "2026.11", "note": "전용 84㎡ 12.6억선(최근 6개월 평균 11.1억·평균 74㎡) · 101㎡ 16억선 환산", "src": "환산", "a114": "전용 101㎡"},

    {'id': 'songdo-landmark-central', 'name': '랜드마크시티 센트럴 더샵', 'region': '인천', 'district': '연수구', 'dong': '송도동', 'zone': 'songdo', 'reg_type': 'free', 'reg_label': '수도권 비규제', 'regulated': False, 'toheo': False, 'metro': True, 'lat': 37.41552, 'lng': 126.61942, 'year': 2020, 'units': 2230, 'station': '송도달빛축제공원역 12분', 'p84': 65000, 'p59': None, 'p114': 70500, 'p150': None, 'alias': '랜드마크시티센트럴더샵', 'jeonse_ratio': 60, 'trade_date': '2026.12', 'note': '전용 84.999㎡ 2026.12.01 6.57억(1년 중위 6.35억·5.7~7.0억) · 95.85㎡ 7.05억 · 49층 8개 동', 'a114': '전용 95.9㎡', 'src': '실거래'},
    {'id': 'songdo-wellcounty2', 'name': '송도 웰카운티 2단지', 'region': '인천', 'district': '연수구', 'dong': '송도동', 'zone': 'songdo', 'reg_type': 'free', 'reg_label': '수도권 비규제', 'regulated': False, 'toheo': False, 'metro': True, 'lat': 37.37920, 'lng': 126.65049, 'year': 2007, 'units': 798, 'station': '지식정보단지역 8분', 'p84': 70000, 'p59': None, 'p114': 76000, 'p150': 88000, 'jeonse_ratio': 62, 'trade_date': '2026.11', 'note': '전용 84.97㎡ 2026.10 7.0억 · 101㎡ 7.6억(2026.03) · 134㎡ 8.35억(2026.10) · 149㎡ 8.8억(2026.11)', 'a114': '전용 101㎡', 'a150': '전용 149㎡', 'src': '실거래'},
    {'id': 'songdo-wellcounty3', 'name': '송도 웰카운티 3단지', 'region': '인천', 'district': '연수구', 'dong': '송도동', 'zone': 'songdo', 'reg_type': 'free', 'reg_label': '수도권 비규제', 'regulated': False, 'toheo': False, 'metro': True, 'lat': 37.38120, 'lng': 126.64714, 'year': 2010, 'units': 515, 'station': '지식정보단지역 7분', 'p84': 72900, 'p59': 58300, 'p114': 89100, 'p150': None, 'jeonse_ratio': 58, 'trade_date': '2026.11', 'note': '전용 91㎡ 중심 · 실거래 평균 7.9억(평균 91㎡) 기준 환산', 'src': '환산'},
    {'id': 'songdo-greenwalk2', 'name': '송도 더샵 그린워크 2차', 'region': '인천', 'district': '연수구', 'dong': '송도동', 'zone': 'songdo', 'reg_type': 'free', 'reg_label': '수도권 비규제', 'regulated': False, 'toheo': False, 'metro': True, 'lat': 37.40235, 'lng': 126.64199, 'year': 2014, 'units': 665, 'station': '센트럴파크역 7분', 'p84': 76400, 'p59': 61100, 'p114': None, 'p150': None, 'jeonse_ratio': 58, 'trade_date': '2026.11', 'note': '전용 89㎡ 중심 · 실거래 평균 8.1억(평균 89㎡) · 84㎡ 7.6억선 환산', 'src': '환산'},
    {'id': 'songdo-skview-central', 'name': '송도 SK뷰 센트럴', 'region': '인천', 'district': '연수구', 'dong': '송도동', 'zone': 'songdo', 'reg_type': 'free', 'reg_label': '수도권 비규제', 'regulated': False, 'toheo': False, 'metro': True, 'lat': 37.38186, 'lng': 126.63929, 'year': 2020, 'units': 299, 'station': '국제업무지구역 9분', 'p84': 78100, 'p59': 62500, 'p114': None, 'p150': None, 'jeonse_ratio': 57, 'trade_date': '2026.11', 'note': '전용 85㎡ 중심 · 실거래 평균 7.9억(평균 85㎡) 기준 환산', 'src': '환산'},
    # 광역시 · 강원 · 제주 (전부 비규제 · 2단계 스트레스 DSR 유예)
    {"id": "ulsan-munsu", "name": "문수로아르티스", "region": "울산", "district": "남구", "dong": "신정동", "zone": "local", "reg_type": "free", "reg_label": "지방 비규제", "regulated": False, "toheo": False, "metro": False, "lat": 35.5345, "lng": 129.3025, "year": 2022, "units": 420, "station": "공업탑 인접", "p84": 136000, "p59": 98000, "jeonse_ratio": 54, "trade_date": "2026.05", "note": "전용 84㎡ 실거래 13.6억 (울산 1위)"},
    {"id": "gwangju-bongseon", "name": "봉선3차한국아델리움", "region": "광주", "district": "남구", "dong": "봉선동", "zone": "local", "reg_type": "free", "reg_label": "지방 비규제", "regulated": False, "toheo": False, "metro": False, "lat": 35.1268, "lng": 126.9125, "year": 2017, "units": 482, "station": "남구청 인접", "p84": 123000, "p59": 89000, "jeonse_ratio": 58, "trade_date": "2026.06", "note": "전용 84㎡ 광주 대표 실거래 12.3억"},
    {"id": "chuncheon-central", "name": "춘천 센트럴타워 푸르지오", "region": "강원", "district": "춘천시", "dong": "온의동", "zone": "gangwon_jeju", "reg_type": "free", "reg_label": "지방 비규제", "regulated": False, "toheo": False, "metro": False, "lat": 37.8686, "lng": 127.7176, "year": 2022, "units": 1175, "station": "남춘천역 5분", "p84": 68000, "p59": 51000, "jeonse_ratio": 67, "trade_date": "2026.10", "note": "강원권 대표 대단지"},
    {"id": "jeju-nohyeong", "name": "노형 해모로루엔", "region": "제주", "district": "제주시", "dong": "노형동", "zone": "gangwon_jeju", "reg_type": "free", "reg_label": "지방 비규제", "regulated": False, "toheo": False, "metro": False, "lat": 33.4858, "lng": 126.4754, "year": 2020, "units": 418, "station": "노형오거리 인접", "p84": 64000, "p59": 49000, "jeonse_ratio": 65, "trade_date": "2026.10", "note": "제주권 대표 단지"},
]


# ── 전국 분양·청약 예정 (2026년 12월 ~ 2027년 상반기) ──────────────
# 청약홈 입주자모집공고·지자체 고시·언론 보도로 확인한 실제 단지다.
# price 는 대표 주택형(보통 전용 84㎡) 공급금액 최고가, 단위 만원.
# price_kind: '공고' = 입주자모집공고 공급금액, '예상' = 공고 전 추정(price_note 에 근거).
# pay: 계약금·중도금·잔금 비율(%). 공고에 납부비율이 없으면 일반 관행 10·60·30.
PRESALE_COMPLEXES = [
    {
        "id": "ps-banpo-124", "name": "디에이치 반포124", "region": "서울", "district": "서초구", "dong": "반포동", "zone": "gangnam",
        "reg_type": "toheo", "reg_label": "토허제·투기과열", "regulated": True, "toheo": True, "metro": True,
        "lat": 37.5045, "lng": 126.9976, "units": 5007, "general_units": 1801, "area": "전용 84㎡ 1,358세대",
        "price": 305000, "price_kind": "예상", "price_note": "3.3㎡당 9,000만원 초반 논의 · 84㎡ 30~31억 추산(보도). 12.4 분양가 재심의로 확정 전",
        "sale_start": None, "sale_label": "분양가 심의 중 · 12월~2027년 초", "award_label": "미정", "stage": "심의중",
        "move_in": "2032년 예정", "builder": "현대건설", "pay": {"contract": 20, "mid": 60, "balance": 20},
        "note": "반포주공1단지 1·2·4주구 재건축, 50개 동. 일반분양 1,801가구 중 84㎡가 1,358가구. 분양가상한제 적용.",
        "source": "청약홈·언론 보도 2026.11.30~12.01",
    },
    {
        "id": "ps-seocho-lotte", "name": "서초 롯데캐슬 아트팰리스", "region": "서울", "district": "서초구", "dong": "서초동", "zone": "gangnam",
        "reg_type": "toheo", "reg_label": "토허제·투기과열", "regulated": True, "toheo": True, "metro": True,
        "lat": 37.4823, "lng": 127.0177, "units": 835, "general_units": 146, "area": "전용 35~46㎡",
        "price": 117340, "price_kind": "공고", "price_note": "전용 46㎡ 최고 11억 7,340만원(35㎡ 8억 8,350만원부터)",
        "sale_start": "2026-12-14", "sale_label": "12.14 특별공급 · 12.15 1순위 · 12.17 2순위", "award_label": "12.23", "stage": "접수 예정",
        "move_in": "2027년 2월", "builder": "롯데건설", "pay": {"contract": 10, "mid": 60, "balance": 30},
        "note": "서초동 1448번지. 총 835가구 중 146가구 일반분양, 소형(35~46㎡) 위주. 분양가상한제 적용.",
        "source": "청약홈 입주자모집공고 2026.12.03",
    },
    {
        "id": "ps-bukseoul-hanulche", "name": "북서울 하늘채 시그니프", "region": "서울", "district": "강북구", "dong": "번동", "zone": "seoul_north",
        "reg_type": "free", "reg_label": "수도권 비규제", "regulated": False, "toheo": False, "metro": True,
        "lat": 37.6363, "lng": 127.0369, "units": 1242, "general_units": 658, "area": "전용 50·59·84㎡",
        "price": 130000, "price_kind": "예상", "price_note": "분양가 미공개. 강북구 84㎡ 실거래(미아 11.8억)와 신축 프리미엄을 감안한 추정",
        "sale_start": None, "sale_label": "2026년 12월 분양 예정(견본주택 12월 개관)", "award_label": "미정", "stage": "분양예정",
        "move_in": "미정", "builder": "코오롱글로벌", "pay": {"contract": 10, "mid": 60, "balance": 30},
        "note": "번동 1~5구역 가로주택정비사업. 13개 동 1,242세대 중 658세대 일반분양, 우이천 수변.",
        "source": "사업주체 안내·보도 2026.11.27~30",
    },
    {
        "id": "ps-byeongjeom", "name": "병점복합타운 주복1블록", "region": "경기", "district": "화성시 병점구", "dong": "병점동", "zone": "gyeonggi",
        "reg_type": "reg", "reg_label": "규제지역(26.7지정)", "regulated": True, "toheo": False, "metro": True,
        "lat": 37.2081, "lng": 127.0421, "units": 726, "general_units": 726, "area": "전용 84㎡",
        "price": 69218, "price_kind": "공고", "price_note": "84㎡ A타입 최고 6억 9,218만원(5억 89만원부터)",
        "sale_start": "2026-12-07", "sale_label": "12.7~12.10 접수(LH) · 당첨 12.23", "award_label": "12.23", "stage": "접수 예정",
        "move_in": "미정", "builder": "LH(공공분양)", "pay": {"contract": 10, "mid": 60, "balance": 30},
        "note": "병점복합타운 주복1블록 공공분양 726세대. 분양가상한제 적용, 주변 시세보다 낮은 편.",
        "source": "청약홈·LH청약플러스 2026.12",
    },
    {
        "id": "ps-yongin-dongil", "name": "용인반도체클러스터 동일하이빌 파크밸리 2단지", "region": "경기", "district": "용인시 처인구", "dong": "원삼면", "zone": "gyeonggi",
        "reg_type": "free", "reg_label": "수도권 비규제", "regulated": False, "toheo": False, "metro": True,
        "lat": 37.1666, "lng": 127.3132, "units": 661, "general_units": 661, "area": "전용 84㎡",
        "price": 56800, "price_kind": "공고", "price_note": "84㎡ A타입 최고 5억 6,800만원(4억 3,200만원부터)",
        "sale_start": "2026-12-07", "sale_label": "12.7~12.10 접수 · 당첨 12.16", "award_label": "12.16", "stage": "접수 예정",
        "move_in": "미정", "builder": "동일토건", "pay": {"contract": 10, "mid": 60, "balance": 30},
        "note": "용인 반도체 클러스터 D1-2블록 661세대. 분양가상한제 적용, 주변 시세보다 낮은 편.",
        "source": "청약홈 입주자모집공고 2026.12",
    },
    {
        "id": "ps-arcmer-dongtan", "name": "아크메르 동탄 99", "region": "경기", "district": "화성시 동탄구", "dong": "반송동", "zone": "gyeonggi",
        "reg_type": "reg", "reg_label": "규제지역(26.7지정)", "regulated": True, "toheo": False, "metro": True,
        "lat": 37.2065, "lng": 127.0728, "units": 371, "general_units": 371, "area": "전용 84㎡",
        "price": 171420, "price_kind": "공고", "price_note": "84㎡ 최고 17억 1,420만원. 사후분양 무순위(계약취소·잔여) 물량",
        "sale_start": "2026-12-07", "sale_label": "12.7 무순위 접수 · 당첨 12.10", "award_label": "12.10", "stage": "접수 예정",
        "move_in": "미정", "builder": "KB부동산신탁", "pay": {"contract": 10, "mid": 60, "balance": 30},
        "note": "동탄1 M1-2-2블록 사후분양 단지의 무순위 371세대. 분양가가 주변 시세보다 높은 편.",
        "source": "청약홈 입주자모집공고 2026.12",
    },
    {
        "id": "ps-guri-galmae", "name": "구리갈매역세권 우미린 더 시그니처", "region": "경기", "district": "구리시", "dong": "갈매동", "zone": "gyeonggi",
        "reg_type": "reg", "reg_label": "규제지역(26.7지정)", "regulated": True, "toheo": False, "metro": True,
        "lat": 37.6314, "lng": 127.1178, "units": 734, "general_units": 734, "area": "전용 59·84㎡",
        "price": 105000, "price_kind": "예상", "price_note": "분양가 미공개. 구리 84㎡ 실거래(인창 e편한세상 10.37억)와 갈매 신축 수준을 감안한 추정",
        "sale_start": None, "sale_label": "2026년 12월 분양 예정", "award_label": "미정", "stage": "분양예정",
        "move_in": "미정", "builder": "우미건설", "pay": {"contract": 10, "mid": 60, "balance": 30},
        "note": "갈매역세권 공공주택지구 734세대. 구리시는 2026.7 투기과열지구로 편입됐다.",
        "source": "사업주체·현장 공개자료 2026.12.01",
    },
    {
        "id": "ps-songdo-daegwang", "name": "송도 대광로제비앙 모아엘가", "region": "인천", "district": "연수구", "dong": "송도동", "zone": "gyeonggi",
        "reg_type": "free", "reg_label": "수도권 비규제", "regulated": False, "toheo": False, "metro": True,
        "lat": 37.3911, "lng": 126.6521, "units": 592, "general_units": 592, "area": "전용 84㎡",
        "price": 89000, "price_kind": "공고", "price_note": "84㎡ A타입 8억 9,000만원(주변 시세보다 높은 편)",
        "sale_start": "2026-12-07", "sale_label": "12.7~12.9 접수 · 당첨 12.15", "award_label": "12.15", "stage": "접수 예정",
        "move_in": "미정", "builder": "대광건영·모아건설", "pay": {"contract": 10, "mid": 60, "balance": 30},
        "note": "송도 592세대. 분양가상한제 미적용 민영주택.",
        "source": "청약홈 입주자모집공고 2026.12",
    },
    {
        "id": "ps-sejong-l6", "name": "세종스마트시티 엘 수자인 L6블록", "region": "세종", "district": "세종시", "dong": "나성동", "zone": "local",
        "reg_type": "free", "reg_label": "지방 비규제", "regulated": False, "toheo": False, "metro": False,
        "lat": 36.4891, "lng": 127.2640, "units": 818, "general_units": 818, "area": "전용 84㎡",
        "price": 68060, "price_kind": "공고", "price_note": "84㎡ 최고 6억 8,060만원. L6·L7·L8·L11블록 합계 2,191세대",
        "sale_start": "2026-12-07", "sale_label": "12.7 특별공급 · 12.8 1순위 · 당첨 12.16", "award_label": "12.16", "stage": "접수 예정",
        "move_in": "미정", "builder": "비에스한양", "pay": {"contract": 10, "mid": 60, "balance": 30},
        "note": "행정중심복합도시 5-1생활권 L6블록(꽃나루마을 16단지). 분양가상한제 적용.",
        "source": "청약홈 입주자모집공고 2026.12",
    },
    {
        "id": "ps-ilgwang-thes", "name": "일광 THE S", "region": "부산", "district": "기장군", "dong": "일광읍", "zone": "local",
        "reg_type": "free", "reg_label": "지방 비규제", "regulated": False, "toheo": False, "metro": False,
        "lat": 35.2753, "lng": 129.2416, "units": 1968, "general_units": 1443, "area": "전용 84㎡ 656세대",
        "price": 97000, "price_kind": "공고", "price_note": "84㎡ 8억 5,500만~9억 7,000만원(층별). 103㎡ 11.4억~12.9억",
        "sale_start": "2026-12-07", "sale_label": "12.7 특별공급 · 12.8 1순위 · 12.9 2순위", "award_label": "12.15", "stage": "접수 예정",
        "move_in": "2029년 7월", "builder": "동일스위트", "pay": {"contract": 5, "mid": 60, "balance": 35},
        "note": "기장군 일광읍 이천리 345-1, 지하 2층~지상 48층 8개 동 1,968세대. 일반공급 1,443세대. 비규제 민간택지, 전매제한 6개월.",
        "source": "청약홈 입주자모집공고 2026.11.27",
    },
    {
        "id": "ps-busan-myeongji", "name": "부산명지 A-5BL 공동주택", "region": "부산", "district": "강서구", "dong": "명지동", "zone": "local",
        "reg_type": "free", "reg_label": "지방 비규제", "regulated": False, "toheo": False, "metro": False,
        "lat": 35.1070, "lng": 128.9139, "units": 1305, "general_units": 1305, "area": "전용 59·84㎡",
        "price": 78000, "price_kind": "예상", "price_note": "분양가 미공개. 명지국제신도시 신축 84㎡ 시세를 감안한 추정",
        "sale_start": None, "sale_label": "2026년 12월 분양 예정", "award_label": "미정", "stage": "분양예정",
        "move_in": "미정", "builder": "미정", "pay": {"contract": 10, "mid": 60, "balance": 30},
        "note": "명지국제신도시 A-5BL 1,305세대.",
        "source": "현장 공개자료 2026.12.01",
    },
    {
        "id": "ps-daegu-d1", "name": "대광로제비앙 D1 공동주택", "region": "대구", "district": "북구", "dong": "", "zone": "local",
        "reg_type": "free", "reg_label": "지방 비규제", "regulated": False, "toheo": False, "metro": False,
        "lat": 35.8857, "lng": 128.5828, "units": 1077, "general_units": 1077, "area": "전용 59·84㎡",
        "price": 60000, "price_kind": "예상", "price_note": "분양가 미공개. 대구 북구 84㎡ 시세(5억대)를 감안한 추정",
        "sale_start": None, "sale_label": "2026년 12월 분양 예정", "award_label": "미정", "stage": "분양예정",
        "move_in": "미정", "builder": "대광건영", "pay": {"contract": 10, "mid": 60, "balance": 30},
        "note": "대구 북구 12개 동 1,077세대.",
        "source": "현장 공개자료 2026.12.01",
    },
    {
        "id": "ps-daejeon-trisen", "name": "트리센 자이 더샵 힐스테이트", "region": "대전", "district": "서구", "dong": "변동", "zone": "local",
        "reg_type": "free", "reg_label": "지방 비규제", "regulated": False, "toheo": False, "metro": False,
        "lat": 36.3258, "lng": 127.3868, "units": 3404, "general_units": 2334, "area": "전용 49~101㎡",
        "price": 52436, "price_kind": "예상", "price_note": "보도 예상 3.3㎡당 2,060만원 기준 84㎡ 약 5억 2,436만원. 공고 전 추정",
        "sale_start": None, "sale_label": "2027년 2월 일반분양 오픈 예정", "award_label": "미정", "stage": "분양예정",
        "move_in": "2030년 목표", "builder": "GS건설·현대건설·포스코이앤씨", "pay": {"contract": 10, "mid": 60, "balance": 30},
        "note": "도마·변동3구역 재개발, 지하 2층~지상 38층 22개 동 3,404세대(분양 3,167·임대 237). 일반분양 2,334세대.",
        "source": "사업주체 공식 안내·보도 2026.11.29",
    },
    {
        "id": "ps-gwangju-adellium", "name": "무등산 한국아델리움 더힐", "region": "광주", "district": "동구", "dong": "산수동", "zone": "local",
        "reg_type": "free", "reg_label": "지방 비규제", "regulated": False, "toheo": False, "metro": False,
        "lat": 35.1569, "lng": 126.9354, "units": 454, "general_units": 103, "area": "전용 59·84㎡",
        "price": 65000, "price_kind": "예상", "price_note": "분양가 미공개. 광주 동구 신축 84㎡ 시세를 감안한 추정",
        "sale_start": None, "sale_label": "2026년 12월 분양 진행", "award_label": "미정", "stage": "분양중",
        "move_in": "미정", "builder": "한국건설", "pay": {"contract": 10, "mid": 60, "balance": 30},
        "note": "광주 동구 454세대 중 일반분양 103세대.",
        "source": "현장 공개자료 2026.12.04",
    },
    {
        "id": "ps-ulsan-park", "name": "울산 더파크 비스타동원", "region": "울산", "district": "북구", "dong": "", "zone": "local",
        "reg_type": "free", "reg_label": "지방 비규제", "regulated": False, "toheo": False, "metro": False,
        "lat": 35.5827, "lng": 129.3611, "units": 998, "general_units": 998, "area": "전용 59·84㎡",
        "price": 70000, "price_kind": "예상", "price_note": "분양가 미공개. 울산 북구 84㎡ 시세를 감안한 추정",
        "sale_start": None, "sale_label": "2026년 12월 분양 예정", "award_label": "미정", "stage": "분양예정",
        "move_in": "미정", "builder": "동원건설산업", "pay": {"contract": 10, "mid": 60, "balance": 30},
        "note": "울산 북구 998세대.",
        "source": "현장 공개자료 2026.12.01",
    },
    {
        "id": "ps-commoners-jongam", "name": "커먼즈종암", "region": "서울", "district": "성북구", "dong": "종암동", "zone": "seoul_mid",
        "reg_type": "free", "reg_label": "수도권 비규제", "regulated": False, "toheo": False, "metro": True,
        "lat": 37.5990, "lng": 127.0352, "units": 130, "general_units": 100, "area": "전용 59·84㎡",
        "price": 145000, "price_kind": "예상", "price_note": "분양가 미공개. 성북구 84㎡ 실거래(길음 13.5억)를 감안한 추정",
        "sale_start": None, "sale_label": "2027년 상반기(5월 추정)", "award_label": "미정", "stage": "분양예정",
        "move_in": "미정", "builder": "미정", "pay": {"contract": 10, "mid": 60, "balance": 30},
        "note": "종암동 개운산마을 가로주택정비사업, 지하 3층~지상 20층 130가구 중 100세대 일반분양.",
        "source": "정비사업 공개자료 2026.11.12",
    },
]

PRESALE_IDS = {c["id"] for c in PRESALE_COMPLEXES}


for _p in PRESALE_COMPLEXES:
    _p.setdefault("pay", {"contract": 10, "mid": 60, "balance": 30})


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


# ── v6: 단지별 최고가 대비 · 3개월 거래량 (국토부 실거래 신고 정리 스냅샷, scripts/build_complex_stats.py) ──
STATS_PATH = os.path.join(BASE_DIR, "static", "complex_stats.json")


def load_complex_stats():
    try:
        with open(STATS_PATH, encoding="utf-8") as fp:
            data = json.load(fp)
    except Exception:
        return {}, {}
    items = data.get("items") or {}
    meta = {k: data.get(k) for k in ("as_of", "source", "source_url", "built_at", "note")}
    return items, meta


COMPLEX_STATS, STATS_META = load_complex_stats()
for _c in COMPLEXES:
    _stat = COMPLEX_STATS.get(_c["id"])
    if _stat and _stat.get("ratio"):
        _c["m"] = {
            "ratio": _stat.get("ratio"),
            "peak": _stat.get("peak"),
            "peak_month": _stat.get("peak_month"),
            "now": _stat.get("now"),
            "now_month": _stat.get("now_month"),
            "vol3m": _stat.get("vol3m"),
            "type": _stat.get("type"),
            "danji": _stat.get("danji"),
            "as_of": _stat.get("as_of"),
        }


# ── v6: 오늘의 실거래 피드 (아파트미 일별 현황 → 1시간 캐시 · 실패 시 저장 스냅샷) ──
import time  # noqa: E402

import apt2_feed  # noqa: E402

DAILY_TTL = 3600
_daily_lock = threading.Lock()
_daily_state = {}   # code -> {"area": {...}, "fetched_at": ts, "live": bool}
_daily_busy = set()


def _seed_daily_snapshot():
    snap = apt2_feed.load_snapshot()
    for code, area in (snap.get("areas") or {}).items():
        _daily_state[code] = {"area": area, "fetched_at": 0.0, "live": False}


_seed_daily_snapshot()


def _refresh_daily(code: str) -> None:
    if os.environ.get("HOMEFIT_OFFLINE"):
        return
    with _daily_lock:
        if code in _daily_busy:
            return
        _daily_busy.add(code)

    def work():
        try:
            parsed = apt2_feed.parse_daily(apt2_feed.fetch_daily(code), code)
            if not parsed.get("rows"):
                return
            meta = apt2_feed.AREA_BY_CODE.get(code, {})
            area = {
                "code": code,
                "label": meta.get("label", code),
                "date": parsed.get("date"),
                "total": parsed.get("total"),
                "summary": apt2_feed.summarize(parsed),
                "districts": parsed.get("districts") or [],
                "rows": parsed["rows"],
            }
            with _daily_lock:
                _daily_state[code] = {"area": area, "fetched_at": time.time(), "live": True}
        except Exception:  # 수집 실패 · 일시 차단 → 기존 스냅샷 유지
            pass
        finally:
            with _daily_lock:
                _daily_busy.discard(code)

    threading.Thread(target=work, daemon=True).start()


def _daily_row_payload(area: dict) -> list:
    keep = ("id", "code", "area", "gu", "dong", "where", "name", "price", "delta", "sin", "ratio",
            "vol3m", "type_peak", "pyeong_peak", "jeonse", "area_m2", "pyeong", "floor",
            "deal", "contract", "built", "age", "units", "far", "bcr", "elementary",
            "walk_min", "distance_m", "mid_district")
    return [{k: r.get(k) for k in keep} for r in area.get("rows") or []]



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
            if abs_cap < dsr_loan and (p >= cash_man + abs_cap - 5 or p >= max_p - 5):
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

def presale_plan(
    price_man: float,
    income_man: float,
    cash_man: float,
    existing_debt_man: float,
    buyer_type: str,
    rate_type: str,
    base_rate_pct: float,
    years: int,
    is_metro: bool,
    is_regulated: bool,
    contract_rate: float,
    mid_rate: float = 0.60,
) -> dict:
    """분양 계약금·중도금·입주 잔금 자금계획. 단위 만원.

    - 계약금은 자기자금(분양가의 5~20%).
    - 중도금은 집단대출(분양가의 60% 한도, 이자후불제) 전제로 계산하고
      개인별 신용·보증 심사로 한도가 줄 수 있음을 함께 표기한다.
    - 잔금·취득세는 입주 시 주담대(DSR 40% · LTV · 상한)로 조달한다.
    """
    if is_metro or is_regulated:
        stress_base = 3.0
        ratio = {"periodic5": 0.4, "mixed5": 0.8, "variable": 1.0}.get(rate_type, 0.4)
    else:
        stress_base = 0.75
        ratio = {"periodic5": 0.3, "mixed5": 0.6, "variable": 1.0}.get(rate_type, 0.3)
    dsr_rate = base_rate_pct + stress_base * ratio

    if buyer_type == "newborn":
        ltv = 0.70 if (is_metro or is_regulated) else 0.80
        annual_limit = max(0.0, income_man * 0.60 - existing_debt_man)
        dsr_loan = max_loan_from_annual_limit(annual_limit, base_rate_pct, years)
        abs_cap = 40000.0
        bottleneck = "신생아특례 4억 상한"
    else:
        if is_regulated:
            ltv = 0.70 if buyer_type == "first" else 0.40
        else:
            ltv = 0.70 if is_metro else (0.80 if buyer_type == "first" else 0.70)
        annual_limit = max(0.0, income_man * 0.40 - existing_debt_man)
        dsr_loan = max_loan_from_annual_limit(annual_limit, dsr_rate, years)
        if is_metro or is_regulated:
            if price_man <= 150000:
                abs_cap = 60000.0
            elif price_man <= 250000:
                abs_cap = 40000.0
            else:
                abs_cap = 20000.0
            bottleneck = f"수도권 주담대 {int(abs_cap / 10000)}억 상한"
        else:
            abs_cap = float("inf")
            bottleneck = "지방 비규제 · 상한 없음"

    ltv_cap = price_man * ltv
    balance_cap = min(dsr_loan, ltv_cap, abs_cap)
    if balance_cap == ltv_cap:
        bottleneck = f"LTV {int(ltv * 100)}% 한도"
    elif balance_cap == dsr_loan:
        bottleneck = f"스트레스 DSR 40% (심사 {dsr_rate:.2f}%)"

    contract = price_man * contract_rate
    mid = price_man * mid_rate
    balance = max(0.0, price_man - contract - mid)
    credits = closing_costs(price_man, buyer_type == "first")
    closing = credits["closing"]

    balance_need = balance + closing
    mid_loan = mid  # 집단대출 60% 전제
    cash_after_contract = cash_man - contract
    balance_short = max(0.0, balance_need - balance_cap - cash_after_contract)
    contract_ok = cash_man >= contract
    feasible = contract_ok and balance_short <= 1

    return {
        "price": round(price_man),
        "contract_rate": round(contract_rate * 100, 1),
        "contract": round(contract),
        "mid": round(mid),
        "mid_loan": round(mid_loan),
        "balance": round(balance),
        "closing": round(closing),
        "closing_rate": credits["closing_rate"],
        "balance_cap": round(balance_cap),
        "balance_need": round(balance_need),
        "balance_short": round(balance_short),
        "cash_after_contract": round(cash_after_contract),
        "contract_ok": bool(contract_ok),
        "feasible": bool(feasible),
        "monthly": round(monthly_payment(min(balance_cap, balance_need), base_rate_pct, years)),
        "dsr_rate": round(dsr_rate, 2),
        "ltv_pct": int(ltv * 100),
        "bottleneck": bottleneck,
        "equity_total": round(contract + max(0.0, balance_need - balance_cap)),
    }


# ── 단지 이야기 커뮤니티 (SQLite) ──────────────────────────────
STORY_TAGS = ["실거주", "관심", "분양", "학군·교통"]
DEFAULT_NICK = "익명 예비매수자"

_db_lock = threading.Lock()
_db_ready = False


def db_file() -> str:
    """영속 파일이 없으면 /tmp 로 대체 (Render 무료 플랜은 휘발성)."""
    preferred = os.environ.get("HOMEFIT_DB") or os.path.join(BASE_DIR, "homefit.db")
    for path in (preferred, "/tmp/homefit.db"):
        try:
            parent = os.path.dirname(path) or "."
            os.makedirs(parent, exist_ok=True)
            conn = sqlite3.connect(path, timeout=5)
            conn.execute(
                "CREATE TABLE IF NOT EXISTS community_posts ("
                "id INTEGER PRIMARY KEY AUTOINCREMENT, complex_id TEXT NOT NULL, "
                "nickname TEXT NOT NULL, tag TEXT NOT NULL, body TEXT NOT NULL, "
                "likes INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, "
                "is_seed INTEGER NOT NULL DEFAULT 0)"
            )
            conn.execute(
                "CREATE TABLE IF NOT EXISTS story_likes ("
                "post_id INTEGER NOT NULL, client_id TEXT NOT NULL, created_at TEXT NOT NULL, "
                "PRIMARY KEY (post_id, client_id))"
            )
            conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_posts_complex ON community_posts(complex_id, id DESC)"
            )
            conn.commit()
            conn.close()
            return path
        except Exception:
            continue
    raise RuntimeError("community db unavailable")


def db_connect():
    conn = sqlite3.connect(db_file(), timeout=10)
    conn.row_factory = sqlite3.Row
    return conn


SEED_STORIES = [
    ("seocho-onebailey", "관심", "반포 생활권이라 학원·병원·백화점이 도보권입니다. 다만 84㎡ 실거래가 60억대라 실수요로 보기엔 부담이 큽니다.", 7),
    ("seocho-onebailey", "학군·교통", "신반포역 2분, 9호선 급행이 있어 강남 업무지구 출퇴근은 편합니다. 단지 앞 도로 정체는 감안하셔야 합니다.", 4),
    ("songpa-els", "실거주", "잠실새내역 1분이라 2호선·8호선 더블역세권입니다. 84㎡ 전세가율이 36%로 낮아 실거주 수요가 많은 편입니다.", 9),
    ("mapo-maraepu", "관심", "애오개역 3분 거리, 마포 도심 접근성이 좋습니다. 3단지 84㎡가 최근 25억 신고가를 기록했습니다.", 5),
    ("gangnam-mido2", "학군·교통", "대치동 학군과 대치역 3분. 준공 1983년이라 재건축 진행 상황을 함께 보셔야 합니다.", 6),
    ("nowon-sanggye", "실거주", "노원역 3분, 상계주공은 84㎡ 8억대에 전세가율 68%로 실수요자 진입이 쉬운 편입니다. 노후 단지라 수선비를 보세요.", 8),
    ("incheon-songdo", "관심", "인천대입구역 5분, 송도 국제학교·컨벤션 인접입니다. 다만 최근 실거래가 15.5억으로 송도 안에서도 높은 편입니다.", 3),
    ("busan-trump", "관심", "센텀시티역 3분, 해운대 생활권입니다. 84㎡ 14억대로 지방 광역시 가운데 상단 수준입니다.", 2),
    ("ps-ilgwang-thes", "분양", "84㎡ 8.5억~9.7억으로 층별 차이가 큽니다. 103·111㎡가 전체 3분의 2라 대형 비중이 높은 단지입니다.", 11),
    ("ps-ilgwang-thes", "학군·교통", "일광읍 이천리라 동해선 일광역 접근은 가능하지만 도보권은 아닙니다. 차량 이동을 전제로 보시는 편이 낫습니다.", 6),
    ("ps-songdo-daegwang", "분양", "송도 592세대, 84㎡ 8.9억은 주변 시세보다 높게 나왔습니다. 청약 전 인근 실거래와 비교해 보세요.", 5),
    ("ps-byeongjeom", "분양", "병점복합타운 공공분양 726세대, 분양가상한제라 주변보다 낮습니다. LH 청약플러스에서 접수합니다.", 8),
    ("ps-banpo-124", "분양", "일반분양 1,801가구 중 84㎡가 1,358가구입니다. 분양가 심의 결과에 따라 청약 일정이 정해집니다.", 14),
    ("ps-sejong-l6", "관심", "행복도시 5-1생활권은 나성동 생활권과 가깝습니다. L6·L7·L8·L11 총 2,191세대가 같은 달 청약합니다.", 3),
    ("ps-daejeon-trisen", "분양", "3,404세대 중 일반분양 2,334세대, 22개 동입니다. 2027년 2월 오픈 예정이고 입주는 2030년 목표입니다.", 4),
    ("general", "관심", "청약은 1순위 접수일이 가장 중요합니다. 청약홈 공고문에서 특별공급·1순위 접수일과 예치금 기준을 먼저 확인하세요.", 10),
    ("general", "학군·교통", "분양가상한제 단지는 전매제한과 실거주 의무가 붙습니다. 계약 전에 입주자모집공고의 전매·거주 조건을 확인하세요.", 7),
]


def seed_stories() -> None:
    try:
        conn = db_connect()
        cur = conn.execute("SELECT COUNT(*) AS n FROM community_posts")
        if cur.fetchone()["n"]:
            conn.close()
            return
        now = datetime.now(timezone.utc)
        rows = []
        for i, (cid, tag, body, likes) in enumerate(SEED_STORIES):
            created = (now - timedelta(hours=3 + i * 5)).strftime("%Y-%m-%dT%H:%M:%SZ")
            rows.append((cid, "HomeFit 안내", tag, body, likes, created, 1))
        conn.executemany(
            "INSERT INTO community_posts (complex_id, nickname, tag, body, likes, created_at, is_seed) "
            "VALUES (?, ?, ?, ?, ?, ?, ?)",
            rows,
        )
        conn.commit()
        conn.close()
    except Exception:
        pass


def init_community() -> None:
    global _db_ready
    with _db_lock:
        if _db_ready:
            return
        db_file()
        seed_stories()
        _db_ready = True


@app.before_request
def _ensure_community():
    if not _db_ready:
        try:
            init_community()
        except Exception:
            pass


def known_complex(cid: str) -> bool:
    return cid == "general" or cid in PRESALE_IDS or any(c["id"] == cid for c in COMPLEXES)


def complex_name(cid: str) -> str:
    if cid == "general":
        return "동네 이야기"
    for c in PRESALE_COMPLEXES:
        if c["id"] == cid:
            return c["name"]
    for c in COMPLEXES:
        if c["id"] == cid:
            return c["name"]
    return "단지"


def story_row(row, client_id: str = "") -> dict:
    return {
        "id": row["id"],
        "complex_id": row["complex_id"],
        "complex_name": complex_name(row["complex_id"]),
        "nickname": row["nickname"],
        "tag": row["tag"],
        "body": row["body"],
        "likes": row["likes"],
        "created_at": row["created_at"],
        "seed": bool(row["is_seed"]),
        "liked": bool(row["liked"]) if "liked" in row.keys() else False,
    }


STORY_SELECT = (
    "SELECT p.*, EXISTS(SELECT 1 FROM story_likes l WHERE l.post_id = p.id AND l.client_id = ?) AS liked "
    "FROM community_posts p "
)


@app.get("/api/stories")
def get_stories():
    cid = (request.args.get("complex_id") or "").strip()
    tag = (request.args.get("tag") or "").strip()
    client_id = (request.args.get("client_id") or "")[:64]
    try:
        limit = max(1, min(60, int(request.args.get("limit", 30))))
    except ValueError:
        limit = 30
    try:
        offset = max(0, int(request.args.get("offset", 0)))
    except ValueError:
        offset = 0

    where, params = [], []
    if cid:
        where.append("p.complex_id = ?")
        params.append(cid)
    if tag and tag in STORY_TAGS:
        where.append("p.tag = ?")
        params.append(tag)
    clause = (" WHERE " + " AND ".join(where)) if where else ""

    try:
        conn = db_connect()
        total = conn.execute(
            "SELECT COUNT(*) AS n FROM community_posts p" + clause, params
        ).fetchone()["n"]
        rows = conn.execute(
            STORY_SELECT + clause + " ORDER BY p.id DESC LIMIT ? OFFSET ?",
            [client_id, *params, limit, offset],
        ).fetchall()
        counts = {}
        for r in conn.execute(
            "SELECT complex_id, COUNT(*) AS n FROM community_posts GROUP BY complex_id"
        ).fetchall():
            counts[r["complex_id"]] = r["n"]
        conn.close()
    except Exception as exc:  # pragma: no cover
        return jsonify(ok=False, error="db", message=str(exc)), 503

    return jsonify(ok=True, total=total, counts=counts, tags=STORY_TAGS,
                   stories=[story_row(r, client_id) for r in rows])


@app.post("/api/stories")
def create_story():
    body = request.get_json(silent=True) or {}
    cid = str(body.get("complex_id") or "general").strip()
    if not known_complex(cid):
        return jsonify(ok=False, error="unknown_complex"), 400
    text = re.sub(r"\s+", " ", str(body.get("body") or "")).strip()
    if len(text) < 2:
        return jsonify(ok=False, error="too_short", message="두 글자 이상 적어 주세요."), 400
    if len(text) > 400:
        return jsonify(ok=False, error="too_long", message="400자까지만 쓸 수 있어요."), 400
    tag = str(body.get("tag") or "관심").strip()
    if tag not in STORY_TAGS:
        tag = "관심"
    nick = re.sub(r"\s+", " ", str(body.get("nickname") or "")).strip()[:20] or DEFAULT_NICK
    client_id = str(body.get("client_id") or "")[:64] or "anon"

    try:
        conn = db_connect()
        recent = conn.execute(
            "SELECT COUNT(*) AS n FROM community_posts WHERE created_at >= ? AND nickname = ?",
            ((datetime.now(timezone.utc) - timedelta(minutes=10)).strftime("%Y-%m-%dT%H:%M:%SZ"), nick),
        ).fetchone()["n"]
        if recent >= 8:
            conn.close()
            return jsonify(ok=False, error="rate_limited", message="잠시 뒤에 다시 써 주세요."), 429
        now = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        cur = conn.execute(
            "INSERT INTO community_posts (complex_id, nickname, tag, body, likes, created_at, is_seed) "
            "VALUES (?, ?, ?, ?, 0, ?, 0)",
            (cid, nick, tag, text, now),
        )
        post_id = cur.lastrowid
        conn.commit()
        row = conn.execute(STORY_SELECT + " WHERE p.id = ?", [client_id, post_id]).fetchone()
        count = conn.execute(
            "SELECT COUNT(*) AS n FROM community_posts WHERE complex_id = ?", (cid,)
        ).fetchone()["n"]
        conn.close()
    except Exception as exc:  # pragma: no cover
        return jsonify(ok=False, error="db", message=str(exc)), 503

    return jsonify(ok=True, story=story_row(row, client_id), count=count), 201


@app.post("/api/stories/<int:post_id>/like")
def like_story(post_id: int):
    body = request.get_json(silent=True) or {}
    client_id = str(body.get("client_id") or "")[:64]
    if not client_id:
        return jsonify(ok=False, error="client_id_required"), 400
    try:
        conn = db_connect()
        row = conn.execute("SELECT id FROM community_posts WHERE id = ?", (post_id,)).fetchone()
        if not row:
            conn.close()
            return jsonify(ok=False, error="not_found"), 404
        already = conn.execute(
            "SELECT 1 FROM story_likes WHERE post_id = ? AND client_id = ?", (post_id, client_id)
        ).fetchone()
        if not already:
            conn.execute(
                "INSERT INTO story_likes (post_id, client_id, created_at) VALUES (?, ?, ?)",
                (post_id, client_id, datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")),
            )
            conn.execute("UPDATE community_posts SET likes = likes + 1 WHERE id = ?", (post_id,))
            conn.commit()
        likes = conn.execute(
            "SELECT likes FROM community_posts WHERE id = ?", (post_id,)
        ).fetchone()["likes"]
        conn.close()
    except Exception as exc:  # pragma: no cover
        return jsonify(ok=False, error="db", message=str(exc)), 503

    return jsonify(ok=True, id=post_id, likes=likes, liked=True, counted=not bool(already))


@app.post("/api/presale-plan")
def presale_plan_api():
    body = request.get_json(silent=True) or {}
    income = float(body.get("income", 8000))
    cash = float(body.get("cash", 30000))
    existing_debt = float(body.get("existing_debt", 0))
    buyer_type = body.get("buyer_type", "first")
    rate_type = body.get("rate_type", "periodic5")
    base_rate = float(body.get("base_rate", 4.2))
    years = int(body.get("years", 30))
    default_contract = body.get("contract_rate")

    plans = {}
    for item in body.get("items", []):
        cid = item.get("id")
        try:
            price = float(item.get("price") or 0)
        except (TypeError, ValueError):
            continue
        if not cid or price <= 0:
            continue
        rate = item.get("contract_rate")
        rate = float(rate) if rate not in (None, "") else (float(default_contract) if default_contract else 0.10)
        rate = min(0.30, max(0.05, rate))
        plans[cid] = presale_plan(
            price, income, cash, existing_debt, buyer_type, rate_type,
            base_rate, years, bool(item.get("metro")), bool(item.get("regulated")), rate,
        )
    return jsonify(ok=True, plans=plans)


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


@app.get("/api/daily")
def daily_api():
    """오늘의 실거래 — 권역별 신고 현황 요약 + 카드 목록 (1시간 캐시, 실패 시 스냅샷)."""
    wanted = [c.strip() for c in (request.args.get("area") or "").split(",") if c.strip()]
    codes = [c for c in wanted if c in apt2_feed.AREA_BY_CODE] or [a["code"] for a in apt2_feed.AREAS]
    now = time.time()
    with _daily_lock:
        state = {k: dict(v) for k, v in _daily_state.items()}
    areas, rows, refreshing = [], [], False
    for code in codes:
        entry = state.get(code)
        if not entry or (now - entry["fetched_at"]) >= DAILY_TTL:
            _refresh_daily(code)
            refreshing = True
        if not entry:
            continue
        area = entry["area"]
        areas.append({
            "code": area.get("code", code),
            "label": area.get("label"),
            "date": area.get("date"),
            "total": area.get("total"),
            "summary": area.get("summary") or {},
            "districts": area.get("districts") or [],
            "live": entry["live"],
            "fetched_at": (datetime.fromtimestamp(entry["fetched_at"], KST).strftime("%Y-%m-%d %H:%M")
                           if entry["fetched_at"] else None),
        })
        rows.extend(_daily_row_payload(area))
    return jsonify(
        ok=True,
        areas=areas,
        rows=rows,
        refreshing=refreshing,
        source={
            "name": "국토교통부 실거래 신고분 정리 · 아파트미(apt2.me) 일별 현황",
            "url": "https://apt2.me/apt/AptDaily.jsp",
            "note": "신고가·직거래·최고가 단지는 신고 자료를 정리한 값이며, 계약 해제·정정으로 달라질 수 있습니다.",
        },
        generated_at=datetime.now(KST).strftime("%Y-%m-%d %H:%M"),
    )


@app.get("/api/load")
def load():
    with open(os.path.join(BASE_DIR, "static", "regions.json"), encoding="utf-8") as fp:
        regions = json.load(fp)
    try:
        init_community()
        conn = db_connect()
        story_counts = {
            r["complex_id"]: r["n"]
            for r in conn.execute(
                "SELECT complex_id, COUNT(*) AS n FROM community_posts GROUP BY complex_id"
            ).fetchall()
        }
        conn.close()
    except Exception:
        story_counts = {}
    return jsonify(
        policy=POLICY_INFO,
        complexes=COMPLEXES,
        presales=PRESALE_COMPLEXES,
        story_counts=story_counts,
        story_tags=STORY_TAGS,
        regions=regions,
        zones=ZONES,
        stats_meta=STATS_META,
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
        for size in ("p150", "p114", "p84", "p59"):
            price = float(item.get(size) or 0)
            if price > 0:
                entry[size] = closing_costs(price, first_home)
        results[pid] = entry
    return jsonify(buyer_type=buyer_type, first_home=first_home, results=results)


@app.get("/healthz")
def healthz():
    try:
        init_community()
        conn = db_connect()
        stories = conn.execute("SELECT COUNT(*) AS n FROM community_posts").fetchone()["n"]
        conn.close()
    except Exception:
        stories = -1
    with _daily_lock:
        daily_areas = len(_daily_state)
        daily_rows = sum(len(v["area"].get("rows") or []) for v in _daily_state.values())
    return jsonify(ok=True, complexes=len(COMPLEXES), presales=len(PRESALE_COMPLEXES),
                   stories=stories, zones=len(ZONES), stats=len(COMPLEX_STATS),
                   daily_areas=daily_areas, daily_rows=daily_rows, cache="homefit-v6")


if __name__ == "__main__":
    app.run(host="0.0.0.0", port=int(os.environ.get("PORT", 5000)), debug=True)
