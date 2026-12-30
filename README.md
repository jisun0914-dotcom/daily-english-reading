# 하루 한 페이지 독해 (daily-english-reading)

지선님의 매일 아침 A2~B1 영어 독해 페이지입니다. Android 위젯 앱(`kr.lookmal.dailyreading`)이
이 저장소의 `today.json`과 `dayN.mp3`를 읽어서 홈 화면에서 바로 듣기를 재생합니다.

## URLs

- 페이지: https://jisun0914-dotcom.github.io/daily-english-reading/
- 오늘 데이터: https://jisun0914-dotcom.github.io/daily-english-reading/today.json
- Day 1 오디오: https://jisun0914-dotcom.github.io/daily-english-reading/day1.mp3

## 파일

| 파일 | 역할 |
|---|---|
| `index.html` | 모바일 웹 페이지 (앱 WebView도 이 페이지를 엽니다). `today.json`을 읽어서 그립니다. |
| `privacy.html` | 개인정보처리방침 (시행일 2026-12-30) — Play Console에 이 주소를 등록합니다. |
| `today.json` | 오늘의 독해 데이터. 매일 이것만 새로 쓰면 됩니다. |
| `dayN.mp3` | 그날의 영어 원문 오디오. 지우지 말고 날짜별로 쌓아 둡니다. |
| `supabase/functions/reading-tutor/index.ts` | 아래 AI 대화창이 부르는 제미나이 Edge Function 소스 (비밀 키 없음). |

## 비공개 관리 창 (3712)

일반 화면(웹·앱 모두)에는 인스타 카드 버튼과 방문자 수가 보이지 않습니다.
상단 얼룩말 캐릭터(`zebra.png`)를 2.5초 안에 5번 탭하면 비밀번호 창이 열리고, `3712`를 넣으면
관리 창에서 `오늘 N명 · 누적 N명` 방문자 수(`abacus`)와 `인스타 카드 만들기` 버튼을 쓸 수 있습니다.
방문자 집계는 브라우저(앱 WebView 포함)당 하루 1회·전체 1회만 올라갑니다.

## 매일 업데이트하는 방법

1. 새 오디오를 `dayN.mp3`로 추가한다 (예: `day2.mp3`).
2. `today.json`을 오늘 내용으로 덮어쓴다. `audioUrl`은 `https://jisun0914-dotcom.github.io/daily-english-reading/dayN.mp3`.
3. `git add . && git commit -m "Day N" && git push` — GitHub Pages에 1분 안팎으로 반영된다.

`index.html`은 수정할 필요가 없습니다.

## today.json 스키마

```json
{
  "day": 1,
  "date": "2026-12-22",
  "category": "문화·역사",
  "level": "A2~B1",
  "title": "How Coffeehouses Became \"Idea Factories\"",
  "audioUrl": "https://jisun0914-dotcom.github.io/daily-english-reading/day1.mp3",
  "durationSeconds": 53,
  "paragraphs": ["영문 단락 1", "영문 단락 2", "영문 단락 3"],
  "translation": ["한글 해석 1", "한글 해석 2", "한글 해석 3"],
  "vocab": [
    { "en": "focus on", "ko": "~에 집중하다 (전치사 on과 세트)" }
  ]
}
```

- `day`: 정수, 1부터.
- `date`: `YYYY-MM-DD`.
- `title`: 영문 제목.
- `level`: 예) `A2~B1`.
- `category`: 예) `문화·역사`.
- `audioUrl`: 절대 https URL.
- `durationSeconds`: 오디오 길이(초, 정수).
- `paragraphs` / `translation`: 단락 배열 (1:1 순서).
- `vocab`: `{en, ko}` 배열 (5개 권장).

## AI 과외 대화창 (제미나이)

페이지 아래 **영작하기** / **궁금한 거 물어보기**를 누르면 바로 아래에 AI 대화창이 열리고,
제미나이가 먼저 말을 겁니다. 대화 내용은 그 기기 브라우저의 `localStorage`에 Day별로 저장됩니다
(`daily-reading-chat-v1:{day}:{write|ask}`).

- AI 답변은 Supabase Edge Function `reading-tutor`가 만듭니다. 습관나무(`habit-ai`)와 같은 프로젝트(`ppiidimdbncxfkdbivzc`)라 `GEMINI_API_KEY` 시크릿을 함께 씁니다. **비밀 키는 이 저장소에 넣지 않습니다.**
- 배포: `supabase functions deploy reading-tutor --no-verify-jwt --use-api --remote=ppiidimdbncxfkdbivzc --yes`
- 허용 출처: `https://jisun0914-dotcom.github.io`
