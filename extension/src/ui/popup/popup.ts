import browser from 'webextension-polyfill';
import type { Candidate, DiagnosticItem, DownloadTask, TabSession } from '../../common/types';
import { compareVisible, describeDownload, formatBytes, formatDuration, formatOrigins } from '../../common/format';
import { isWebPageUrl, maskUrl, pathnameOf } from '../../common/url-utils';
import { playerKeepsBytes } from '../../common/diagnostics';
import { siteSources } from '../../common/site-sources';
import {
  type CompanionError,
  type CompanionFormat,
  type QualityChoice,
  choiceToken,
  defaultChoice,
  describeCompanionError,
  estimateFromFormats,
} from '../../common/site-import';
import {
  describeTape,
  isTapeActive,
  limitStatus,
  type TapeState,
} from '../../common/recording';
import { pauseLocalCapture, startLocalCapture, stopLocalCapture } from '../recording-client';
import { shortBuild } from '../../common/build-info';

let tabId: number | null = null;
let origin = '';
let latestSession: TabSession | undefined;
let tapes: TapeState[] = [];
let refreshFlight: Promise<void> | null = null;
let refreshAgain = false;

const siteNode = document.querySelector<HTMLElement>('#site')!;
const statusNode = document.querySelector<HTMLElement>('#status')!;
const grantRow = document.querySelector<HTMLElement>('#grant-row')!;
const diagnosticsNode = document.querySelector<HTMLElement>('#diagnostics')!;
const listNode = document.querySelector<HTMLElement>('#list')!;
const archivedNode = document.querySelector<HTMLElement>('#archived')!;
const segmentsNode = document.querySelector<HTMLElement>('#segments')!;
const reportNode = document.querySelector<HTMLElement>('#report')!;

document.querySelector('#build-stamp')!.textContent = shortBuild();

document.querySelector('#open-options')?.addEventListener('click', () => {
  void browser.runtime.openOptionsPage();
});

document.querySelector('#grant')?.addEventListener('click', () => {
  void grantAccess(false);
});

document.querySelector('#reload')?.addEventListener('click', () => {
  void grantAccess(true);
});

document.querySelector('#scan')?.addEventListener('click', () => {
  void scan();
});

const cutButton = document.querySelector<HTMLButtonElement>('#open-editor');
const cutPanel = document.querySelector<HTMLElement>('#cut-panel');
cutButton?.addEventListener('click', () => {
  const sources = siteSources(latestSession);
  if (!cutPanel || sources.length < 2) {
    void openEditor(sources[0]?.url ?? '');
    return;
  }
  cutPanel.replaceChildren();
  for (const source of sources) {
    const item = document.createElement('button');
    item.type = 'button';
    item.textContent = source.title;
    item.addEventListener('click', () => {
      cutPanel.hidden = true;
      cutButton?.setAttribute('aria-expanded', 'false');
      void openEditor(source.url);
    });
    cutPanel.append(item);
  }
  const open = cutPanel.hidden;
  cutPanel.hidden = !open;
  cutButton?.setAttribute('aria-expanded', String(open));
});

document.querySelector('#copy-report')?.addEventListener('click', () => {
  void copyReport();
});

document.querySelector('#record-tab')?.addEventListener('click', () => {
  void startTabRecording();
});

document.querySelector('#record-pause')?.addEventListener('click', () => {
  const tape = currentTape();
  if (!tape) return;
  pauseLocalCapture(tape.phase !== 'paused');
  void send({ type: 'RECORD_TAPE_PAUSE', tapeId: tape.id, paused: tape.phase !== 'paused' }).then(() => refresh());
});

document.querySelector('#record-stop')?.addEventListener('click', () => {
  const tape = currentTape();
  if (!tape) return;
  const local = stopLocalCapture(tape);
  void local.then((result) => {
    if (result.ok) return refresh();
    void send({ type: 'RECORD_TAPE_STOP', tapeId: tape.id }).then(() => refresh());
  });
});

void init();

async function init(): Promise<void> {
  try {
    const resolved = await send<{ tabId?: number | null }>({ type: 'RESOLVE_TAB' });
    tabId = resolved?.tabId ?? null;
    const sessionEvents = browser.storage?.session?.onChanged;
    if (sessionEvents) {
      sessionEvents.addListener(() => {
        void refresh();
      });
    }
    window.setInterval(() => void refresh(), 1500);
    // Таймер записи рисуется чаще опроса: время должно идти плавно.
    window.setInterval(() => paintRecording(), 500);
    await refresh();
  } catch (error) {
    showFailure(error);
  }
}

async function refresh(): Promise<void> {
  if (refreshFlight) {
    refreshAgain = true;
    return refreshFlight;
  }
  refreshFlight = (async () => {
    try {
      await draw();
    } catch (error) {
      showFailure(error);
    } finally {
      refreshFlight = null;
      if (refreshAgain) {
        refreshAgain = false;
        void refresh();
      }
    }
  })();
  return refreshFlight;
}

async function draw(): Promise<void> {
  const win = await browser.windows.getCurrent();
  const resolved = await send<{ tabId?: number | null }>({ type: 'RESOLVE_TAB', windowId: win.id });
  const nextTab = resolved?.tabId ?? null;
  if (nextTab !== tabId) {
    tabId = nextTab;
    latestSession = undefined;
    origin = '';
    diagnosticsNode.replaceChildren();
    listNode.replaceChildren();
    archivedNode.replaceChildren();
  }
  const tapeResponse = await send<{ tapes?: TapeState[] }>({ type: 'GET_TAPES' });
  tapes = Array.isArray(tapeResponse.tapes) ? tapeResponse.tapes : [];
  paintRecording();
  if (tabId == null) {
    statusNode.textContent = 'Откройте вкладку с сайтом и нажмите кнопку расширения.';
    renderDownloadBar(undefined);
    return;
  }
  const response = await send<{ ok?: boolean; session?: TabSession; tab?: { url?: string; title?: string }; error?: string }>({
    type: 'GET_STATE',
    tabId,
  });
  if (response.ok === false && !response.session && !response.tab) return;
  const url = response.tab?.url;
  if (!isWebPageUrl(url)) {
    origin = '';
    siteNode.textContent = 'Эта вкладка не является обычной веб-страницей.';
    statusNode.textContent = 'Откройте http(s)-страницу с видео.';
    grantRow.hidden = true;
    renderDownloadBar(undefined);
    return;
  }
  origin = new URL(url!).origin;
  siteNode.textContent = `${response.tab?.title || origin} · ${origin}`;
  const allowed = await browser.permissions.contains({ origins: [`${origin}/*`] });
  grantRow.hidden = allowed;
  if (!allowed) {
    statusNode.textContent = 'Нет доступа к сайту. Мониторинг не запущен.';
    diagnosticsNode.replaceChildren();
    listNode.replaceChildren();
    archivedNode.replaceChildren();
    renderDownloadBar(undefined);
    return;
  }
  render(response.session);
}

function render(session: TabSession | undefined): void {
  latestSession = session;
  const visible = (session?.candidates ?? []).filter((candidate) => !candidate.archived && !candidate.suppressed).sort(compareVisible);
  const archived = (session?.candidates ?? []).filter((candidate) => candidate.archived && !candidate.suppressed).sort(compareVisible);
  const segments = (session?.candidates ?? []).filter((candidate) => candidate.suppressed && !candidate.archived).length;
  const monitoring = session?.hookLate ? 'наблюдение подключено с опозданием' : 'мониторинг активен';
  statusNode.textContent = `${monitoring} · ${visible.length} источников`;
  renderDownloadBar(session);
  diagnosticsNode.replaceChildren();
  for (const item of session?.diagnostics ?? []) diagnosticsNode.append(renderDiagnostic(item));
  segmentsNode.hidden = segments === 0;
  segmentsNode.textContent = segments > 0 ? `Скрытые сегменты и субтитры: ${segments}. Они не считаются отдельными роликами.` : '';
  listNode.replaceChildren();
  if (visible.length === 0 && (session?.diagnostics?.length ?? 0) === 0) {
    listNode.append(paragraph('Источники пока не найдены. Запустите воспроизведение или перезагрузите страницу с мониторингом.'));
  }
  for (const candidate of visible) listNode.append(renderCandidate(candidate, session));
  archivedNode.replaceChildren();  const shownArchived = archived.slice(0, 24);
  if (shownArchived.length > 0) {
    archivedNode.append(heading(archived.length > shownArchived.length ? `Прошлая сессия · ${shownArchived.length} из ${archived.length}` : 'Прошлая сессия'));
    for (const candidate of shownArchived) archivedNode.append(renderCandidate(candidate, session));
  }
}

function renderDiagnostic(item: DiagnosticItem): HTMLElement {
  const box = document.createElement('article');
  box.className = 'diagnostic';
  box.dataset.testid = 'diagnostic';
  box.dataset.code = item.code;
  if (item.subject) box.dataset.origin = item.subject;
  box.append(strong(item.title), paragraph(item.detail), paragraph(item.action));
  if (item.code === 'PERMISSION_REQUIRED' && item.subject) {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.testid = 'allow-origin';
    button.dataset.origin = item.subject;
    button.textContent = 'Разрешить доступ';
    button.addEventListener('click', () => {
      const subject = item.subject || '';
      void browser.permissions.request({ origins: [`${subject}/*`] }).then(async (granted) => {
        if (!granted) {
          statusNode.textContent = `Доступ к ${subject} не предоставлен.`;
          return;
        }
        await send({ type: 'MONITOR_ORIGIN', origin: subject, tabId, reload: false });
        await refresh();
      });
    });
    box.append(button);
  }
  return box;
}

function renderCandidate(candidate: Candidate, session: TabSession | undefined): HTMLElement {
  if (candidate.sourceType === 'page') return renderSiteImport(candidate, session);
  const card = document.createElement('article');
  card.className = candidate.archived ? 'card archived' : 'card';
  card.dataset.testid = 'candidate';
  card.dataset.pathname = pathnameOf(candidate.url || '');
  card.dataset.sourceType = candidate.sourceType;
  card.dataset.origins = (candidate.origins ?? []).join(',');
  card.dataset.validation = candidate.validation;
  card.dataset.archived = String(candidate.archived);
  card.dataset.downloadability = candidate.downloadability;
  card.dataset.drm = candidate.drm;
  if (candidate.mimeType) card.dataset.mime = candidate.mimeType;
  if (candidate.durationSec && candidate.durationSec > 0) card.dataset.duration = String(candidate.durationSec);
  if (candidate.contentLength && candidate.contentLength > 0) card.dataset.bytes = String(candidate.contentLength);
  if (candidate.variants && candidate.variants.length > 0) card.dataset.variantCount = String(candidate.variants.length);
  if (candidate.segmentCount && candidate.segmentCount > 0) card.dataset.segmentCount = String(candidate.segmentCount);
  const task = session?.downloads?.find((item) => item.candidateId === candidate.id);
  if (task?.state) card.dataset.downloadState = task.state;
  if (task?.segmentDone != null) card.dataset.segmentDone = String(task.segmentDone);
  if (task?.savedPath) card.dataset.savedPath = task.savedPath;

  const title = document.createElement('h3');
  title.textContent = candidate.title || pathnameOf(candidate.url || '') || candidate.sourceType;
  card.append(title);

  const meta = document.createElement('p');
  meta.className = 'meta';
  meta.textContent = [
    labelFor(candidate),
    candidate.mimeType,
    candidate.width && candidate.height ? `${candidate.width}×${candidate.height}` : '',
  ].filter(Boolean).join(' · ');
  card.append(meta);
  const variants = variantLine(candidate);
  if (variants) card.append(variants);
  const audio = audioLine(candidate);
  if (audio) card.append(audio);
  card.append(renderFacts(candidate));

  const found = document.createElement('p');
  found.className = 'badge';
  found.textContent = `Обнаружено: ${formatOrigins(candidate.origins ?? [])} · уверенность ${candidate.confidence}`;
  card.append(found);

  const link = document.createElement('p');
  link.className = 'meta';
  link.textContent = maskUrl(candidate.url || '');
  card.append(link);

  if (candidate.archived) {
    const past = document.createElement('p');
    past.className = 'meta';
    past.textContent = 'Прошлая сессия страницы';
    card.append(past);
  }

  const problem = problemText(candidate, task, session);
  if (problem) {
    const error = document.createElement('p');
    error.className = problemTone(candidate, task);
    error.dataset.testid = 'candidate-error';
    error.textContent = problem;
    card.append(error);
  }
  if (task?.warning && task.state !== 'failed' && task.state !== 'unsupported' && task.state !== 'cancelled') {
    // Предупреждение — не ошибка: файл скачан целиком. Поэтому отдельный
    // жёлтый блок, а не `candidate-error`.
    card.dataset.warning = task.warning;
    const note = document.createElement('p');
    note.className = 'warning';
    note.dataset.testid = 'candidate-warning';
    note.textContent = task.warning;
    card.append(note);
  }
  if (task && task.state !== 'failed' && task.state !== 'unsupported' && task.state !== 'cancelled') card.append(renderProgress(task));

  if (candidate.sourceType === 'media-source' || (playerKeepsBytes(session?.pageUrl ?? '') && (candidate.url || '').startsWith('blob:'))) {
    const open = document.createElement('button');
    open.type = 'button';
    open.textContent = 'Открыть редактор';
    open.addEventListener('click', () => {
      void openEditor('', 'mse');
    });
    card.append(open);
  }

  if (canDownload(candidate, session)) {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.testid = 'download';
    button.textContent = downloadButtonLabel(task?.state);
    button.disabled = busy(task?.state);
    button.addEventListener('click', () => {
      button.disabled = true;
      void send({ type: 'DOWNLOAD_DIRECT', tabId, candidateId: candidate.id }).then(() => refresh());
    });
    card.append(button);
    if (task && (task.state === 'downloading' || task.state === 'queued' || task.state === 'validating' || task.state === 'retrying')) {
      card.append(cancelButton(task));
    }
  }

  if (canAssemble(candidate)) {
    const choice = variantChoice(candidate);
    if (choice) card.append(choice);
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.testid = 'assemble';
    button.textContent = task?.state === 'failed' ? 'Повторить сборку' : task?.state === 'assembling' ? 'Собираем…' : 'Собрать';
    button.disabled = busy(task?.state);
    button.addEventListener('click', () => {
      button.disabled = true;
      const selected = choice?.value || '';
      void send({ type: 'DOWNLOAD_HLS', tabId, candidateId: candidate.id, variantUrl: selected }).then(() => refresh());
    });
    card.append(button);
  }

  if (canRecord(candidate)) {
    const choice = variantChoice(candidate);
    if (choice) card.append(choice);
    const recording = task?.state === 'assembling';
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.testid = recording ? 'stop-record' : 'record';
    button.textContent = recording ? 'Стоп' : task?.state === 'failed' ? 'Повторить запись' : 'Записать';
    button.disabled = busy(task?.state) && !recording;
    button.addEventListener('click', () => {
      button.disabled = true;
      const selected = choice?.value || '';
      const message = recording
        ? { type: 'STOP_HLS', tabId, taskId: task?.id }
        : { type: 'DOWNLOAD_HLS', tabId, candidateId: candidate.id, variantUrl: selected };
      void send(message).then(() => refresh());
    });
    card.append(button);
  }

  const hints = candidate.diagnosticHints ?? [];
  if (hints.length > 0) {
    const details = document.createElement('details');
    const summary = document.createElement('summary');
    summary.textContent = 'Подробнее';
    details.append(summary);
    for (const hint of hints) details.append(paragraph(hint));
    card.append(details);
  }
  return card;
}

/* ------------------------------------------------------------------ */
/* Площадочный импорт: YouTube и VK через локальный helper             */
/* ------------------------------------------------------------------ */

function renderSiteImport(candidate: Candidate, session: TabSession | undefined): HTMLElement {
  const card = document.createElement('article');
  card.className = candidate.archived ? 'card archived site-card' : 'card site-card';
  card.dataset.testid = 'candidate';
  card.dataset.pathname = pathnameOf(candidate.importUrl || candidate.url || '');
  card.dataset.sourceType = 'page';
  card.dataset.site = candidate.importSite ?? '';
  card.dataset.origins = (candidate.origins ?? []).join(',');
  card.dataset.validation = candidate.validation;
  card.dataset.archived = String(candidate.archived);
  card.dataset.downloadability = candidate.downloadability;
  if (candidate.importUrl) card.dataset.importUrl = candidate.importUrl;

  const task = session?.downloads?.find((item) => item.candidateId === candidate.id);
  if (task?.state) card.dataset.downloadState = task.state;
  if (task?.savedPath) card.dataset.savedPath = task.savedPath;

  const title = document.createElement('h3');
  title.textContent = candidate.title || candidate.importUrl || 'Ролик с площадки';
  card.append(title);

  const meta = document.createElement('p');
  meta.className = 'meta';
  const siteLabel = candidate.importSite === 'youtube' ? 'YouTube' : 'VK Видео';
  meta.textContent = candidate.importUploader
    ? `${siteLabel} · ${candidate.importUploader} · локальный helper`
    : `${siteLabel} · локальный helper · yt-dlp`;
  card.append(meta);

  const facts = document.createElement('p');
  facts.className = 'facts';
  facts.append(
    fact('Длительность', formatDuration(candidate.durationSec) ?? 'нет данных'),
    fact('Способ', 'локальный helper'),
  );
  card.append(facts);

  const link = document.createElement('p');
  link.className = 'meta';
  link.textContent = candidate.importUrl ? maskUrl(candidate.importUrl) : '';
  card.append(link);

  const note = document.createElement('p');
  note.className = 'meta';
  note.textContent = 'Расширение само не разбирает страницу YouTube или VK. Ролик скачивает локальный помощник на вашей машине, расширение только показывает прогресс.';
  card.append(note);

  const choices = candidate.importChoices ?? [];
  const formats = candidate.importFormats ?? [];

  if (choices.length > 0) {
    const qualityBox = document.createElement('div');
    qualityBox.dataset.testid = 'site-quality';
    qualityBox.className = 'site-quality';
    qualityBox.append(buildChoices(candidate, choices, formats, task));
    card.append(qualityBox);
  } else {
    const check = document.createElement('button');
    check.type = 'button';
    check.dataset.testid = 'site-check';
    check.textContent = candidate.importChecked ? 'Проверить снова' : 'Проверить helper и качества';
    check.disabled = busy(task?.state);
    check.addEventListener('click', () => {
      check.disabled = true;
      check.textContent = 'Спрашиваем helper…';
      void send({ type: 'SITE_IMPORT_PROBE', tabId, candidateId: candidate.id }).then(() => refresh());
    });
    card.append(check);
  }

  if (candidate.importError) paintError(card, candidate.importError);

  if (task && task.state !== 'failed' && task.state !== 'unsupported' && task.state !== 'cancelled') card.append(renderProgress(task));
  if (task?.error) {
    const errorNode = document.createElement('p');
    errorNode.className = 'error';
    errorNode.dataset.testid = 'candidate-error';
    errorNode.textContent = `${task.error} ${task.action || ''}`.trim();
    card.append(errorNode);
  }
  if (task && busy(task.state) && task.companionJobId) {
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'secondary';
    cancel.dataset.testid = 'site-cancel';
    cancel.textContent = 'Отменить';
    cancel.addEventListener('click', () => {
      cancel.disabled = true;
      void send({ type: 'SITE_IMPORT_CANCEL', tabId, taskId: task.id }).then(() => refresh());
    });
    card.append(cancel);
  }
  return card;
}

function buildChoices(
  candidate: Candidate,
  choices: QualityChoice[],
  formats: CompanionFormat[],
  task: DownloadTask | undefined,
): HTMLElement {
  const box = document.createElement('div');
  const select = document.createElement('select');
  select.dataset.testid = 'site-quality-select';
  const preferred = defaultChoice(choices);
  for (const choice of choices) {
    const option = document.createElement('option');
    option.value = choiceToken(choice);
    const size = estimateFromFormats(formats, choice.kind === 'video' ? choice.maxHeight : undefined);
    option.textContent = size ? `${choice.label} · ${formatBytes(size)}` : choice.label;
    if (preferred && choiceToken(preferred) === choiceToken(choice)) option.selected = true;
    select.append(option);
  }
  if (task?.companionChoice) select.value = task.companionChoice;
  box.append(select);

  const download = document.createElement('button');
  download.type = 'button';
  download.dataset.testid = 'site-download';
  download.textContent = task?.state === 'failed' ? 'Повторить через helper' : 'Скачать через helper';
  download.disabled = busy(task?.state);
  download.addEventListener('click', () => {
    download.disabled = true;
    download.textContent = 'Передаём задачу helper\'у…';
    void send<{ ok?: boolean; error?: CompanionError }>({
      type: 'SITE_IMPORT_START',
      tabId,
      candidateId: candidate.id,
      choice: select.value,
    }).then(() => refresh());
  });
  box.append(download);
  return box;
}

function paintError(card: HTMLElement, error: CompanionError): void {
  clearErrors(card);
  const view = describeCompanionError(error);
  const box = document.createElement('div');
  box.className = 'site-error';
  box.dataset.testid = 'site-error';
  box.dataset.code = error.code;
  const title = document.createElement('strong');
  title.textContent = view.title;
  const detail = document.createElement('p');
  detail.textContent = view.message;
  const action = document.createElement('p');
  action.className = 'hint';
  action.textContent = view.action;
  box.append(title, detail, action);
  if (error.detail) {
    const technical = document.createElement('details');
    const summary = document.createElement('summary');
    summary.textContent = 'Подробнее';
    const pre = document.createElement('pre');
    pre.textContent = error.detail;
    technical.append(summary, pre);
    box.append(technical);
  }
  card.append(box);
}

function clearErrors(card: HTMLElement): void {
  for (const node of card.querySelectorAll('[data-testid="site-error"]')) node.remove();
}

function variantLine(candidate: Candidate): HTMLElement | null {  if (!candidate.variants?.length) return null;
  const line = document.createElement('p');
  line.className = 'meta';
  line.dataset.testid = 'variants';
  line.textContent = candidate.variants
    .map((variant) => variant.label || (variant.height ? `${variant.height}p` : variant.bandwidth ? `${Math.round(variant.bandwidth / 1000)} кбит/с` : 'вариант'))
    .join(' · ');
  return line;
}

function audioLine(candidate: Candidate): HTMLElement | null {
  const labels = (candidate.audioTracks ?? []).map((track) => track.label || track.language).filter((item): item is string => Boolean(item));
  if (labels.length === 0) return null;
  const line = document.createElement('p');
  line.className = 'meta';
  line.dataset.testid = 'audio-tracks';
  line.textContent = `Аудио: ${labels.join(', ')}`;
  return line;
}

function renderFacts(candidate: Candidate): HTMLElement {
  const row = document.createElement('p');
  row.className = 'facts';
  row.append(
    fact('Длительность', formatDuration(candidate.durationSec) ?? 'нет данных'),
    fact('Размер', formatBytes(candidate.contentLength) ?? 'нет данных'),
  );
  return row;
}

function fact(label: string, value: string): HTMLElement {
  const node = document.createElement('span');
  const name = document.createElement('span');
  name.textContent = label;
  const amount = document.createElement('strong');
  amount.textContent = value;
  node.append(name, amount);
  return node;
}

function renderDownloadBar(session: TabSession | undefined): void {
  const bar = document.querySelector<HTMLElement>('#download-bar');
  const fill = document.querySelector<HTMLElement>('#download-fill');
  const label = document.querySelector<HTMLElement>('#download-label');
  if (!bar || !fill || !label) return;
  const active = (session?.downloads ?? []).filter((task) => busy(task.state));
  if (active.length === 0) {
    bar.hidden = true;
    return;
  }
  const task = active[0]!;
  const view = describeDownload(task);
  bar.hidden = false;
  bar.setAttribute('aria-valuenow', String(view.percent ?? 0));
  fill.style.width = `${view.percent ?? 100}%`;
  fill.classList.toggle('unknown', view.percent == null);
  const extra = active.length > 1 ? ` Ещё загрузок: ${active.length - 1}.` : '';
  label.textContent = `${view.title}. ${view.detail}${extra}`;
}

function renderProgress(task: DownloadTask): HTMLElement {
  if (task.state === 'completed') {
    const ok = document.createElement('p');
    ok.className = 'ok';
    ok.dataset.testid = 'saved-file';
    const saved = `Файл сохранён: ${task.filename || 'загрузка'} (${formatBytes(task.bytesReceived) || 'размер неизвестен'})`;
    ok.textContent = task.action ? `${saved} ${task.action}` : saved;
    return ok;
  }
  const view = describeDownload(task);
  const box = document.createElement('div');
  box.className = task.state === 'failed' || task.state === 'cancelled' ? 'progress failed' : 'progress';
  box.dataset.testid = 'download-progress';
  box.dataset.state = task.state;
  if (task.bytesReceived != null) box.dataset.received = String(task.bytesReceived);
  if (task.totalBytes != null) box.dataset.total = String(task.totalBytes);
  if (view.percent != null) box.dataset.percent = String(view.percent);

  const title = document.createElement('strong');
  title.textContent = view.title;
  const track = document.createElement('div');
  track.className = 'progress-track';
  const fill = document.createElement('div');
  fill.className = view.percent == null ? 'progress-fill unknown' : 'progress-fill';
  fill.style.width = `${view.percent ?? 35}%`;
  track.append(fill);
  const detail = document.createElement('p');
  detail.textContent = view.detail;
  box.append(title, track, detail);
  return box;
}

/** Кнопка отмены для идущей загрузки: прерывает запросы, а не ждёт таймаута. */
function cancelButton(task: DownloadTask): HTMLElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'secondary';
  button.dataset.testid = 'cancel-download';
  button.textContent = 'Отменить';
  button.addEventListener('click', () => {
    button.disabled = true;
    void send({ type: 'CANCEL_DOWNLOAD', tabId, taskId: task.id }).then(() => refresh());
  });
  return button;
}

function variantChoice(candidate: Candidate): HTMLSelectElement | null {
  if (!candidate.variants || candidate.variants.length < 2) return null;
  const select = document.createElement('select');
  select.dataset.testid = 'variant-choice';
  const ranked = [...candidate.variants].sort((left, right) => (right.bandwidth ?? 0) - (left.bandwidth ?? 0));
  for (const variant of ranked) {
    const option = document.createElement('option');
    option.value = variant.url;
    option.textContent = variant.label || (variant.height ? `${variant.height}p` : 'вариант');
    select.append(option);
  }
  return select;
}

function busy(state: DownloadTask['state'] | undefined): boolean {
  return state === 'downloading' || state === 'queued' || state === 'validating' || state === 'verifying' || state === 'paused' || state === 'retrying' || state === 'assembling';
}

function downloadButtonLabel(state: DownloadTask['state'] | undefined): string {
  if (state === 'queued') return 'В очереди…';
  if (state === 'validating') return 'Проверяем…';
  if (state === 'downloading' || state === 'verifying' || state === 'retrying') return 'Скачивается…';
  if (state === 'paused') return 'На паузе';
  if (state === 'failed') return 'Повторить';
  return 'Скачать';
}

function canRecord(candidate: Candidate): boolean {
  return (
    !candidate.archived &&
    !candidate.suppressed &&
    candidate.sourceType === 'hls' &&
    candidate.live === true &&
    candidate.downloadability === 'record-only' &&
    candidate.drm !== 'confirmed' &&
    candidate.drm !== 'suspected' &&
    candidate.validation !== 'forbidden' &&
    candidate.validation !== 'expired' &&
    candidate.validation !== 'not-found'
  );
}

function canAssemble(candidate: Candidate): boolean {
  return (
    !candidate.archived &&
    !candidate.suppressed &&
    candidate.sourceType === 'hls' &&
    candidate.downloadability === 'assemble' &&
    !candidate.live &&
    candidate.drm !== 'confirmed' &&
    candidate.drm !== 'suspected' &&
    candidate.validation !== 'forbidden' &&
    candidate.validation !== 'expired' &&
    candidate.validation !== 'not-found'
  );
}

function canDownload(candidate: Candidate, session: TabSession | undefined): boolean {
  if (
    candidate.archived ||
    candidate.suppressed ||
    candidate.drm === 'confirmed' ||
    candidate.drm === 'suspected' ||
    candidate.validation === 'forbidden' ||
    candidate.validation === 'expired' ||
    candidate.validation === 'not-found'
  ) return false;
  if ((candidate.url || '').startsWith('blob:')) {
    if (candidate.sourceType !== 'blob-file') return false;
    const network = (session?.candidates ?? []).some((item) =>
      !item.archived
      && !item.suppressed
      && (item.url || '').startsWith('http')
      && (item.sourceType === 'hls' || item.sourceType === 'dash' || item.sourceType === 'direct')
      && (item.downloadability === 'direct' || item.downloadability === 'assemble'),
    );
    return !network;
  }
  return candidate.downloadability === 'direct';
}

function problemTone(candidate: Candidate, task: DownloadTask | undefined): string {
  if (task?.error || candidate.validation === 'expired' || candidate.validation === 'forbidden' || candidate.validation === 'not-found' || candidate.validation === 'error') return 'error';
  if (candidate.drm === 'confirmed' || candidate.drm === 'suspected') return 'error';
  return 'hint';
}

function problemText(candidate: Candidate, task: DownloadTask | undefined, session: TabSession | undefined): string {
  if (task?.error) return `${task.error} ${task.action || ''}`.trim();
  if (task && task.state !== 'failed' && task.state !== 'unsupported' && task.state !== 'cancelled') return '';
  if (candidate.validation === 'expired') return 'Ссылка просрочена. Запустите воспроизведение ещё раз, чтобы получить новый адрес.';
  if (candidate.validation === 'forbidden') return `Сервер отклонил доступ${candidate.httpStatus ? ` (HTTP ${candidate.httpStatus})` : ''}. Обновите страницу. Авторизация не обходится.`;
  if (candidate.validation === 'not-found') return 'Файл не найден (HTTP 404). Перезагрузите страницу с мониторингом.';
  if (candidate.validation === 'error') return candidate.diagnosticHints.at(-1) || 'Проверка источника завершилась ошибкой.';
  if (candidate.drm === 'confirmed' || candidate.drm === 'suspected') return 'DRM: прямая загрузка недоступна.';
  if (candidate.live || candidate.diagnosticCodes?.includes('LIVE_WINDOW_ONLY')) {
    return candidate.downloadability === 'record-only'
      ? 'Это прямой эфир. Нажмите «Записать»: в файл попадёт только текущее окно и то, что придёт дальше. Начало передачи уже могло уйти. Отдельный звук и субтитры в файл не встраиваются.'
      : 'Это прямой эфир или скользящее окно. Запись для этого источника в этой версии не делается.';
  }
  if (candidate.sourceType === 'media-source' || (candidate.url || '').startsWith('blob:')) {
    const manifest = session?.candidates.some((item) => !item.archived && !item.suppressed && (item.sourceType === 'hls' || item.sourceType === 'dash'));
    if (manifest) return 'Плеер держит ролик в памяти. Рядом уже найден сетевой манифест.';
    if (candidate.sourceType === 'media-source' || playerKeepsBytes(session?.pageUrl ?? '')) {
      return 'В этом blob нет байтов: плеер держит MediaSource и только рисует кадр. Импорт YouTube в этой сборке выключен до правовой проверки. Нарезать можно свой файл: кнопка ниже открывает редактор, там «Файл…».';
    }
    if (canDownload(candidate, session)) return 'Это файл в памяти страницы. Нажмите «Скачать».';
    return 'Плеер держит ролик в памяти (blob). Это не файл. Перезагрузите с мониторингом и запустите воспроизведение: на части сайтов появится m3u8, mpd или MP4.';
  }
  if (candidate.sourceType === 'hls' && candidate.downloadability === 'assemble') {
    const variants = candidate.variants?.length ? ` Качеств: ${candidate.variants.length}.` : '';
    return `Нажмите «Собрать».${variants} Сегменты скачаются по порядку и склеятся в один файл. Отдельная аудиогруппа и субтитры в него не встраиваются.`;
  }
  if (candidate.downloadability === 'assemble') {
    return 'Манифест DASH найден. Сборка DASH в этой версии ещё не включена.';
  }
  return '';
}

function labelFor(candidate: Candidate): string {
  switch (candidate.sourceType) {
    case 'direct':
      return 'Файл';
    case 'hls':
      return 'HLS';
    case 'dash':
      return 'DASH';
    case 'media-source':
      return 'MediaSource';
    case 'blob-file':
      return 'Blob';
    case 'page':
      return candidate.importSite === 'youtube' ? 'YouTube' : 'VK Видео';
    default:
      return candidate.sourceType;
  }
}

async function grantAccess(reload: boolean): Promise<void> {
  if (!origin || tabId == null) {
    statusNode.textContent = 'Сначала откройте вкладку сайта.';
    return;
  }
  const granted = await browser.permissions.request({ origins: [`${origin}/*`] });
  if (!granted) {
    statusNode.textContent = 'Доступ не предоставлен. Без него расширение не может ни сканировать страницу, ни видеть запросы.';
    return;
  }
  const response = await send<{ error?: string }>({ type: 'MONITOR_ORIGIN', origin, tabId, reload });
  if (response.error) statusNode.textContent = response.error;
  await refresh();
}

async function scan(): Promise<void> {
  if (tabId == null) return;
  if (origin) {
    const allowed = await browser.permissions.contains({ origins: [`${origin}/*`] });
    if (!allowed) {
      await grantAccess(false);
      return;
    }
  }
  const response = await send<{ error?: string }>({ type: 'INJECT_AND_SCAN', tabId });
  if (response.error) statusNode.textContent = response.error;
  window.setTimeout(() => void refresh(), 400);
}

async function copyReport(): Promise<void> {
  if (tabId == null) return;
  const response = await send<{ report?: unknown; error?: string }>({ type: 'GET_REPORT', tabId });
  if (!response.report) {
    statusNode.textContent = response.error || 'Отчёт не собран.';
    return;
  }
  const text = JSON.stringify(response.report, null, 2);
  reportNode.hidden = false;
  reportNode.textContent = text;
  try {
    await navigator.clipboard.writeText(text);
    statusNode.textContent = 'Диагностический отчёт скопирован. Подписи адресов скрыты.';
  } catch {
    statusNode.textContent = 'Буфер обмена недоступен. Отчёт показан ниже, его можно выделить вручную.';
  }
}

function showFailure(error: unknown): void {
  const message = error instanceof Error ? error.message : 'Не удалось показать окно расширения.';
  if (statusNode) statusNode.textContent = message;
}

function openEditor(source: string, notice = ''): Promise<void> {
  return send<{ ok?: boolean; error?: string }>({ type: 'OPEN_EDITOR', tabId, source, notice }).then((response) => {
    if (response?.ok === false && response.error) statusNode.textContent = response.error;
  });
}

async function send<T>(message: Record<string, unknown>): Promise<T> {
  let timer = 0;
  const timeout = new Promise<T>((resolve) => {
    timer = window.setTimeout(() => {
      statusNode.textContent = 'Фоновая страница не отвечает. На странице расширений нажмите «Обновить» у Universal Video Detector.';
      resolve({ ok: false } as T);
    }, 4000);
  });
  try {
    const response = await Promise.race([browser.runtime.sendMessage(message), timeout]);
    window.clearTimeout(timer);
    if (response == null) {
      statusNode.textContent = 'Фоновая страница не ответила. На странице расширений нажмите «Обновить» у Universal Video Detector.';
      return { ok: false } as T;
    }
    return response as T;
  } catch (error) {
    window.clearTimeout(timer);
    statusNode.textContent = error instanceof Error ? error.message : String(error);
    return { ok: false } as T;
  }
}

function paragraph(text: string): HTMLParagraphElement {
  const node = document.createElement('p');
  node.textContent = text;
  return node;
}

function strong(text: string): HTMLElement {
  const node = document.createElement('strong');
  node.textContent = text;
  return node;
}

function heading(text: string): HTMLHeadingElement {
  const node = document.createElement('h2');
  node.textContent = text;
  return node;
}

/* ------------------------------------------------------------------ */
/* Запись потока: панель, таймер, пауза и остановка                     */
/* ------------------------------------------------------------------ */

/** Запись текущей вкладки, если она есть. Иначе — любая активная запись. */
function currentTape(): TapeState | undefined {
  const forTab = tabId != null ? tapes.find((tape) => tape.tabId === tabId && isTapeActive(tape)) : undefined;
  return forTab ?? tapes.find(isTapeActive);
}

function paintRecording(): void {
  const panel = document.querySelector<HTMLElement>('#recording');
  const titleNode = document.querySelector<HTMLElement>('#recording-title');
  const detailNode = document.querySelector<HTMLElement>('#recording-detail');
  const limitNode = document.querySelector<HTMLElement>('#recording-limit');
  const pauseButton = document.querySelector<HTMLButtonElement>('#record-pause');
  const stopButton = document.querySelector<HTMLButtonElement>('#record-stop');
  const startButton = document.querySelector<HTMLButtonElement>('#record-tab');
  const dot = document.querySelector<HTMLElement>('#recording-dot');
  if (!panel || !titleNode || !detailNode || !limitNode || !pauseButton || !stopButton || !startButton) return;

  const tape = currentTape();
  const finished = tapes.find((item) => item.tabId === tabId && item.phase === 'saved');
  const failed = tapes.find((item) => item.tabId === tabId && item.phase === 'failed' && item.error);

  if (!tape) {
    startButton.disabled = tabId == null;
    startButton.textContent = 'Записать вкладку';
    if (finished) {
      panel.hidden = false;
      dot?.classList.add('done');
      titleNode.textContent = describeTape(finished).title;
      detailNode.textContent = describeTape(finished).detail;
      limitNode.hidden = true;
      pauseButton.hidden = true;
      stopButton.hidden = true;
      return;
    }
    if (failed?.error) {
      panel.hidden = false;
      dot?.classList.remove('done');
      dot?.classList.add('failed');
      titleNode.textContent = 'Запись не удалась';
      detailNode.textContent = `${failed.error.message} ${failed.error.action}`.trim();
      limitNode.hidden = true;
      pauseButton.hidden = true;
      stopButton.hidden = true;
      return;
    }
    panel.hidden = true;
    return;
  }

  const view = describeTape(tape);
  panel.hidden = false;
  dot?.classList.remove('done', 'failed');
  dot?.classList.toggle('paused', tape.phase === 'paused');
  titleNode.textContent = view.title;
  detailNode.textContent = view.detail;
  const status = limitStatus(tape);
  limitNode.hidden = !view.limit;
  limitNode.textContent = view.limit || '';
  limitNode.dataset.level = status.level;
  pauseButton.hidden = false;
  stopButton.hidden = false;
  pauseButton.textContent = tape.phase === 'paused' ? 'Продолжить' : 'Пауза';
  pauseButton.disabled = !view.canPause;
  stopButton.disabled = !view.canStop;
  stopButton.textContent = tape.phase === 'finalizing' ? 'Сохраняем…' : 'Стоп и сохранить';
  startButton.disabled = true;
  startButton.textContent = tape.mode === 'hls' ? 'Идёт запись HLS' : 'Идёт запись вкладки';
}

async function startTabRecording(): Promise<void> {
  const button = document.querySelector<HTMLButtonElement>('#record-tab');
  if (button) {
    button.disabled = true;
    button.textContent = 'Запрашиваем поток…';
  }
  const response = await send<{ ok?: boolean; error?: string; action?: string; code?: string; tape?: TapeState }>({
    type: 'RECORD_TAB_START',
    tabId,
  });
  if (response.ok === true) {
    await refresh();
    return;
  }
  // Chrome без активного вызова расширения на вкладке не даёт streamId.
  // Тогда идём через выбор поверхности: это работает и без activeTab.
  if (response.code === 'not-invoked' || response.code === 'unsupported') {
    const viaDisplay = await send<{ ok?: boolean; error?: string; action?: string; code?: string }>({
      type: 'RECORD_TAB_START',
      tabId,
      displayMedia: true,
    });
    if (viaDisplay.ok === true) {
      statusNode.textContent = 'Запись идёт через выбор поверхности. Выберите эту вкладку и включите «Поделиться звуком вкладки».';
      await refresh();
      return;
    }
  }
  // Firefox: tabCapture и offscreen-документа нет. Тогда запись ведёт сама панель.
  const local = await startLocalRecording(response);
  if (!local.ok) {
    statusNode.textContent = [response.error, response.action, local.error].filter(Boolean).join(' ') || 'Запись не началась.';
  }
  await refresh();
}

async function startLocalRecording(previous: { error?: string; action?: string }): Promise<{ ok: boolean; error?: string }> {
  if (tabId == null) return { ok: false, error: 'Откройте вкладку с видео.' };
  const registered = await send<{ ok?: boolean; tape?: TapeState; error?: string }>({ type: 'RECORD_TAB_LOCAL', tabId });
  const tape = registered.tape ?? tapes.find((item) => item.tabId === tabId && isTapeActive(item));
  if (!tape) return { ok: false, error: registered.error ?? previous.error };
  try {
    const started = await startLocalCapture(tape);
    if (started.ok) {
      statusNode.textContent = 'Запись идёт в панели расширения. Держите панель открытой: Firefox останавливает захват вместе с ней.';
      return { ok: true };
    }
    await send({ type: 'RECORD_TAPE_STOP', tapeId: tape.id });
    return { ok: false, error: started.error ?? previous.error };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
