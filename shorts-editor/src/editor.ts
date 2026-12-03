import { exportShort, type MediaOrigin } from './export-short';
import { MAX_SHORTS, MIN_CLIP, captionsAt, clampCaptionY, clampRange, clipLength, liveCaptions, localTimeAt, newId, placeInShort, reorderClips, shortLength, type Clip, type ShortItem } from './model';
import { readProject, writeProject } from './project';
import { canShareFile, isIpadSafari } from './platform';
import { clampFocus, clampZoom, framePlacement, publishFileTag, publishFormat } from './publish';
import { inspectStream, isHlsUrl } from './stream';
import { formatDuration, formatTime } from './time';

type PlayMode = { kind: 'source' } | { kind: 'short'; shortId: string; index: number };
type Drag =
  | { type: 'select'; anchor: number; originX: number }
  | { type: 'trim-selection'; edge: 'start' | 'end' }
  | { type: 'pan-selection' }
  | { type: 'trim-clip'; shortId: string; clipId: string; edge: 'start' | 'end' }
  | { type: 'shift-clip'; shortId: string; clipId: string }
  | { type: 'reorder-clip'; shortId: string; clipId: string }
  | { type: 'scrub-short'; shortId: string; playing: boolean }
  | { type: 'press-clip'; shortId: string; clipId: string; originX: number; originY: number; playing: boolean };

const fileInput = document.querySelector<HTMLInputElement>('#file')!;
const openMenuButton = document.querySelector<HTMLButtonElement>('#open-menu')!;
const openPanel = document.querySelector<HTMLElement>('#open-panel')!;
const openSiteButton = document.querySelector<HTMLButtonElement>('#open-site')!;
const publishSelect = document.querySelector<HTMLSelectElement>('#publish')!;
const video = document.querySelector<HTMLVideoElement>('#video')!;
const player = document.querySelector<HTMLElement>('#player')!;
const cropView = document.querySelector<HTMLElement>('#crop-view')!;
const guideFrame = document.querySelector<HTMLElement>('#guide-frame')!;
const empty = document.querySelector<HTMLElement>('#empty')!;
const emptyText = document.querySelector<HTMLElement>('#empty-text')!;
const playButton = document.querySelector<HTMLButtonElement>('#play')!;
const clock = document.querySelector<HTMLElement>('#clock')!;
const originalHost = document.querySelector<HTMLElement>('#original')!;
const markInButton = document.querySelector<HTMLButtonElement>('#mark-in')!;
const markOutButton = document.querySelector<HTMLButtonElement>('#mark-out')!;
const addButton = document.querySelector<HTMLButtonElement>('#add-clip')!;
const selectionLabel = document.querySelector<HTMLElement>('#selection-label')!;
const statusNode = document.querySelector<HTMLElement>('#status')!;
const exportProgress = document.querySelector<HTMLElement>('#export-progress')!;
const exportFill = document.querySelector<HTMLElement>('#export-fill')!;
const timeline = document.querySelector<HTMLElement>('#timeline')!;
const tracks = document.querySelector<HTMLElement>('#tracks')!;
const workspace = document.querySelector<HTMLElement>('#workspace')!;
const editorPane = document.querySelector<HTMLElement>('#editor-pane')!;
const splitHandle = document.querySelector<HTMLElement>('#split')!;
const guideButton = document.querySelector<HTMLButtonElement>('#guide')!;
const zoomOutButton = document.querySelector<HTMLButtonElement>('#zoom-out')!;
const zoomInButton = document.querySelector<HTMLButtonElement>('#zoom-in')!;
const fitButton = document.querySelector<HTMLButtonElement>('#fit')!;
const saveAllButton = document.querySelector<HTMLButtonElement>('#save-all')!;
const keepButton = document.querySelector<HTMLButtonElement>('#keep-file')!;
const volumeInput = document.querySelector<HTMLInputElement>('#volume')!;
const volumeReadout = document.querySelector<HTMLElement>('#volume-readout')!;
const zoomReadout = document.querySelector<HTMLElement>('#zoom-readout')!;
const focusXInput = document.querySelector<HTMLInputElement>('#focus-x')!;
const focusYInput = document.querySelector<HTMLInputElement>('#focus-y')!;
const zoomInput = document.querySelector<HTMLInputElement>('#zoom')!;
const centerFrameButton = document.querySelector<HTMLButtonElement>('#center-frame')!;
const captionText = document.querySelector<HTMLInputElement>('#caption-text')!;
const captionSpan = document.querySelector<HTMLInputElement>('#caption-span')!;
const captionY = document.querySelector<HTMLInputElement>('#caption-y')!;
const addCaptionButton = document.querySelector<HTMLButtonElement>('#add-caption')!;
const captionList = document.querySelector<HTMLElement>('#caption-list')!;
const captionLayer = document.querySelector<HTMLElement>('#captions')!;

let file: File | null = null;
let sourceUrl = '';
let siteSource = '';
let objectUrl = '';
type PreviewHls = {
  destroy: () => void;
};

let hlsPlayer: PreviewHls | null = null;
let duration = 0;
let shorts: ShortItem[] = [];
let activeShortId = '';
let selection: { start: number; end: number } | null = null;
let selectedClipId: string | null = null;
let pps = 8;
let guide = true;
let playMode: PlayMode = { kind: 'source' };
let drag: Drag | null = null;
let filmstrip: string[] = [];
let filmToken = 0;
let exportAbort: AbortController | null = null;
let readyFile: File | null = null;

export function mountEditor(): void {
  fileInput.addEventListener('change', () => {
    openPanel.hidden = true;
    openMenuButton.setAttribute('aria-expanded', 'false');
    const next = fileInput.files?.[0];
    if (next) void openFile(next);
  });
  openMenuButton.addEventListener('click', () => {
    const open = openPanel.hidden;
    openPanel.hidden = !open;
    openMenuButton.setAttribute('aria-expanded', String(open));
  });
  openSiteButton.addEventListener('click', () => {
    openPanel.hidden = true;
    openMenuButton.setAttribute('aria-expanded', 'false');
    if (!siteSource) {
      status('Ролик с вкладки не передан. В плагине нажмите «Нарезать» у найденного видео.');
      return;
    }
    void openStream(siteSource);
  });
  document.addEventListener('pointerdown', (event) => {
    const target = event.target as Node | null;
    if (!openPanel.hidden && target && !openMenuButton.contains(target) && !openPanel.contains(target)) {
      openPanel.hidden = true;
      openMenuButton.setAttribute('aria-expanded', 'false');
    }
  });
  publishSelect.addEventListener('change', () => layoutPlayer());
  playButton.addEventListener('click', () => toggleSource());
  markInButton.addEventListener('click', () => markIn());
  markOutButton.addEventListener('click', () => markOut());
  addButton.addEventListener('click', () => addSelectionToActive());
  guideButton.addEventListener('click', () => {
    guide = !guide;
    guideButton.setAttribute('aria-pressed', String(guide));
    layoutPlayer();
  });
  zoomOutButton.addEventListener('click', () => setZoom(pps / 1.4));
  zoomInButton.addEventListener('click', () => setZoom(pps * 1.4));
  fitButton.addEventListener('click', () => fitTimeline());
  saveAllButton.addEventListener('click', () => void saveAll());
  keepButton.addEventListener('click', () => void shareReadyFile());
  volumeInput.addEventListener('input', () => {
    const clip = selectedClip();
    if (!clip) return;
    clip.volume = Number(volumeInput.value) / 100;
    volumeReadout.textContent = `${volumeInput.value}%`;
    const label = tracks.querySelector(`[data-clip-id="${clip.id}"] b`);
    if (label) label.textContent = clipTitle(clip);
    applyPreviewVolume();
  });
  volumeInput.addEventListener('change', () => remember());
  for (const input of [focusXInput, focusYInput, zoomInput]) {
    input.addEventListener('input', () => {
      const clip = framingClip();
      if (!clip) return;
      clip.focusX = Number(focusXInput.value) / 100;
      clip.focusY = Number(focusYInput.value) / 100;
      clip.zoom = Number(zoomInput.value) / 100;
      zoomReadout.textContent = `${zoomInput.value}%`;
      layoutFrame();
    });
    input.addEventListener('change', () => remember());
  }
  centerFrameButton.addEventListener('click', () => centerFrame());
  cropView.addEventListener('pointerdown', onFrameDrag);
  addCaptionButton.addEventListener('click', () => addCaption());
  captionY.addEventListener('input', () => moveCaption());
  captionY.addEventListener('change', () => remember());
  document.querySelector<HTMLInputElement>('#sticker-file')?.addEventListener('change', (event) => {
    const input = event.currentTarget as HTMLInputElement;
    const next = input.files?.[0];
    if (next) void addSticker(next);
    input.value = '';
  });
  document.querySelector('#sticker-clear')?.addEventListener('click', () => {
    const item = activeShort();
    if (!item?.sticker) return;
    delete item.sticker;
    layoutSticker();
    remember();
    render();
  });
  for (const input of [stickerX(), stickerY(), stickerScale()]) {
    input?.addEventListener('input', () => {
      const item = activeShort();
      if (!item?.sticker || !input) return;
      item.sticker.x = Number(stickerX()?.value) / 100;
      item.sticker.y = Number(stickerY()?.value) / 100;
      item.sticker.scale = Number(stickerScale()?.value) / 100;
      layoutSticker();
    });
    input?.addEventListener('change', () => remember());
  }
  splitHandle.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    splitHandle.setPointerCapture(event.pointerId);
    const move = (next: PointerEvent) => resizeEditor(next.clientX);
    const stop = () => {
      splitHandle.removeEventListener('pointermove', move);
      splitHandle.removeEventListener('pointerup', stop);
      localStorage.setItem('shorts-editor:pane', editorPane.style.width);
    };
    splitHandle.addEventListener('pointermove', move);
    splitHandle.addEventListener('pointerup', stop);
  });
  const savedPane = localStorage.getItem('shorts-editor:pane');
  if (savedPane) editorPane.style.width = savedPane;
  video.addEventListener('loadedmetadata', () => {
    duration = Number.isFinite(video.duration) ? video.duration : 0;
    if (hasMedia()) hideOpening();
    fitTimeline();
    setEnabled(true);
    void buildFilmstrip();
    layoutPlayer();
  });
  video.addEventListener('canplay', () => {
    if (hasMedia()) hideOpening();
  });
  video.addEventListener('error', () => {
    showEmpty('Ролик не открылся. Выберите другой файл через «Открыть» → «Файл…».');
  });
  video.addEventListener('play', () => syncPlaybackButtons());
  video.addEventListener('pause', () => syncPlaybackButtons());
  video.addEventListener('ended', () => { playMode = { kind: 'source' }; });
  window.addEventListener('keydown', onKey);
  window.addEventListener('resize', layoutPlayer);
  for (const host of [timeline, originalHost]) {
    host.addEventListener('pointerdown', onPointerDown);
    host.addEventListener('pointermove', onPointerMove);
    host.addEventListener('pointerup', onPointerUp);
    host.addEventListener('pointercancel', onPointerUp);
  }
  player.addEventListener('dragover', (event) => {
    event.preventDefault();
    document.body.classList.add('dragover');
  });
  player.addEventListener('dragleave', () => document.body.classList.remove('dragover'));
  player.addEventListener('drop', (event) => {
    event.preventDefault();
    document.body.classList.remove('dragover');
    const next = event.dataTransfer?.files?.[0];
    if (next && next.type.startsWith('video/')) void openFile(next);
  });
  requestAnimationFrame(tick);
  render();
  const params = new URLSearchParams(location.search);
  const incoming = params.get('source');
  if (incoming) {
    siteSource = incoming;
    showOpening('Открываю ролик…');
    void openStream(incoming);
  } else if (params.get('notice') === 'mse') {
    showEmpty('С этой страницы ролик не приходит: у плеера нет файла. Выберите свой файл через «Открыть» → «Файл…» или перетащите его на плеер.');
  } else {
    showEmpty('Ролик ещё не выбран. Нажмите «Открыть» → «Файл…» или перетащите файл на плеер.');
  }
}

function hasMedia(): boolean {
  return file != null || sourceUrl !== '';
}

function mediaLabel(): string {
  if (file) return file.name;
  if (!sourceUrl) return '';
  try {
    return new URL(sourceUrl).pathname.split('/').pop() || sourceUrl;
  } catch {
    return sourceUrl;
  }
}

function projectAnchor(): File | null {
  if (file) return file;
  if (!sourceUrl) return null;
  return new File([], sourceUrl, { lastModified: 0 });
}

function releasePreview(): void {
  if (hlsPlayer) {
    hlsPlayer.destroy();
    hlsPlayer = null;
  }
  if (objectUrl.startsWith('blob:')) URL.revokeObjectURL(objectUrl);
  objectUrl = '';
  clearFilmstrip();
}

function clearFilmstrip(): void {
  for (const url of filmstrip) {
    if (url.startsWith('blob:')) URL.revokeObjectURL(url);
  }
  filmstrip = [];
}

function resetTimeline(anchor: File, opened: string, restored: string): void {
  filmToken += 1;
  clearFilmstrip();
  selection = null;
  selectedClipId = null;
  playMode = { kind: 'source' };
  const saved = readProject(anchor);
  if (saved) {
    shorts = saved;
    activeShortId = shorts[0]?.id ?? '';
    status(restored);
  } else {
    shorts = [1, 2, 3].map((index) => ({ id: newId(), title: `Шорт ${index}`, clips: [], captions: [] }));
    activeShortId = shorts[0]?.id ?? '';
    status(opened);
  }
  render();
}

async function openFile(next: File): Promise<void> {
  releasePreview();
  file = next;
  sourceUrl = '';
  showOpening(`Открываю «${next.name}»…`);
  objectUrl = URL.createObjectURL(next);
  video.src = objectUrl;
  resetTimeline(next, `Открыт «${next.name}». Отметьте вход и выход и положите фрагмент на полосу шортса.`, `Вернул нарезку для «${next.name}».`);
}

async function openStream(raw: string): Promise<void> {
  const url = raw.trim();
  if (!/^https?:\/\//i.test(url)) {
    showEmpty('Нужен адрес потока, который начинается с http или https.');
    return;
  }
  showOpening('Проверяю поток…');
  const verdict = await inspectStream(url);
  if (verdict === 'encrypted') {
    showEmpty('Этот поток зашифрован. Редактор его не открывает.');
    return;
  }
  if (verdict === 'live') {
    showEmpty('Это прямой эфир. Сначала запишите его в плагине и откройте готовый файл.');
    return;
  }
  releasePreview();
  file = null;
  sourceUrl = url;
  objectUrl = url;
  showOpening('Открываю ролик…');
  if (isHlsUrl(url) && verdict === 'ok') {
    await attachHls(url);
  } else {
    video.src = url;
  }
  const anchor = projectAnchor();
  if (!anchor) return;
  const label = mediaLabel();
  resetTimeline(
    anchor,
    verdict === 'unread'
      ? `Открываю «${label}». Если картинки нет, сайт не отдаёт поток редактору.`
      : `Открыт поток «${label}». Отметьте вход и выход по ходу просмотра.`,
    `Вернул нарезку для «${label}».`,
  );
}

function stickerX(): HTMLInputElement | null {
  return document.querySelector('#sticker-x');
}
function stickerY(): HTMLInputElement | null {
  return document.querySelector('#sticker-y');
}
function stickerScale(): HTMLInputElement | null {
  return document.querySelector('#sticker-scale');
}

function moveCaption(): void {
  const item = activeShort();
  if (!item) return;
  const y = clampCaptionY(Number(captionY.value) / 100);
  for (const caption of item.captions) caption.y = y;
  paintCaptionLayer();
}

function currentFormat() {
  return publishFormat(publishSelect.value);
}

function mediaOrigin(): MediaOrigin | null {
  if (file) return { file };
  if (sourceUrl) return { url: sourceUrl };
  return null;
}

function setEnabled(enabled: boolean): void {
  for (const button of [playButton, markInButton, markOutButton, addButton, zoomOutButton, zoomInButton, fitButton]) {
    button.disabled = !enabled;
  }
  saveAllButton.disabled = !enabled || !shorts.some((item) => item.clips.length > 0);
}

function activeShort(): ShortItem | undefined {
  return shorts.find((item) => item.id === activeShortId) ?? shorts[0];
}

function markIn(): void {
  if (!hasMedia()) return;
  const start = video.currentTime || 0;
  const end = selection && selection.end > start + MIN_CLIP ? selection.end : Math.min(duration, start + 2);
  selection = clampRange(start, Math.max(end, start + MIN_CLIP), duration);
  render();
}

function markOut(): void {
  if (!hasMedia()) return;
  const end = video.currentTime || 0;
  const start = selection && selection.start < end - MIN_CLIP ? selection.start : Math.max(0, end - 2);
  selection = clampRange(start, end, duration);
  render();
}

function addSelectionTo(shortId: string): void {
  const range = selection;
  const target = shorts.find((item) => item.id === shortId);
  if (!range || !target) {
    status('Сначала отметьте вход и выход на дорожке оригинала.');
    return;
  }
  target.clips.push({ id: newId(), start: range.start, end: range.end, volume: 1, focusX: 0.5, focusY: 0.5, zoom: 1 });
  activeShortId = target.id;
  selectedClipId = target.clips[target.clips.length - 1]?.id ?? null;
  remember();
  status(`Фрагмент ${formatTime(range.start)}–${formatTime(range.end)} добавлен в «${target.title}».`);
  render();
}

function addSelectionToActive(): void {
  const current = activeShort();
  if (current) addSelectionTo(current.id);
}

function toggleSource(): void {
  if (!hasMedia()) return;
  if (!video.paused) {
    video.pause();
    return;
  }
  playMode = { kind: 'source' };
  void video.play();
}

function playShort(shortId: string): void {
  const item = shorts.find((entry) => entry.id === shortId);
  if (!item || item.clips.length === 0) return;
  if (playMode.kind === 'short' && playMode.shortId === shortId && !video.paused) {
    video.pause();
    return;
  }
  activeShortId = shortId;
  playMode = { kind: 'short', shortId, index: 0 };
  video.currentTime = item.clips[0]?.start ?? 0;
  void video.play();
  render();
}

function tick(): void {
  if (hasMedia() && playMode.kind === 'short' && !video.paused && drag?.type !== 'scrub-short' && drag?.type !== 'press-clip' && drag?.type !== 'reorder-clip') advanceShort();
  movePlayheads();
  updateClock();
  applyPreviewVolume();
  paintCaptionLayer();
  layoutFrame();
  syncFrameControls();
  requestAnimationFrame(tick);
}

function advanceShort(): void {
  const mode = playMode;
  if (mode.kind !== 'short') return;
  const item = shorts.find((entry) => entry.id === mode.shortId);
  const clip = item?.clips[mode.index];
  if (!item || !clip) {
    playMode = { kind: 'source' };
    video.pause();
    return;
  }
  if (video.currentTime < clip.end - 0.04) return;
  const next = item.clips[mode.index + 1];
  if (!next) {
    playMode = { kind: 'source' };
    video.pause();
    return;
  }
  playMode = { kind: 'short', shortId: item.id, index: mode.index + 1 };
  video.currentTime = next.start;
}

function previewClock(): { time: number; length: number } {
  const mode = playMode;
  if (mode.kind === 'short') {
    const item = shorts.find((entry) => entry.id === mode.shortId);
    const length = item ? shortLength(item) : 0;
    if (item && length > 0) return { time: localTimeAt(item, mode.index, video.currentTime), length };
  }
  return { time: hasMedia() ? video.currentTime : 0, length: duration };
}

function updateClock(): void {
  const { time, length } = previewClock();
  clock.textContent = `${formatTime(time)} / ${formatTime(length)}`;
  if (!selection) {
    selectionLabel.textContent = 'Отметьте вход и выход по ходу просмотра.';
    return;
  }
  selectionLabel.textContent = `Фрагмент ${formatTime(selection.start)}–${formatTime(selection.end)} · ${formatDuration(selection.end - selection.start)}`;
}

function render(): void {
  const scroll = timeline.scrollLeft;
  tracks.replaceChildren();
  originalHost.replaceChildren();
  if (!hasMedia()) {
    const note = document.createElement('p');
    note.className = 'muted original-empty';
    note.textContent = 'Оригинал появится под видео';
    originalHost.append(note);
    setEnabled(false);
    syncInspector();
    return;
  }
  originalHost.append(renderOriginal());
  for (const item of shorts) tracks.append(renderShort(item));
  if (shorts.length < MAX_SHORTS) {
    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'add-short';
    add.textContent = 'Добавить шорт';
    add.addEventListener('click', () => {
      const created = { id: newId(), title: `Шорт ${shorts.length + 1}`, clips: [], captions: [] };
      shorts.push(created);
      activeShortId = created.id;
      remember();
      render();
    });
    tracks.append(add);
  }
  timeline.scrollLeft = scroll;
  movePlayheads();
  updateClock();
  layoutPlayer();
  syncInspector();
  saveAllButton.disabled = !shorts.some((item) => item.clips.length > 0) || exportAbort != null;
}

function renderOriginal(): HTMLElement {
  const wrap = document.createElement('div');
  wrap.className = 'original-track';
  const head = document.createElement('div');
  head.className = 'original-head';
  const title = document.createElement('strong');
  title.textContent = 'Оригинал';
  const meta = document.createElement('span');
  meta.className = 'muted';
  meta.textContent = hasMedia() ? `${mediaLabel()} · ${formatDuration(duration)}` : '';
  head.append(title, meta);
  const scroll = document.createElement('div');
  scroll.className = 'original-scroll';
  const track = lane('original', originalWidth(), (box) => {
    box.setAttribute('aria-label', 'Дорожка оригинала');
    if (filmstrip.length > 0) {
      const film = document.createElement('div');
      film.className = 'film';
      for (const url of filmstrip) {
        const image = document.createElement('img');
        image.src = url;
        image.alt = '';
        film.append(image);
      }
      box.append(film);
    }
    drawTicks(box);
    if (selection) box.append(rangeBlock('selection', selection.start, selection.end, 'Фрагмент'));
    const playhead = document.createElement('div');
    playhead.className = 'playhead';
    playhead.dataset.playhead = 'source';
    box.append(playhead);
  });
  scroll.append(track);
  wrap.append(head, scroll);
  return wrap;
}

function renderShort(item: ShortItem): HTMLElement {
  const row = document.createElement('div');
  row.className = item.id === activeShortId ? 'row active' : 'row';
  row.dataset.shortId = item.id;
  const label = document.createElement('div');
  label.className = 'label';
  const title = document.createElement('input');
  title.value = item.title;
  title.setAttribute('aria-label', 'Название шортса');
  title.addEventListener('change', () => {
    item.title = title.value.trim() || item.title;
    remember();
  });
  const actions = document.createElement('div');
  actions.className = 'row-actions';
  const watch = document.createElement('button');
  watch.type = 'button';
  watch.textContent = playMode.kind === 'short' && playMode.shortId === item.id && !video.paused ? 'Пауза' : 'Смотреть';
  watch.dataset.watch = item.id;
  watch.disabled = item.clips.length === 0;
  watch.addEventListener('click', () => playShort(item.id));
  const save = document.createElement('button');
  save.type = 'button';
  save.textContent = 'Скачать';
  save.disabled = item.clips.length === 0 || exportAbort != null;
  save.addEventListener('click', () => void saveOne(item));
  actions.append(watch, save);
  if (shorts.length > 1) {
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = 'Убрать';
    remove.addEventListener('click', () => {
      shorts = shorts.filter((entry) => entry.id !== item.id);
      if (activeShortId === item.id) activeShortId = shorts[0]?.id ?? '';
      remember();
      render();
    });
    actions.append(remove);
  }
  const meta = document.createElement('span');
  meta.className = 'muted';
  meta.textContent = item.clips.length === 0 ? 'Пусто' : `${item.clips.length} фрагм. · ${formatDuration(shortLength(item))}`;
  title.addEventListener('focus', () => {
    activeShortId = item.id;
  });
  label.append(title, actions, meta);
  const width = Math.max(originalWidth(), shortWidth(item) + 48);
  row.append(label, lane(item.id, width, (box) => {
    if (item.clips.length === 0) {
      const hint = document.createElement('div');
      hint.className = 'drop-hint';
      hint.textContent = 'Перетащите фрагмент сюда';
      box.append(hint);
    }
    let cursor = 0;
    for (const clip of item.clips) {
      const block = rangeBlock('clip', cursor, cursor + clipLength(clip), clipTitle(clip));
      block.dataset.clipId = clip.id;
      block.dataset.shortId = item.id;
      if (clip.id === selectedClipId) block.classList.add('selected');
      box.append(block);
      cursor += clipLength(clip);
    }
    for (const [index, caption] of liveCaptions(item).entries()) {
      const note = document.createElement('div');
      note.className = 'note';
      note.style.left = `${caption.start * pps}px`;
      note.style.width = `${Math.max(12, (caption.end - caption.start) * pps)}px`;
      note.style.bottom = `${2 + index * 16}px`;
      note.textContent = caption.text;
      box.append(note);
    }
    const head = document.createElement('div');
    head.className = 'playhead';
    head.dataset.playhead = 'short';
    head.hidden = playMode.kind !== 'short' || playMode.shortId !== item.id;
    box.append(head);
  }));
  return row;
}

function lane(id: string, width: number, fill: (box: HTMLElement) => void): HTMLElement {
  const box = document.createElement('div');
  box.className = 'lane';
  box.dataset.lane = id;
  box.style.width = `${Math.max(width, 240)}px`;
  fill(box);
  return box;
}

function rangeBlock(kind: 'selection' | 'clip', start: number, end: number, text: string): HTMLElement {
  const block = document.createElement('div');
  block.className = kind;
  block.dataset.role = kind;
  block.style.left = `${start * pps}px`;
  block.style.width = `${Math.max(12, (end - start) * pps)}px`;
  const label = document.createElement('b');
  label.textContent = text;
  const startHandle = document.createElement('div');
  startHandle.className = 'handle start';
  startHandle.dataset.edge = 'start';
  const endHandle = document.createElement('div');
  endHandle.className = 'handle end';
  endHandle.dataset.edge = 'end';
  block.append(label, startHandle, endHandle);
  return block;
}

function drawTicks(box: HTMLElement): void {
  let step = 0.5;
  const nice = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1200];
  for (const candidate of nice) {
    if (candidate * pps >= 80) {
      step = candidate;
      break;
    }
    step = candidate;
  }
  while (duration / step > 240) step *= 2;
  for (let time = 0; time < duration; time += step) {
    const tick = document.createElement('div');
    tick.className = 'tick';
    tick.style.left = `${time * pps}px`;
    const text = document.createElement('span');
    text.textContent = formatTime(time);
    tick.append(text);
    box.append(tick);
  }
}

function originalWidth(): number {
  return Math.max(240, duration * pps + 24);
}

function shortWidth(item: ShortItem): number {
  return Math.max(48, shortLength(item) * pps);
}

function movePlayheads(): void {
  const source = originalHost.querySelector<HTMLElement>('[data-playhead="source"]');
  if (source) {
    const x = (hasMedia() ? video.currentTime : 0) * pps;
    source.style.left = `${x}px`;
    const scroll = source.closest<HTMLElement>('.original-scroll');
    if (scroll && !video.paused && drag?.type !== 'select') {
      const left = scroll.scrollLeft;
      const right = left + scroll.clientWidth;
      if (x < left + 24 || x > right - 24) scroll.scrollLeft = Math.max(0, x - scroll.clientWidth / 2);
    }
  }
  const mode = playMode;
  for (const head of tracks.querySelectorAll<HTMLElement>('[data-playhead="short"]')) {
    const rowId = head.closest<HTMLElement>('[data-short-id]')?.dataset.shortId;
    const active = mode.kind === 'short' && rowId === mode.shortId;
    head.hidden = !active;
    if (!active || mode.kind !== 'short') continue;
    const item = shorts.find((entry) => entry.id === mode.shortId);
    if (!item) continue;
    head.style.left = `${localTimeAt(item, mode.index, video.currentTime) * pps}px`;
  }
}

function seekShort(shortId: string, localTime: number, playing: boolean): void {
  const item = shorts.find((entry) => entry.id === shortId);
  if (!item) return;
  const place = placeInShort(item, localTime);
  if (!place) return;
  markActive(shortId);
  playMode = { kind: 'short', shortId, index: place.index };
  if (Math.abs(video.currentTime - place.sourceTime) > 0.03) video.currentTime = place.sourceTime;
  if (playing) {
    if (video.paused) void video.play();
  } else if (!video.paused) {
    video.pause();
  }
  movePlayheads();
  updateClock();
  applyPreviewVolume();
  paintCaptionLayer();
}

function markActive(shortId: string): void {
  const changed = activeShortId !== shortId;
  activeShortId = shortId;
  for (const row of tracks.querySelectorAll<HTMLElement>('[data-short-id]')) {
    row.classList.toggle('active', row.dataset.shortId === shortId);
  }
  if (changed) syncInspector();
}

function markSelected(clipId: string | null): void {
  selectedClipId = clipId;
  for (const node of tracks.querySelectorAll<HTMLElement>('[data-clip-id]')) {
    node.classList.toggle('selected', node.dataset.clipId === clipId);
  }
  syncInspector();
}

function onPointerDown(event: PointerEvent): void {
  if (!hasMedia() || event.button !== 0) return;
  const target = event.target as HTMLElement;
  if (target.closest('.label') || target.closest('button') || target.closest('input')) return;
  const laneBox = target.closest<HTMLElement>('.lane');
  if (!laneBox) return;
  const host = event.currentTarget as HTMLElement;
  host.setPointerCapture(event.pointerId);
  const edge = target.dataset.edge === 'start' || target.dataset.edge === 'end' ? target.dataset.edge : null;
  const clipNode = target.closest<HTMLElement>('[data-clip-id]');
  const role = target.closest<HTMLElement>('[data-role]')?.dataset.role;
  if (edge && role === 'selection' && selection) {
    drag = { type: 'trim-selection', edge };
    return;
  }
  if (edge && clipNode?.dataset.clipId && clipNode.dataset.shortId) {
    selectedClipId = clipNode.dataset.clipId;
    drag = { type: 'trim-clip', shortId: clipNode.dataset.shortId, clipId: clipNode.dataset.clipId, edge };
    return;
  }
  if (clipNode?.dataset.clipId && clipNode.dataset.shortId) {
    const shortId = clipNode.dataset.shortId;
    markSelected(clipNode.dataset.clipId);
    clipNode.classList.add('dragging');
    drag = {
      type: 'press-clip',
      shortId,
      clipId: clipNode.dataset.clipId,
      originX: event.clientX,
      originY: event.clientY,
      playing: !video.paused,
    };
    return;
  }
  if (role === 'selection') {
    drag = { type: 'pan-selection' };
    return;
  }
  if (laneBox.dataset.lane === 'original') {
    const time = timeAt(laneBox, event.clientX);
    playMode = { kind: 'source' };
    video.currentTime = time;
    drag = { type: 'select', anchor: time, originX: event.clientX };
    selection = null;
    render();
    host.setPointerCapture(event.pointerId);
    return;
  }
  const laneId = laneBox.dataset.lane;
  if (!laneId) return;
  const item = shorts.find((entry) => entry.id === laneId);
  if (!item || item.clips.length === 0) {
    markActive(laneId);
    return;
  }
  drag = { type: 'scrub-short', shortId: laneId, playing: !video.paused };
  seekShort(laneId, localAt(laneBox, event.clientX, shortLength(item)), !video.paused);
}

function onPointerMove(event: PointerEvent): void {
  if (!drag || !hasMedia()) return;
  if (drag.type === 'trim-clip') {
    const laneBox = tracks.querySelector<HTMLElement>(`[data-lane="${drag.shortId}"]`);
    if (!laneBox) return;
    const time = timeAt(laneBox, event.clientX);
    const current = drag;
    const item = shorts.find((entry) => entry.id === current.shortId);
    const clip = item?.clips.find((entry) => entry.id === current.clipId);
    if (!item || !clip) return;
    const next = current.edge === 'start'
      ? clampRange(time, clip.end, duration)
      : clampRange(clip.start, time, duration);
    if (!next) return;
    clip.start = next.start;
    clip.end = next.end;
    paintClip(item, clip);
    return;
  }
  const original = originalHost.querySelector<HTMLElement>('[data-lane="original"]');
  if (!original) return;
  const time = timeAt(original, event.clientX);
  if (drag.type === 'select') {
    const next = clampRange(drag.anchor, time, duration);
    const created = selection == null && next != null;
    if (next) selection = next;
    if (created) render();
    paintSelection();
    updateClock();
    return;
  }
  if (drag.type === 'trim-selection' && selection) {
    const next = drag.edge === 'start'
      ? clampRange(time, selection.end, duration)
      : clampRange(selection.start, time, duration);
    if (next) selection = next;
    paintSelection();
    updateClock();
    return;
  }
  if (drag.type === 'pan-selection') highlightDrop(event.clientX, event.clientY);
  if (drag.type === 'press-clip') {
    const dx = event.clientX - drag.originX;
    const dy = event.clientY - drag.originY;
    if (Math.hypot(dx, dy) < 8) return;
    if (Math.abs(dy) > Math.abs(dx)) {
      drag = { type: 'shift-clip', shortId: drag.shortId, clipId: drag.clipId };
      highlightDrop(event.clientX, event.clientY);
      return;
    }
    drag = { type: 'reorder-clip', shortId: drag.shortId, clipId: drag.clipId };
    moveClipInside(drag.shortId, drag.clipId, event.clientX);
    return;
  }
  if (drag.type === 'reorder-clip') {
    moveClipInside(drag.shortId, drag.clipId, event.clientX);
    return;
  }
  if (drag.type === 'shift-clip') {
    highlightDrop(event.clientX, event.clientY);
    return;
  }
  if (drag.type === 'scrub-short') scrubShort(drag.shortId, event.clientX, drag.playing);
}

function onPointerUp(event: PointerEvent): void {
  if (!drag) return;
  const current = drag;
  drag = null;
  for (const node of tracks.querySelectorAll('.dragging')) node.classList.remove('dragging');
  if (current.type === 'select' && Math.abs(event.clientX - current.originX) < 6) {
    selection = null;
    render();
    return;
  }
  if (current.type === 'pan-selection') {
    const shortId = shortAt(event.clientX, event.clientY);
    clearDrop();
    if (shortId) addSelectionTo(shortId);
    return;
  }
  if (current.type === 'press-clip') {
    scrubShort(current.shortId, event.clientX, current.playing);
    return;
  }
  if (current.type === 'scrub-short') {
    scrubShort(current.shortId, event.clientX, current.playing);
    return;
  }
  if (current.type === 'reorder-clip') {
    moveClipInside(current.shortId, current.clipId, event.clientX);
    remember();
    render();
    return;
  }
  if (current.type === 'shift-clip') {
    const destination = shortAt(event.clientX, event.clientY);
    clearDrop();
    const item = shorts.find((entry) => entry.id === current.shortId);
    const clip = item?.clips.find((entry) => entry.id === current.clipId);
    if (item && clip && destination && destination !== item.id) {
      item.clips = item.clips.filter((entry) => entry.id !== clip.id);
      shorts.find((entry) => entry.id === destination)?.clips.push(clip);
      activeShortId = destination;
    } else if (item && clip) {
      moveClipInside(item.id, clip.id, event.clientX);
    }
    remember();
    render();
    return;
  }
  if (current.type === 'trim-clip') remember();
  render();
}

function paintSelection(): void {
  const block = originalHost.querySelector<HTMLElement>('[data-role="selection"]');
  if (!block || !selection) return;
  block.style.left = `${selection.start * pps}px`;
  block.style.width = `${Math.max(12, (selection.end - selection.start) * pps)}px`;
}

function paintClip(item: ShortItem, clip: Clip): void {
  const block = tracks.querySelector<HTMLElement>(`[data-clip-id="${clip.id}"]`);
  if (!block) return;
  let cursor = 0;
  for (const entry of item.clips) {
    if (entry.id === clip.id) break;
    cursor += clipLength(entry);
  }
  block.style.left = `${cursor * pps}px`;
  block.style.width = `${Math.max(12, clipLength(clip) * pps)}px`;
  const label = block.querySelector('b');
  if (label) label.textContent = clipTitle(clip);
}

function moveClipInside(shortId: string, clipId: string, clientX: number): void {
  const item = shorts.find((entry) => entry.id === shortId);
  const laneBox = tracks.querySelector<HTMLElement>(`[data-lane="${shortId}"]`);
  if (!item || !laneBox) return;
  const rect = laneBox.getBoundingClientRect();
  const localTime = Math.max(0, (clientX - rect.left) / pps);
  const next = reorderClips(item.clips, clipId, localTime);
  const changed = next.some((clip, index) => clip.id !== item.clips[index]?.id);
  if (!changed) return;
  item.clips = next;
  let cursor = 0;
  for (const clip of item.clips) {
    const block = tracks.querySelector<HTMLElement>(`[data-clip-id="${clip.id}"]`);
    if (block) {
      block.style.left = `${cursor * pps}px`;
      block.style.width = `${Math.max(12, clipLength(clip) * pps)}px`;
    }
    cursor += clipLength(clip);
  }
  if (playMode.kind === 'short' && playMode.shortId === item.id) {
    const source = video.currentTime;
    const index = item.clips.findIndex((clip) => source >= clip.start - 0.02 && source <= clip.end + 0.02);
    if (index >= 0) playMode = { kind: 'short', shortId: item.id, index };
  }
}

function timeAt(laneBox: HTMLElement, clientX: number): number {
  const rect = laneBox.getBoundingClientRect();
  return Math.max(0, Math.min(duration, (clientX - rect.left) / pps));
}

function localAt(laneBox: HTMLElement, clientX: number, limit: number): number {
  const rect = laneBox.getBoundingClientRect();
  return Math.max(0, Math.min(limit, (clientX - rect.left) / pps));
}

function scrubShort(shortId: string, clientX: number, playing: boolean): void {
  const laneBox = tracks.querySelector<HTMLElement>(`[data-lane="${shortId}"]`);
  const item = shorts.find((entry) => entry.id === shortId);
  if (!laneBox || !item) return;
  seekShort(shortId, localAt(laneBox, clientX, shortLength(item)), playing);
}

function shortAt(x: number, y: number): string | null {
  const element = document.elementFromPoint(x, y);
  return element?.closest<HTMLElement>('[data-short-id]')?.dataset.shortId ?? null;
}

function highlightDrop(x: number, y: number): void {
  const id = shortAt(x, y);
  for (const row of tracks.querySelectorAll<HTMLElement>('[data-short-id]')) {
    row.classList.toggle('drop', row.dataset.shortId === id);
  }
}

function clearDrop(): void {
  for (const row of tracks.querySelectorAll('.drop')) row.classList.remove('drop');
}

function setZoom(next: number): void {
  pps = Math.max(1, Math.min(160, next));
  render();
}

function fitTimeline(): void {
  const hostWidth = originalHost.clientWidth || player.clientWidth || timeline.clientWidth;
  const width = Math.max(240, hostWidth - 4);
  pps = duration > 0 ? Math.max(1, Math.min(80, width / duration)) : 8;
  render();
}

function resizeEditor(clientX: number): void {
  const bounds = workspace.getBoundingClientRect();
  const width = Math.max(280, Math.min(bounds.width - 280, clientX - bounds.left));
  editorPane.style.width = `${width}px`;
  layoutPlayer();
}

function layoutPlayer(): void {
  layoutGuide();
  layoutFrame();
  layoutCaptionLayer();
}

function layoutGuide(): void {
  const format = currentFormat();
  if (format.width > 0 || !guide || !hasMedia() || !video.videoWidth) {
    guideFrame.hidden = true;
    return;
  }
  const ratio = 9 / 16;
  const rect = video.getBoundingClientRect();
  const host = player.getBoundingClientRect();
  const scale = Math.min(rect.width / video.videoWidth, rect.height / video.videoHeight);
  const contentWidth = video.videoWidth * scale;
  const contentHeight = video.videoHeight * scale;
  const contentLeft = rect.left - host.left + (rect.width - contentWidth) / 2;
  const contentTop = rect.top - host.top + (rect.height - contentHeight) / 2;
  const frameWidth = Math.min(contentWidth, contentHeight * ratio);
  const frameHeight = frameWidth / ratio;
  guideFrame.hidden = false;
  guideFrame.style.left = `${contentLeft + (contentWidth - frameWidth) / 2}px`;
  guideFrame.style.top = `${contentTop + (contentHeight - frameHeight) / 2}px`;
  guideFrame.style.width = `${frameWidth}px`;
  guideFrame.style.height = `${frameHeight}px`;
}

function layoutFrame(): void {
  if (!video.videoWidth || !video.videoHeight) {
    cropView.classList.add('full');
    return;
  }
  const format = currentFormat();
  const social = format.width > 0;
  cropView.classList.toggle('full', !social);
  const bounds = player.getBoundingClientRect();
  let viewWidth = bounds.width;
  let viewHeight = bounds.height;
  if (social) {
    const ratio = format.width / format.height;
    viewHeight = viewWidth / ratio;
    if (viewHeight > bounds.height) {
      viewHeight = bounds.height;
      viewWidth = viewHeight * ratio;
    }
    cropView.style.left = `${(bounds.width - viewWidth) / 2}px`;
    cropView.style.top = `${(bounds.height - viewHeight) / 2}px`;
    cropView.style.width = `${viewWidth}px`;
    cropView.style.height = `${viewHeight}px`;
  } else {
    cropView.style.left = '0';
    cropView.style.top = '0';
    cropView.style.width = '100%';
    cropView.style.height = '100%';
  }
  const clip = framingClip();
  const place = framePlacement(
    video.videoWidth,
    video.videoHeight,
    viewWidth,
    viewHeight,
    clampFocus(clip?.focusX),
    clampFocus(clip?.focusY),
    clampZoom(clip?.zoom),
  );
  video.style.left = `${place.x}px`;
  video.style.top = `${place.y}px`;
  video.style.width = `${place.width}px`;
  video.style.height = `${place.height}px`;
  layoutSticker();
}

function framingClip(): Clip | undefined {
  if (playMode.kind === 'short') {
    const mode = playMode;
    const item = shorts.find((entry) => entry.id === mode.shortId);
    return item?.clips[mode.index] ?? selectedClip();
  }
  return selectedClip();
}

function syncFrameControls(): void {
  const clip = framingClip();
  const enabled = Boolean(clip && hasMedia());
  focusXInput.disabled = !enabled;
  focusYInput.disabled = !enabled;
  zoomInput.disabled = !enabled;
  centerFrameButton.disabled = !enabled;
  if (!clip) {
    zoomReadout.textContent = 'выберите фрагмент';
    return;
  }
  if (document.activeElement !== focusXInput) focusXInput.value = String(Math.round(clampFocus(clip.focusX) * 100));
  if (document.activeElement !== focusYInput) focusYInput.value = String(Math.round(clampFocus(clip.focusY) * 100));
  if (document.activeElement !== zoomInput) zoomInput.value = String(Math.round(clampZoom(clip.zoom) * 100));
  zoomReadout.textContent = `${zoomInput.value}%`;
}

function centerFrame(): void {
  const clip = framingClip();
  if (!clip) return;
  clip.focusX = 0.5;
  clip.focusY = 0.5;
  layoutFrame();
  syncFrameControls();
  remember();
}

function onFrameDrag(event: PointerEvent): void {
  const clip = framingClip();
  if (!clip || event.button !== 0) return;
  const originX = event.clientX;
  const originY = event.clientY;
  const startX = clampFocus(clip.focusX);
  const startY = clampFocus(clip.focusY);
  cropView.setPointerCapture(event.pointerId);
  const move = (next: PointerEvent): void => {
    const viewWidth = cropView.clientWidth;
    const viewHeight = cropView.clientHeight;
    const place = framePlacement(video.videoWidth, video.videoHeight, viewWidth, viewHeight, startX, startY, clampZoom(clip.zoom));
    const spanX = place.width - viewWidth;
    const spanY = place.height - viewHeight;
    if (Math.abs(spanX) > 1) clip.focusX = clampFocus(startX - (next.clientX - originX) / spanX);
    if (Math.abs(spanY) > 1) clip.focusY = clampFocus(startY - (next.clientY - originY) / spanY);
    layoutFrame();
    syncFrameControls();
  };
  const stop = (): void => {
    cropView.removeEventListener('pointermove', move);
    cropView.removeEventListener('pointerup', stop);
    remember();
  };
  cropView.addEventListener('pointermove', move);
  cropView.addEventListener('pointerup', stop);
}

async function buildFilmstrip(): Promise<void> {
  if (!objectUrl || (sourceUrl && isHlsUrl(sourceUrl))) return;
  const token = ++filmToken;
  const preview = document.createElement('video');
  preview.src = objectUrl;
  preview.muted = true;
  await once(preview, 'loadedmetadata');
  const count = 5;
  const canvas = document.createElement('canvas');
  canvas.width = 112;
  canvas.height = 63;
  const context = canvas.getContext('2d', { alpha: false });
  if (!context || !preview.duration) {
    preview.src = '';
    return;
  }
  const frames: string[] = [];
  for (let index = 0; index < count; index += 1) {
    if (token !== filmToken) {
      revokeFrames(frames);
      preview.src = '';
      return;
    }
    preview.currentTime = (preview.duration * (index + 0.5)) / count;
    await once(preview, 'seeked');
    context.drawImage(preview, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.6));
    if (blob) frames.push(URL.createObjectURL(blob));
  }
  preview.src = '';
  if (token !== filmToken) {
    revokeFrames(frames);
    return;
  }
  clearFilmstrip();
  filmstrip = frames;
  render();
}

function revokeFrames(frames: string[]): void {
  for (const url of frames) URL.revokeObjectURL(url);
}

async function attachHls(url: string): Promise<void> {
  const module = await import('hls.js');
  const Factory = module.default;
  if (!Factory.isSupported()) {
    video.src = url;
    return;
  }
  const player = new Factory({
    enableWorker: false,
    capLevelToPlayerSize: true,
    maxBufferLength: 8,
    maxMaxBufferLength: 12,
    backBufferLength: 8,
  });
  hlsPlayer = player;
  player.loadSource(url);
  player.attachMedia(video);
  player.on(Factory.Events.ERROR, (_event: string, data: { fatal?: boolean }) => {
    if (data.fatal) showEmpty('Поток не воспроизводится. Сайт может запрещать чтение из редактора.');
  });
}

function once(node: HTMLVideoElement, event: 'loadedmetadata' | 'seeked'): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => {
      node.removeEventListener(event, finish);
      resolve();
    };
    node.addEventListener(event, finish);
  });
}

function onKey(event: KeyboardEvent): void {
  const target = event.target as HTMLElement | null;
  if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return;
  if (!hasMedia()) return;
  if (event.code === 'Space') {
    event.preventDefault();
    toggleSource();
  } else if (event.key === 'i' || event.key === 'I') {
    markIn();
  } else if (event.key === 'o' || event.key === 'O') {
    markOut();
  } else if (event.key === 'Enter') {
    addSelectionToActive();
  } else if (event.key === 'Delete' || event.key === 'Backspace') {
    removeSelectedClip();
  } else if (/^[1-9]$/.test(event.key)) {
    const item = shorts[Number(event.key) - 1];
    if (item) {
      activeShortId = item.id;
      render();
    }
  }
}

function removeSelectedClip(): void {
  if (!selectedClipId) return;
  for (const item of shorts) {
    const next = item.clips.filter((clip) => clip.id !== selectedClipId);
    if (next.length !== item.clips.length) {
      item.clips = next;
      selectedClipId = null;
      remember();
      render();
      return;
    }
  }
}

async function saveOne(item: ShortItem): Promise<void> {
  const media = mediaOrigin();
  if (!media || item.clips.length === 0 || exportAbort) return;
  exportAbort = new AbortController();
  render();
  showProgress(0, `Собираем «${item.title}»…`);
  let blob: Blob | null = null;
  let notice = '';
  try {
    const result = await exportShort(media, item, currentFormat(), (progress) => {
      showProgress(progress.ratio, `«${item.title}»: ${progress.label}, ${Math.round(progress.ratio * 100)}%`);
    }, exportAbort.signal);
    blob = result.blob;
    notice = result.notice ?? '';
  } catch (error) {
    status(errorText(error));
  } finally {
    exportAbort = null;
    hideProgress();
    render();
  }
  if (blob) await presentFile(blob, fileName(item, shorts.indexOf(item)), item.title, notice);
}

async function saveAll(): Promise<void> {
  if (!mediaOrigin() || exportAbort) return;
  const ready = shorts.filter((item) => item.clips.length > 0);
  if (ready.length === 0) return;
  const picker = window.showDirectoryPicker?.bind(window);
  if (!picker || isIpadSafari()) {
    await saveOne(ready[0]!);
    if (ready.length > 1) {
      status(isIpadSafari()
        ? 'Первый ролик собран. Нажмите «В Файлы», остальные сохраните кнопкой на полосе.'
        : 'Браузер сохраняет по одному файлу. Скачайте остальные кнопкой на полосе.');
    }
    return;
  }
  let directory: FileSystemDirectoryHandle;
  try {
    directory = await picker({ mode: 'readwrite' });
  } catch {
    status('Сохранение отменено.');
    return;
  }
  exportAbort = new AbortController();
  showProgress(0, `Собираем 1 из ${ready.length}…`);
  render();
  try {
    for (const [index, item] of ready.entries()) {
      const origin = mediaOrigin();
      if (!origin) return;
      const result = await exportShort(origin, item, currentFormat(), (progress) => {
        const ratio = (index + progress.ratio) / ready.length;
        showProgress(ratio, `«${item.title}» ${index + 1}/${ready.length}: ${Math.round(progress.ratio * 100)}%`);
      }, exportAbort.signal);
      const handle = await directory.getFileHandle(fileName(item, shorts.indexOf(item)), { create: true });
      const writable = await handle.createWritable();
      await writable.write(result.blob);
      await writable.close();
    }
    status(`Сохранено файлов: ${ready.length}.`);
  } catch (error) {
    status(errorText(error));
  } finally {
    exportAbort = null;
    hideProgress();
    render();
  }
}

async function presentFile(blob: Blob, name: string, title: string, notice = ''): Promise<void> {
  const shared = new File([blob], name, { type: 'video/mp4' });
  const extra = notice ? ` ${notice}` : '';
  if (isIpadSafari()) {
    readyFile = shared;
    keepButton.hidden = false;
    status(`«${title}» собран. Нажмите «В Файлы», чтобы сохранить ролик.${extra}`);
    return;
  }
  if (canShareFile(shared)) {
    try {
      await navigator.share({ files: [shared], title });
      status(`«${title}» передан в «Поделиться».`);
      return;
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') {
        status('Сохранение отменено.');
        return;
      }
    }
  }
  downloadBlob(blob, name);
  status(`«${title}» сохранён.${extra}`);
}

async function shareReadyFile(): Promise<void> {
  const ready = readyFile;
  if (!ready) return;
  try {
    await navigator.share({ files: [ready], title: ready.name });
    status('Файл передан в «Поделиться». Его можно сохранить в «Файлы».');
    readyFile = null;
    keepButton.hidden = true;
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      status('Отправка отменена. Нажмите «В Файлы» ещё раз, когда будете готовы.');
      return;
    }
    downloadBlob(ready, ready.name);
    status('Лист «Поделиться» недоступен. Браузер открыл сохранение файла.');
  }
}

function downloadBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 15_000);
}

function fileName(item: ShortItem, index: number): string {
  const clean = item.title.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '') || 'short';
  const tag = publishFileTag(currentFormat());
  return `${String(index + 1).padStart(2, '0')}-${clean}${tag ? `-${tag}` : ''}.mp4`;
}

function errorText(error: unknown): string {
  if (error instanceof DOMException && error.name === 'AbortError') return 'Сборка отменена.';
  return error instanceof Error ? error.message : 'Не удалось собрать файл.';
}

function status(text: string): void {
  statusNode.textContent = text;
}

function showOpening(text: string): void {
  empty.hidden = false;
  empty.classList.remove('settled');
  emptyText.textContent = text;
  status(text);
}

function showEmpty(text: string): void {
  empty.hidden = false;
  empty.classList.add('settled');
  emptyText.textContent = text;
  status(text);
}

function hideOpening(): void {
  empty.hidden = true;
}

function showProgress(ratio: number, label: string): void {
  exportProgress.hidden = false;
  exportProgress.setAttribute('aria-valuenow', String(Math.round(ratio * 100)));
  exportFill.style.width = `${Math.max(0, Math.min(100, ratio * 100))}%`;
  status(label);
}

function hideProgress(): void {
  exportProgress.hidden = true;
  exportFill.style.width = '0';
}

function clipTitle(clip: Clip): string {
  const loud = clip.volume < 0.995 ? ` · ${Math.round(clip.volume * 100)}%` : '';
  return `${formatTime(clip.start)}–${formatTime(clip.end)}${loud}`;
}

function selectedClip(): Clip | undefined {
  for (const item of shorts) {
    const clip = item.clips.find((entry) => entry.id === selectedClipId);
    if (clip) return clip;
  }
  return undefined;
}

function syncPlaybackButtons(): void {
  playButton.textContent = video.paused ? 'Смотреть' : 'Пауза';
  for (const button of tracks.querySelectorAll<HTMLButtonElement>('[data-watch]')) {
    const playing = playMode.kind === 'short' && playMode.shortId === button.dataset.watch && !video.paused;
    button.textContent = playing ? 'Пауза' : 'Смотреть';
  }
}

function applyPreviewVolume(): void {
  const mode = playMode;
  if (mode.kind !== 'short') {
    video.volume = 1;
    return;
  }
  const item = shorts.find((entry) => entry.id === mode.shortId);
  video.volume = item?.clips[mode.index]?.volume ?? 1;
}

function paintCaptionLayer(): void {
  captionLayer.replaceChildren();
  layoutCaptionLayer();
  const mode = playMode;
  if (mode.kind !== 'short') return;
  const item = shorts.find((entry) => entry.id === mode.shortId);
  if (!item) return;
  const local = localTimeAt(item, mode.index, video.currentTime);
  for (const caption of captionsAt(liveCaptions(item), local)) {
    const line = document.createElement('p');
    line.className = 'caption';
    line.style.top = `${clampCaptionY(caption.y) * 100}%`;
    line.textContent = caption.text;
    captionLayer.append(line);
  }
}

function layoutCaptionLayer(): void {
  if (!hasMedia() || !video.videoWidth) {
    captionLayer.hidden = true;
    return;
  }
  captionLayer.hidden = false;
  if (currentFormat().width > 0) {
    captionLayer.style.left = '0';
    captionLayer.style.top = '0';
    captionLayer.style.width = '100%';
    captionLayer.style.height = '100%';
    return;
  }
  const rect = video.getBoundingClientRect();
  const host = cropView.getBoundingClientRect();
  const scale = Math.min(rect.width / video.videoWidth, rect.height / video.videoHeight);
  const contentWidth = video.videoWidth * scale;
  const contentHeight = video.videoHeight * scale;
  captionLayer.hidden = false;
  captionLayer.style.left = `${rect.left - host.left + (rect.width - contentWidth) / 2}px`;
  captionLayer.style.top = `${rect.top - host.top + (rect.height - contentHeight) / 2}px`;
  captionLayer.style.width = `${contentWidth}px`;
  captionLayer.style.height = `${contentHeight}px`;
}

function syncInspector(): void {
  const clip = selectedClip();
  const current = activeShort();
  const ready = Boolean(hasMedia() && current && current.clips.length > 0);
  volumeInput.disabled = !clip;
  volumeInput.value = String(Math.round((clip?.volume ?? 1) * 100));
  volumeReadout.textContent = clip ? `${volumeInput.value}%` : 'выберите фрагмент';
  syncFrameControls();
  captionText.disabled = !ready;
  captionY.disabled = !ready;
  captionSpan.disabled = !ready;
  addCaptionButton.disabled = !ready;
  captionList.replaceChildren();
  if (!current) return;
  for (const caption of current.captions) captionList.append(captionRow(current, caption));
}

function captionRow(item: ShortItem, caption: ShortItem['captions'][number]): HTMLElement {
  const row = document.createElement('div');
  row.className = 'caption-row';
  const text = document.createElement('input');
  text.value = caption.text;
  text.setAttribute('aria-label', 'Текст надписи');
  text.addEventListener('change', () => {
    caption.text = text.value.trim() || caption.text;
    remember();
    render();
  });
  const whole = document.createElement('input');
  whole.type = 'checkbox';
  whole.checked = caption.span === 'all';
  whole.setAttribute('aria-label', 'На весь шортс');
  const length = Math.max(shortLength(item), 0);
  const start = document.createElement('input');
  start.type = 'number';
  start.min = '0';
  start.step = '0.1';
  start.disabled = caption.span === 'all';
  start.value = (caption.span === 'all' ? 0 : caption.start).toFixed(1);
  start.setAttribute('aria-label', 'Появление, секунды');
  const end = document.createElement('input');
  end.type = 'number';
  end.min = '0';
  end.step = '0.1';
  end.disabled = caption.span === 'all';
  end.value = (caption.span === 'all' ? length : caption.end).toFixed(1);
  end.setAttribute('aria-label', 'Исчезновение, секунды');
  const commitTimes = (): void => {
    const nextStart = Math.max(0, Number(start.value) || 0);
    const nextEnd = Math.max(nextStart + 0.1, Number(end.value) || nextStart + 0.1);
    caption.span = undefined;
    caption.start = nextStart;
    caption.end = nextEnd;
    remember();
    render();
  };
  start.addEventListener('change', commitTimes);
  end.addEventListener('change', commitTimes);
  whole.addEventListener('change', () => {
    if (whole.checked) {
      caption.span = 'all';
      caption.start = 0;
      caption.end = Math.max(shortLength(item), 0.2);
    } else {
      const total = Math.max(shortLength(item), 0.4);
      caption.span = undefined;
      caption.start = 0;
      caption.end = Math.min(total, 2.5);
    }
    remember();
    render();
  });
  const wholeLabel = document.createElement('label');
  wholeLabel.className = 'check';
  wholeLabel.append(whole, document.createTextNode('Весь'));
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.textContent = 'Убрать';
  remove.addEventListener('click', () => {
    item.captions = item.captions.filter((entry) => entry.id !== caption.id);
    remember();
    render();
  });
  row.append(text, wholeLabel, start, end, remove);
  return row;
}

function addCaption(): void {
  const item = activeShort();
  const text = captionText.value.trim();
  const length = item ? shortLength(item) : 0;
  if (!item || length <= 0) {
    status('Сначала положите фрагмент на шорт.');
    return;
  }
  if (!text) {
    status('Введите текст надписи.');
    return;
  }
  const y = clampCaptionY(Number(captionY.value) / 100);
  if (captionSpan.checked) {
    item.captions.push({ id: newId(), text, start: 0, end: length, y, span: 'all' });
    status(`Надпись стоит на всём «${item.title}», на всех фрагментах.`);
  } else {
    let start = Math.max(0, Math.min(length, currentLocal(item)));
    let end = Math.min(length, start + 2.5);
    if (end - start < 0.4) {
      end = length;
      start = Math.max(0, end - 2.5);
    }
    item.captions.push({ id: newId(), text, start, end, y });
    status(`Надпись с ${formatTime(start)} по ${formatTime(end)}. Время можно поправить в списке.`);
  }
  captionText.value = '';
  remember();
  render();
}

function currentLocal(item: ShortItem): number {
  if (playMode.kind === 'short' && playMode.shortId === item.id) {
    return localTimeAt(item, playMode.index, video.currentTime);
  }
  return 0;
}

async function addSticker(file: File): Promise<void> {
  const item = activeShort();
  if (!item || item.clips.length === 0) {
    status('Сначала положите фрагмент на шорт.');
    return;
  }
  if (file.type !== 'image/png' || file.size > 2_000_000) {
    status('Нужна картинка PNG не больше 2 МБ.');
    return;
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  const png = bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
  if (!png) {
    status('Файл не похож на PNG.');
    return;
  }
  const href = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(new Blob([bytes], { type: 'image/png' }));
  });
  const image = new Image();
  image.src = href;
  await image.decode();
  item.sticker = {
    href,
    x: 0.5,
    y: 0.2,
    scale: 0.28,
    aspect: image.naturalWidth > 0 ? image.naturalHeight / image.naturalWidth : 1,
  };
  remember();
  status('Картинка добавлена. Прозрачный фон сохранится в файле.');
  layoutSticker();
  render();
}

function layoutSticker(): void {
  const image = document.querySelector<HTMLImageElement>('#sticker');
  const item = activeShort();
  const clear = document.querySelector<HTMLButtonElement>('#sticker-clear');
  if (!image) return;
  if (!item?.sticker) {
    image.hidden = true;
    image.removeAttribute('src');
    if (clear) clear.hidden = true;
    return;
  }
  image.hidden = false;
  if (image.src !== item.sticker.href) image.src = item.sticker.href;
  if (clear) clear.hidden = false;
  const hostWidth = cropView.clientWidth || player.clientWidth;
  const hostHeight = cropView.clientHeight || player.clientHeight;
  const width = hostWidth * item.sticker.scale;
  const height = width * item.sticker.aspect;
  image.style.width = `${width}px`;
  image.style.height = `${height}px`;
  image.style.left = `${hostWidth * item.sticker.x - width / 2}px`;
  image.style.top = `${hostHeight * item.sticker.y - height / 2}px`;
  const x = stickerX();
  const y = stickerY();
  const scale = stickerScale();
  if (x && document.activeElement !== x) x.value = String(Math.round(item.sticker.x * 100));
  if (y && document.activeElement !== y) y.value = String(Math.round(item.sticker.y * 100));
  if (scale && document.activeElement !== scale) scale.value = String(Math.round(item.sticker.scale * 100));
}

function remember(): void {
  const anchor = projectAnchor();
  if (!anchor) return;
  writeProject(anchor, shorts);
}

declare global {
  interface Window {
    showDirectoryPicker?: (options?: { mode?: 'read' | 'readwrite' }) => Promise<FileSystemDirectoryHandle>;
  }
}
