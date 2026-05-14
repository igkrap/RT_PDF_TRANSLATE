# RT PDF Translate

원본 PDF 페이지와 번역된 PDF 페이지를 좌우로 보는 로컬 웹 뷰어입니다. 페이지를 처음 열 때만 번역 페이지를 생성하고, 이후에는 브라우저 캐시에서 바로 불러옵니다.

## 실행

```bash
npm install
npm run dev
```

브라우저에서 `http://127.0.0.1:5173`을 엽니다.

## 페이지별 PDF 파일 저장

앱에서 `저장 폴더 선택`을 누르고 폴더 권한을 허용하면, 번역 페이지가 생성될 때마다 실제 1페이지 PDF 파일로 저장됩니다.
Chrome/Edge처럼 File System Access API를 지원하는 브라우저에서 동작합니다.

저장 파일명 예:

```text
original-file_ko_page-0001.pdf
original-file_ko_page-0002.pdf
```

이미 같은 파일이 있으면 다시 저장하지 않습니다. 현재 페이지 파일을 다시 만들고 싶으면 `현재 페이지 재생성` 후 `현재 파일 저장`을 누르면 됩니다.
저장 폴더를 나중에 선택해도 현재 PDF의 브라우저 캐시에 이미 생성된 번역 페이지는 가능한 만큼 같은 폴더로 내보냅니다.

## 번역 서버 직접 실행

기본 번역 API 주소는 LibreTranslate 호환 엔드포인트인 `http://localhost:5000/translate`입니다.

이 프로젝트는 Docker 없이 Python 가상환경으로 LibreTranslate를 실행할 수 있습니다.

최초 1회 설치:

```powershell
npm run translate:setup
```

번역 서버 실행:

```powershell
npm run translate:start
```

다른 번역 서버를 쓰는 경우 화면 상단의 `번역 API` 입력칸에 `/translate` 엔드포인트를 입력하면 됩니다. 요청 형식은 다음 JSON을 사용합니다.

```json
{
  "q": "text",
  "source": "auto",
  "target": "ko",
  "format": "text"
}
```

스캔 이미지 기반 PDF는 텍스트가 없으므로 OCR 단계가 별도로 필요합니다.
