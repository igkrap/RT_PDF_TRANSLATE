import { ChangeEvent, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, FileText, FolderOpen, Languages, Loader2, RefreshCw, Save, Upload, ZoomIn, ZoomOut } from 'lucide-react';
import { jsPDF } from 'jspdf';
import * as pdfjsLib from 'pdfjs-dist';
import pdfWorker from 'pdfjs-dist/build/pdf.worker.mjs?url';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorker;

type PdfDocument = Awaited<ReturnType<typeof pdfjsLib.getDocument>['promise']>;

type WritableLocalFileStream = {
  write: (data: Blob | BufferSource | string) => Promise<void>;
  close: () => Promise<void>;
};

type LocalFileHandle = {
  getFile: () => Promise<File>;
  createWritable: () => Promise<WritableLocalFileStream>;
};

type LocalDirectoryHandle = {
  name: string;
  getFileHandle: (name: string, options?: { create?: boolean }) => Promise<LocalFileHandle>;
  queryPermission?: (options: { mode: 'readwrite' }) => Promise<PermissionState>;
  requestPermission?: (options: { mode: 'readwrite' }) => Promise<PermissionState>;
};

declare global {
  interface Window {
    showDirectoryPicker?: (options?: { id?: string; mode?: 'readwrite' }) => Promise<LocalDirectoryHandle>;
  }
}

type PageStatus = 'empty' | 'loading' | 'translating' | 'ready' | 'error';

type TranslatorSettings = {
  endpoint: string;
  sourceLang: string;
  targetLang: string;
};

type TextBox = {
  source: string;
  translated: string;
  x: number;
  y: number;
  width: number;
  height: number;
  fontSize: number;
};

type PageView = {
  pageNumber: number;
  status: PageStatus;
  originalUrl?: string;
  translatedUrl?: string;
  translatedPdfBlob?: Blob;
  width: number;
  height: number;
  cacheHit: boolean;
  progress?: string;
  error?: string;
};

type CachedPage = {
  key: string;
  blob: Blob;
  pdfBlob: Blob;
  width: number;
  height: number;
  createdAt: number;
};

type PdfTextItem = {
  str: string;
  transform: number[];
  width?: number;
  height?: number;
  hasEOL?: boolean;
};

const defaultSettings: TranslatorSettings = {
  endpoint: 'http://127.0.0.1:5000/translate',
  sourceLang: 'auto',
  targetLang: 'ko',
};

const DB_NAME = 'rt-pdf-translate-cache';
const STORE_NAME = 'translated-pages';
const CACHE_VERSION = 3;

let cacheDbPromise: Promise<IDBDatabase> | null = null;

function openCacheDb() {
  if (!cacheDbPromise) {
    cacheDbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, 1);

      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'key' });
        }
      };

      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  return cacheDbPromise;
}

async function getCachedPage(key: string): Promise<CachedPage | undefined> {
  const db = await openCacheDb();

  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, 'readonly');
    const request = transaction.objectStore(STORE_NAME).get(key);

    request.onsuccess = () => resolve(request.result as CachedPage | undefined);
    request.onerror = () => reject(request.error);
  });
}

async function putCachedPage(page: CachedPage) {
  const db = await openCacheDb();

  return new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, 'readwrite');
    const request = transaction.objectStore(STORE_NAME).put(page);

    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
  });
}

async function deleteCachedPage(key: string) {
  const db = await openCacheDb();

  return new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, 'readwrite');
    const request = transaction.objectStore(STORE_NAME).delete(key);

    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
  });
}

async function listCachedPages(): Promise<CachedPage[]> {
  const db = await openCacheDb();

  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, 'readonly');
    const request = transaction.objectStore(STORE_NAME).getAll();

    request.onsuccess = () => resolve(request.result as CachedPage[]);
    request.onerror = () => reject(request.error);
  });
}

function makeCacheKey(fileHash: string, pageNumber: number, sourceLang: string, targetLang: string, zoom: number) {
  return [CACHE_VERSION, fileHash, pageNumber, sourceLang, targetLang, Math.round(zoom * 100)].join(':');
}

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}

function isPdfTextItem(item: unknown): item is PdfTextItem {
  return typeof item === 'object' && item !== null && typeof (item as PdfTextItem).str === 'string' && Array.isArray((item as PdfTextItem).transform);
}

function multiplyMatrix(a: number[], b: number[]) {
  return [
    a[0] * b[0] + a[2] * b[1],
    a[1] * b[0] + a[3] * b[1],
    a[0] * b[2] + a[2] * b[3],
    a[1] * b[2] + a[3] * b[3],
    a[0] * b[4] + a[2] * b[5] + a[4],
    a[1] * b[4] + a[3] * b[5] + a[5],
  ];
}

async function hashBuffer(buffer: ArrayBuffer) {
  const digest = await crypto.subtle.digest('SHA-256', buffer.slice(0));
  return Array.from(new Uint8Array(digest))
    .map((value) => value.toString(16).padStart(2, '0'))
    .join('');
}

function canvasToBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) {
        resolve(blob);
      } else {
        reject(new Error('페이지 이미지를 만들지 못했습니다.'));
      }
    }, 'image/png');
  });
}

function sanitizeFileName(name: string) {
  return name
    .replace(/\.[^.]+$/, '')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/\s+/g, '_')
    .slice(0, 96)
    .replace(/^_+|_+$/g, '') || 'translated_pdf';
}

function makeTranslatedFileName(fileName: string, pageNumber: number, targetLang: string) {
  const baseName = sanitizeFileName(fileName);
  const page = String(pageNumber).padStart(4, '0');
  return `${baseName}_${targetLang}_page-${page}.pdf`;
}

function canvasToPdfBlob(canvas: HTMLCanvasElement, width: number, height: number) {
  const orientation = width >= height ? 'landscape' : 'portrait';
  const pdf = new jsPDF({
    orientation,
    unit: 'pt',
    format: [width, height],
    compress: true,
  });

  pdf.addImage(canvas.toDataURL('image/jpeg', 0.92), 'JPEG', 0, 0, width, height);
  return pdf.output('blob');
}

async function ensureDirectoryPermission(directory: LocalDirectoryHandle) {
  if (directory.queryPermission) {
    const current = await directory.queryPermission({ mode: 'readwrite' });
    if (current === 'granted') return true;
  }

  if (!directory.requestPermission) return true;
  return (await directory.requestPermission({ mode: 'readwrite' })) === 'granted';
}

async function writeFileIfNeeded(directory: LocalDirectoryHandle, fileName: string, blob: Blob, overwrite = false) {
  if (!overwrite) {
    try {
      await directory.getFileHandle(fileName);
      return 'exists' as const;
    } catch {
      // File does not exist yet. Create it below.
    }
  }

  const fileHandle = await directory.getFileHandle(fileName, { create: true });
  const writable = await fileHandle.createWritable();
  await writable.write(blob);
  await writable.close();
  return 'saved' as const;
}

const chunkText = (text: string, maxLength = 1400) => {
  const paragraphs = text.split(/\n{2,}/).map((part) => part.trim()).filter(Boolean);
  const chunks: string[] = [];
  let current = '';

  for (const paragraph of paragraphs) {
    if ((current + '\n\n' + paragraph).trim().length <= maxLength) {
      current = (current + '\n\n' + paragraph).trim();
      continue;
    }

    if (current) chunks.push(current);

    if (paragraph.length <= maxLength) {
      current = paragraph;
      continue;
    }

    for (let i = 0; i < paragraph.length; i += maxLength) {
      chunks.push(paragraph.slice(i, i + maxLength));
    }
    current = '';
  }

  if (current) chunks.push(current);
  return chunks;
};

async function translateText(text: string, settings: TranslatorSettings) {
  if (!text.trim()) return '';

  const chunks = chunkText(text);
  const translatedChunks: string[] = [];

  for (const chunk of chunks) {
    const response = await fetch(settings.endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        q: chunk,
        source: settings.sourceLang,
        target: settings.targetLang,
        format: 'text',
      }),
    });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    const data = (await response.json()) as { translatedText?: string; error?: string };
    if (data.error) {
      throw new Error(data.error);
    }

    translatedChunks.push(data.translatedText ?? '');
  }

  return translatedChunks.join('\n\n');
}

function shouldTranslate(text: string) {
  return /[A-Za-z\u3040-\u30ff\u3400-\u9fff]/.test(text);
}

function collectTextBoxes(items: unknown[], viewportTransform: number[], scale: number): TextBox[] {
  const boxes: TextBox[] = [];
  let line: TextBox[] = [];

  const flushLine = () => {
    if (!line.length) return;

    const x = Math.min(...line.map((item) => item.x));
    const y = Math.min(...line.map((item) => item.y));
    const maxX = Math.max(...line.map((item) => item.x + item.width));
    const maxY = Math.max(...line.map((item) => item.y + item.height));
    const fontSize = Math.max(...line.map((item) => item.fontSize));
    const source = line
      .map((item) => item.source)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();

    if (source) {
      boxes.push({
        source,
        translated: '',
        x,
        y,
        width: Math.max(maxX - x, fontSize * 3),
        height: Math.max(maxY - y, fontSize * 1.25),
        fontSize,
      });
    }

    line = [];
  };

  for (const item of items) {
    if (!isPdfTextItem(item)) continue;

    const source = item.str.trim();
    if (!source) {
      if (item.hasEOL) flushLine();
      continue;
    }

    const tx = multiplyMatrix(viewportTransform, item.transform);
    const fontSize = clamp(Math.hypot(tx[2], tx[3]) || Math.abs(tx[3]) || 10, 5, 42);
    const x = tx[4];
    const y = tx[5] - fontSize;
    const width = Math.max((item.width ?? source.length * fontSize * 0.5) * scale, source.length * fontSize * 0.35);
    const height = Math.max((item.height ?? fontSize) * scale, fontSize * 1.25);
    const last = line[line.length - 1];
    const startsNewLine = last && Math.abs(last.y - y) > Math.max(last.fontSize, fontSize) * 0.65;

    if (startsNewLine) flushLine();

    line.push({
      source,
      translated: '',
      x,
      y,
      width,
      height,
      fontSize,
    });

    if (item.hasEOL) flushLine();
  }

  flushLine();
  return boxes;
}

function wrapText(context: CanvasRenderingContext2D, text: string, width: number) {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!normalized) return [];

  const words = normalized.includes(' ') ? normalized.split(' ') : Array.from(normalized);
  const lines: string[] = [];
  let current = '';

  for (const word of words) {
    const candidate = current ? `${current}${normalized.includes(' ') ? ' ' : ''}${word}` : word;
    if (context.measureText(candidate).width <= width || !current) {
      current = candidate;
    } else {
      lines.push(current);
      current = word;
    }
  }

  if (current) lines.push(current);
  return lines;
}

function drawWrappedText(context: CanvasRenderingContext2D, box: TextBox) {
  const padding = 2;
  let fontSize = clamp(box.fontSize * 0.82, 5, 18);
  let lines: string[] = [];
  let lineHeight = fontSize * 1.18;

  for (let attempt = 0; attempt < 8; attempt += 1) {
    context.font = `${fontSize}px "Malgun Gothic", "Apple SD Gothic Neo", Arial, sans-serif`;
    lines = wrapText(context, box.translated || box.source, Math.max(12, box.width - padding * 2));
    lineHeight = fontSize * 1.18;
    if (lines.length * lineHeight <= Math.max(box.height * 1.7, lineHeight)) break;
    fontSize = Math.max(5, fontSize - 1);
  }

  context.font = `${fontSize}px "Malgun Gothic", "Apple SD Gothic Neo", Arial, sans-serif`;
  context.fillStyle = '#16181d';
  context.textBaseline = 'top';

  lines.slice(0, 4).forEach((line, index) => {
    context.fillText(line, box.x + padding, box.y + padding + index * lineHeight);
  });
}

async function translateBoxes(boxes: TextBox[], settings: TranslatorSettings, onProgress: (done: number, total: number) => void) {
  const translated: TextBox[] = [];

  for (let index = 0; index < boxes.length; index += 1) {
    const box = boxes[index];
    const translatedText = shouldTranslate(box.source) ? await translateText(box.source, settings) : box.source;
    translated.push({ ...box, translated: translatedText });
    onProgress(index + 1, boxes.length);
  }

  return translated;
}

function paintTranslatedPage(baseCanvas: HTMLCanvasElement, boxes: TextBox[]) {
  const canvas = document.createElement('canvas');
  canvas.width = baseCanvas.width;
  canvas.height = baseCanvas.height;

  const context = canvas.getContext('2d');
  if (!context) {
    throw new Error('캔버스를 초기화하지 못했습니다.');
  }

  context.drawImage(baseCanvas, 0, 0);

  for (const box of boxes) {
    context.fillStyle = 'rgba(255, 255, 255, 0.94)';
    context.fillRect(box.x - 1, box.y - 1, box.width + 2, box.height + 2);
  }

  for (const box of boxes) {
    drawWrappedText(context, box);
  }

  return canvas;
}

export function App() {
  const [fileName, setFileName] = useState('');
  const [fileHash, setFileHash] = useState('');
  const [pageCount, setPageCount] = useState(0);
  const [currentPage, setCurrentPage] = useState(1);
  const [zoom, setZoom] = useState(1.15);
  const [settings, setSettings] = useState(defaultSettings);
  const [outputDirectory, setOutputDirectory] = useState<LocalDirectoryHandle | null>(null);
  const [saveStatus, setSaveStatus] = useState('저장 폴더를 선택하면 번역 페이지가 PDF 파일로 자동 저장됩니다.');
  const [view, setView] = useState<PageView>({
    pageNumber: 0,
    status: 'empty',
    width: 0,
    height: 0,
    cacheHit: false,
  });

  const pdfRef = useRef<PdfDocument | null>(null);
  const outputDirectoryRef = useRef<LocalDirectoryHandle | null>(null);
  const renderSeqRef = useRef(0);
  const objectUrlsRef = useRef<string[]>([]);

  const canNavigate = pageCount > 0 && view.status !== 'loading' && view.status !== 'translating';
  const cacheKey = useMemo(() => {
    if (!fileHash || !pageCount) return '';
    return makeCacheKey(fileHash, currentPage, settings.sourceLang, settings.targetLang, zoom);
  }, [currentPage, fileHash, pageCount, settings.sourceLang, settings.targetLang, zoom]);

  const rememberUrl = (blob: Blob) => {
    const url = URL.createObjectURL(blob);
    objectUrlsRef.current.push(url);
    return url;
  };

  const goToPage = (page: number) => {
    if (!pageCount) return;
    setCurrentPage(clamp(Math.trunc(page), 1, pageCount));
  };

  const saveTranslatedPdfFile = async (pdfBlob: Blob, pageNumber: number, overwrite = false) => {
    const directory = outputDirectoryRef.current;
    if (!directory) {
      setSaveStatus('저장 폴더 미선택');
      return;
    }

    const permitted = await ensureDirectoryPermission(directory);
    if (!permitted) {
      setSaveStatus('저장 폴더 권한이 없습니다.');
      return;
    }

    const translatedFileName = makeTranslatedFileName(fileName, pageNumber, settings.targetLang);
    const result = await writeFileIfNeeded(directory, translatedFileName, pdfBlob, overwrite);
    setSaveStatus(result === 'exists' ? `이미 저장됨: ${translatedFileName}` : `저장됨: ${translatedFileName}`);
  };

  const exportCachedPagesToDirectory = async (directory: LocalDirectoryHandle) => {
    if (!fileHash || !fileName) return;

    const cachedPages = await listCachedPages();
    const pageMap = new Map<number, CachedPage>();

    for (const cachedPage of cachedPages) {
      const [version, hash, page, source, target] = cachedPage.key.split(':');
      const pageNumber = Number(page);
      if (
        version === String(CACHE_VERSION) &&
        hash === fileHash &&
        source === settings.sourceLang &&
        target === settings.targetLang &&
        Number.isFinite(pageNumber) &&
        !pageMap.has(pageNumber)
      ) {
        pageMap.set(pageNumber, cachedPage);
      }
    }

    if (!pageMap.size) return;

    let saved = 0;
    let skipped = 0;
    const sortedPages = [...pageMap.entries()].sort(([a], [b]) => a - b);

    for (const [pageNumber, cachedPage] of sortedPages) {
      const translatedFileName = makeTranslatedFileName(fileName, pageNumber, settings.targetLang);
      const result = await writeFileIfNeeded(directory, translatedFileName, cachedPage.pdfBlob);
      if (result === 'saved') {
        saved += 1;
      } else {
        skipped += 1;
      }
    }

    setSaveStatus(`캐시 내보내기 완료: 새 파일 ${saved}개, 기존 파일 ${skipped}개`);
  };

  const chooseOutputDirectory = async () => {
    if (!window.showDirectoryPicker) {
      setSaveStatus('현재 브라우저가 폴더 저장 API를 지원하지 않습니다. Chrome 또는 Edge의 localhost에서 실행하세요.');
      return;
    }

    try {
      const directory = await window.showDirectoryPicker({
        id: 'rt-pdf-translate-output',
        mode: 'readwrite',
      });
      const permitted = await ensureDirectoryPermission(directory);
      if (!permitted) {
        setSaveStatus('저장 폴더 권한이 거부되었습니다.');
        return;
      }

      outputDirectoryRef.current = directory;
      setOutputDirectory(directory);
      setSaveStatus(`저장 폴더: ${directory.name}`);

      if (view.translatedPdfBlob && view.pageNumber) {
        await saveTranslatedPdfFile(view.translatedPdfBlob, view.pageNumber);
      }
      await exportCachedPagesToDirectory(directory);
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return;
      setSaveStatus(error instanceof Error ? error.message : '저장 폴더를 선택하지 못했습니다.');
    }
  };

  const saveCurrentPageFile = async () => {
    if (!view.translatedPdfBlob || !view.pageNumber) {
      setSaveStatus('저장할 번역 페이지가 아직 없습니다.');
      return;
    }

    await saveTranslatedPdfFile(view.translatedPdfBlob, view.pageNumber, true);
  };

  const loadPage = async (pageNumber: number, forceRebuild = false) => {
    const pdf = pdfRef.current;
    if (!pdf || !fileHash) return;

    const sequence = renderSeqRef.current + 1;
    renderSeqRef.current = sequence;

    setView({
      pageNumber,
      status: 'loading',
      width: 0,
      height: 0,
      cacheHit: false,
      progress: '원본 페이지 렌더링',
    });

    try {
      const page = await pdf.getPage(pageNumber);
      const viewport = page.getViewport({ scale: zoom });
      const canvas = document.createElement('canvas');
      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);

      const context = canvas.getContext('2d');
      if (!context) {
        throw new Error('캔버스를 초기화하지 못했습니다.');
      }

      context.fillStyle = '#ffffff';
      context.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: context, viewport }).promise;

      if (renderSeqRef.current !== sequence) return;

      const originalBlob = await canvasToBlob(canvas);
      const originalUrl = rememberUrl(originalBlob);

      setView({
        pageNumber,
        status: 'loading',
        originalUrl,
        width: viewport.width,
        height: viewport.height,
        cacheHit: false,
        progress: '번역 페이지 캐시 확인',
      });

      const key = makeCacheKey(fileHash, pageNumber, settings.sourceLang, settings.targetLang, zoom);
      if (forceRebuild) {
        await deleteCachedPage(key);
      }

      const cached = forceRebuild ? undefined : await getCachedPage(key);
      if (cached) {
        if (renderSeqRef.current !== sequence) return;
        setView({
          pageNumber,
          status: 'ready',
          originalUrl,
          translatedUrl: rememberUrl(cached.blob),
          translatedPdfBlob: cached.pdfBlob,
          width: cached.width,
          height: cached.height,
          cacheHit: true,
          progress: '캐시에서 로드됨',
        });
        await saveTranslatedPdfFile(cached.pdfBlob, pageNumber);
        return;
      }

      setView((current) => ({
        ...current,
        pageNumber,
        status: 'translating',
        progress: '텍스트 위치 분석',
      }));

      const textContent = await page.getTextContent();
      const boxes = collectTextBoxes(textContent.items, viewport.transform as number[], zoom);

      if (!boxes.length) {
        throw new Error('이 페이지에서 번역할 텍스트를 찾지 못했습니다. 스캔 PDF라면 OCR이 필요합니다.');
      }

      const translatedBoxes = await translateBoxes(boxes, settings, (done, total) => {
        if (renderSeqRef.current !== sequence) return;
        setView((current) => ({
          ...current,
          pageNumber,
          status: 'translating',
          progress: `번역 중 ${done}/${total}`,
        }));
      });

      if (renderSeqRef.current !== sequence) return;

      const translatedCanvas = paintTranslatedPage(canvas, translatedBoxes);
      const translatedBlob = await canvasToBlob(translatedCanvas);
      const translatedPdfBlob = canvasToPdfBlob(translatedCanvas, viewport.width, viewport.height);

      await putCachedPage({
        key,
        blob: translatedBlob,
        pdfBlob: translatedPdfBlob,
        width: viewport.width,
        height: viewport.height,
        createdAt: Date.now(),
      });

      if (renderSeqRef.current !== sequence) return;

      setView({
        pageNumber,
        status: 'ready',
        originalUrl,
        translatedUrl: rememberUrl(translatedBlob),
        translatedPdfBlob,
        width: viewport.width,
        height: viewport.height,
        cacheHit: false,
        progress: '새 번역 페이지 생성됨',
      });
      await saveTranslatedPdfFile(translatedPdfBlob, pageNumber, forceRebuild);
    } catch (error) {
      if (renderSeqRef.current !== sequence) return;
      setView((current) => ({
        ...current,
        pageNumber,
        status: 'error',
        cacheHit: false,
        error: error instanceof Error ? error.message : '페이지를 처리하지 못했습니다.',
      }));
    }
  };

  const openPdf = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;

    setFileName(file.name);
    setPageCount(0);
    setCurrentPage(1);
    setView({
      pageNumber: 0,
      status: 'loading',
      width: 0,
      height: 0,
      cacheHit: false,
      progress: 'PDF 열기',
    });

    try {
      const data = await file.arrayBuffer();
      const hash = await hashBuffer(data);
      const pdf = await pdfjsLib.getDocument({ data: data.slice(0) }).promise;

      pdfRef.current = pdf;
      setFileHash(hash);
      setPageCount(pdf.numPages);
      setCurrentPage(1);
    } catch (error) {
      setView({
        pageNumber: 0,
        status: 'error',
        width: 0,
        height: 0,
        cacheHit: false,
        error: error instanceof Error ? error.message : 'PDF를 열지 못했습니다.',
      });
    } finally {
      event.target.value = '';
    }
  };

  useEffect(() => {
    if (!pageCount || !fileHash) return;
    void loadPage(currentPage);
  }, [currentPage, fileHash, pageCount, settings.sourceLang, settings.targetLang, zoom]);

  useEffect(() => {
    return () => {
      objectUrlsRef.current.forEach((url) => URL.revokeObjectURL(url));
      objectUrlsRef.current = [];
    };
  }, []);

  return (
    <main className="app-shell">
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark">
            <Languages size={22} />
          </div>
          <div>
            <h1>RT PDF Translate</h1>
            <p>{fileName || '페이지를 넘길 때 번역 PDF 페이지를 생성하고 캐시합니다.'}</p>
          </div>
        </div>

        <label className="upload-button">
          <Upload size={18} />
          PDF 열기
          <input type="file" accept="application/pdf" onChange={openPdf} />
        </label>
      </header>

      <section className="controls" aria-label="PDF 번역 설정">
        <label className="endpoint-field">
          번역 API
          <input
            value={settings.endpoint}
            onChange={(event) => setSettings((current) => ({ ...current, endpoint: event.target.value }))}
            placeholder="LibreTranslate /translate 엔드포인트"
          />
        </label>
        <label>
          원문
          <select value={settings.sourceLang} onChange={(event) => setSettings((current) => ({ ...current, sourceLang: event.target.value }))}>
            <option value="auto">자동</option>
            <option value="en">English</option>
            <option value="ja">Japanese</option>
            <option value="zh-Hans">Chinese</option>
            <option value="de">German</option>
            <option value="fr">French</option>
          </select>
        </label>
        <label>
          번역
          <select value={settings.targetLang} onChange={(event) => setSettings((current) => ({ ...current, targetLang: event.target.value }))}>
            <option value="ko">Korean</option>
            <option value="en">English</option>
            <option value="ja">Japanese</option>
            <option value="zh-Hans">Chinese</option>
            <option value="de">German</option>
            <option value="fr">French</option>
          </select>
        </label>
        <div className="page-controls" aria-label="페이지 이동">
          <button type="button" className="icon-button" onClick={() => goToPage(currentPage - 1)} disabled={!canNavigate || currentPage <= 1}>
            <ChevronLeft size={18} />
          </button>
          <input
            type="number"
            min={1}
            max={pageCount || 1}
            value={pageCount ? currentPage : 0}
            onChange={(event) => goToPage(Number(event.target.value))}
            disabled={!pageCount}
          />
          <span>/ {pageCount || 0}</span>
          <button type="button" className="icon-button" onClick={() => goToPage(currentPage + 1)} disabled={!canNavigate || currentPage >= pageCount}>
            <ChevronRight size={18} />
          </button>
        </div>
        <div className="zoom-controls" aria-label="확대 축소">
          <button type="button" className="icon-button" onClick={() => setZoom((value) => clamp(value - 0.15, 0.65, 2.2))}>
            <ZoomOut size={18} />
          </button>
          <span>{Math.round(zoom * 100)}%</span>
          <button type="button" className="icon-button" onClick={() => setZoom((value) => clamp(value + 0.15, 0.65, 2.2))}>
            <ZoomIn size={18} />
          </button>
        </div>
        <button type="button" className="rebuild-button" onClick={() => void loadPage(currentPage, true)} disabled={!pageCount || view.status === 'loading' || view.status === 'translating'}>
          <RefreshCw size={17} />
          현재 페이지 재생성
        </button>
        <button type="button" className="folder-button" onClick={() => void chooseOutputDirectory()}>
          <FolderOpen size={17} />
          저장 폴더 선택
        </button>
        <button type="button" className="save-button" onClick={() => void saveCurrentPageFile()} disabled={!view.translatedPdfBlob}>
          <Save size={17} />
          현재 파일 저장
        </button>
      </section>

      <section className="statusbar" aria-live="polite">
        <span>
          {view.status === 'empty' && 'PDF를 열어주세요.'}
          {view.status === 'loading' && (view.progress || '페이지를 불러오는 중입니다.')}
          {view.status === 'translating' && (
            <>
              <Loader2 className="spin inline-icon" size={15} />
              {view.progress || '번역 페이지를 생성하는 중입니다.'}
            </>
          )}
          {view.status === 'ready' && `${view.cacheHit ? '캐시된' : '새로 생성한'} 번역 페이지를 표시 중입니다.`}
          {view.status === 'error' && `오류: ${view.error}`}
        </span>
        <span>
          {outputDirectory ? `${outputDirectory.name} / ${saveStatus}` : saveStatus}
          {cacheKey ? ` / ${cacheKey.slice(0, 18)}...` : ''}
        </span>
      </section>

      <section className="viewer">
        <div className="pane">
          <div className="pane-title">
            <FileText size={18} />
            원본 PDF
          </div>
          <div className="pdf-stage">
            {view.originalUrl ? (
              <img className="pdf-page" src={view.originalUrl} width={view.width} height={view.height} alt={`원본 ${view.pageNumber}페이지`} />
            ) : (
              <div className="empty-state">원본 PDF 페이지가 여기에 표시됩니다.</div>
            )}
          </div>
        </div>

        <div className="pane">
          <div className="pane-title">
            <Languages size={18} />
            번역 PDF
          </div>
          <div className="pdf-stage">
            {view.translatedUrl ? (
              <img className="pdf-page" src={view.translatedUrl} width={view.width} height={view.height} alt={`번역 ${view.pageNumber}페이지`} />
            ) : view.originalUrl ? (
              <div className="translated-placeholder" style={{ width: view.width, height: view.height }}>
                {view.status === 'translating' ? <Loader2 className="spin" size={28} /> : null}
                <span>{view.status === 'error' ? view.error : view.progress || '번역 페이지 준비 중'}</span>
              </div>
            ) : (
              <div className="empty-state">번역 PDF 페이지가 여기에 표시됩니다.</div>
            )}
          </div>
        </div>
      </section>
    </main>
  );
}
