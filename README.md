# HomeFit

**내 연봉·현금으로 찾는 내집마련 실거래 지도**

연봉·보유현금·대출규제로 **내가 실제로 살 수 있는 집**을 역산해서, 실제 지도 위 실거래가와 함께 보여주는 웹앱입니다.

- 실제 인터랙티브 지도: Leaflet + OpenStreetMap 타일 (톤 보정, 실패 시 Esri 폴백)
- 2026년 12월 기준 금융위원회 3단계 스트레스 DSR · 10·15 대책 · 신생아특례 기준 반영
- 서울·경기·지방 46개 단지, 국토교통부 실거래 신고가(2026년 10~12월) 기준
- 규제지역(토허제·투기과열·규제지역) 경계를 실제 행정구역 경계 폴리곤으로 표시

## 화면

| 기능 | 설명 |
| --- | --- |
| 실거주 매수 ↔ 갭투자(전세) | 상단 스위치로 모드 전환. 갭 모드에서는 전세가율·필요 갭 기준으로 판정 |
| 예산 역산 카드 | 수도권 비규제 / 서울·경기 규제지역 / 지방 비규제 각각의 최대 매수가·최대 대출·월 원리금·규제 병목 |
| 가격 말풍선 | 매수 가능(오렌지) · +1억 이내(앰버) · 예산 초과(그레이) · 토허제(레드) |
| 조건 필터 | 연봉, 보유현금, 매수자 유형(생애최초/신생아특례/일반무주택), 금리유형(5년 주기형/혼합형/변동형), 만기(30/40년), 적용금리 |
| 평형 | 84㎡ / 59㎡ 전환 |
| 권역 점프 | 서울 전체 · 강남3구·용산 · 도심·마용성 · 서울 동북·서남 · 경기 · 지방 |
| 검색·정렬 | 단지명/지역명 검색, 예산 딱 맞는 순 · 낮은 실거래가 순 · 전세가율 높은 순 |
| 상세 패널 | 실거래가, 추정 전세가·전세가율, 필요 대출/갭, 월 원리금, 카카오맵·네이버부동산·구글맵 링크 |

모바일은 지도 위 하단 바텀시트(끌어서 높이 조절), PC는 좌측 지도 + 우측 패널 구조입니다.

## 기술 스택

- Flask (`app.py`) + gunicorn
- `static/app.js`, `static/style.css`, `templates/index.html`
- `static/regions.json` — 규제지역 행정구역 경계 (서울시 구 경계 + 경기도 행정동 경계를 병합·단순화, 약 35KB)

## PWA (홈화면 설치 · 스토어 제출)

- `static/manifest.webmanifest` — `name`/`short_name` HomeFit, `display: standalone`, 테마·배경 `#F37021`, 아이콘 192/512 (any + maskable)
- `static/sw.js` — 서비스워커(설치 조건 충족). 문서·정적 자산은 캐시 우선, `/api/*` 는 네트워크 우선
- 라우트 `/manifest.webmanifest`(application/manifest+json), `/sw.js`(루트 스코프) 로 서빙
- `apple-touch-icon`, `apple-mobile-web-app-capable`, `apple-mobile-web-app-title` 메타 포함
- 스토어 제출: [PWABuilder](https://www.pwabuilder.com/) 에 배포 URL을 넣으면 Android(TWA) · iOS 패키지를 바로 생성할 수 있습니다

## API

| 경로 | 설명 |
| --- | --- |
| `GET /` | 앱 화면 |
| `GET /api/load` | 단지 목록, 규제지역 경계, 권역, 정책 요약 |
| `POST /api/calc` | `{income, cash, existing_debt, buyer_type, rate_type, base_rate, years}` → 3개 지역 유형별 최대 매수가·대출·월 원리금·병목 |
| `GET /healthz` | 헬스체크 |

## 로컬 실행

```bash
pip install -r requirements.txt
python app.py          # http://127.0.0.1:5000
```

## Render 배포

1. https://dashboard.render.com/blueprints → **New Blueprint Instance**
2. GitHub 저장소 `ksjflkjwfjl/myhome-rader` 선택 (저장소 루트의 `render.yaml` 자동 인식)
3. **Apply** → 무료 플랜으로 빌드·배포 (2~3분)

`render.yaml`에 무료 웹서비스, Python 3.12, gunicorn 기동 명령, `/healthz` 헬스체크가 정의되어 있어 별도 설정이 필요 없습니다.
무료 플랜은 15분 미접속 시 잠들고 첫 접속에 30~50초 정도 걸립니다.

## 데이터·계산 기준

- 실거래가: 국토교통부 실거래가 신고분(2026년 10~12월) 정리값
- 전세가: 국토부 전세가율 기반 추정치 (`매매가 × 전세가율`)
- 대출 한도: 스트레스 DSR 40% + LTV + 주담대 상한(6억/4억/2억) + 신생아특례(DTI 60%, 9억/4억 상한) 중 가장 빡빡한 조건
- 토지거래허가구역은 2년 실거주 의무로 갭투자 불가 처리

값은 참고용이며 실제 심사 결과와 다를 수 있습니다.
