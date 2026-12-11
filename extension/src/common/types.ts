import type { CompanionError, CompanionFormat, QualityChoice } from './site-import';

export type SourceType =
  | 'direct'
  | 'hls'
  | 'dash'
  | 'blob-file'
  | 'media-source'
  | 'webrtc'
  | 'websocket'
  | 'screen-recording'
  | 'page'
  | 'unknown';

export type DetectionOrigin =
  | 'dom'
  | 'metadata'
  | 'player-config'
  | 'inline-state'
  | 'webrequest'
  | 'resource-timing'
  | 'fetch-hook'
  | 'xhr-hook'
  | 'iframe'
  | 'site-adapter'
  | 'manual';

/** `companion` — нужен локальный helper: расширение само такой ролик не скачает. */
export type Downloadability = 'direct' | 'assemble' | 'record-only' | 'companion' | 'unsupported' | 'unknown';

export type ValidationState = 'unverified' | 'valid' | 'expired' | 'forbidden' | 'not-found' | 'error';

export type DrmState = 'none' | 'suspected' | 'confirmed' | 'unknown';

export type DiagnosticCode =
  | 'NO_MEDIA_DOM'
  | 'WAITING_FOR_PLAYBACK'
  | 'PERMISSION_REQUIRED'
  | 'HOOK_ATTACHED_TOO_LATE'
  | 'MANIFEST_DETECTED'
  | 'BLOB_MSE'
  | 'DRM_PROTECTED'
  | 'EXPIRED_LINK'
  | 'HTTP_401_403'
  | 'HTTP_404'
  | 'NETWORK_ERROR'
  | 'CORS_OR_HEADER_RESTRICTION'
  | 'AUDIO_VIDEO_SEPARATE'
  | 'DOWNLOAD_LIMITATION'
  | 'LIVE_WINDOW_ONLY'
  | 'SITE_IMPORT_AVAILABLE';

export type Variant = {
  id: string;
  url: string;
  width?: number;
  height?: number;
  bandwidth?: number;
  codecs?: string;
  container?: string;
  audioGroup?: string;
  subtitleGroup?: string;
  label?: string;
};

export type SubtitleTrack = {
  url: string;
  language?: string;
  label?: string;
  format?: string;
};

export type AudioTrack = {
  url?: string;
  language?: string;
  label?: string;
  channels?: string;
};

export type CandidateRole = 'segment' | 'subtitle' | 'variant';

export type Candidate = {
  id: string;
  tabId: number;
  frameId: number;
  pageUrl: string;
  frameUrl?: string;
  url?: string;
  sourceType: SourceType;
  origins: DetectionOrigin[];
  title?: string;
  poster?: string;
  mimeType?: string;
  durationSec?: number;
  width?: number;
  height?: number;
  codecs?: string;
  variants?: Variant[];
  subtitles?: SubtitleTrack[];
  audioTracks?: AudioTrack[];
  drm: DrmState;
  downloadability: Downloadability;
  validation: ValidationState;
  confidence: number;
  firstSeenAt: number;
  lastSeenAt: number;
  diagnosticHints: string[];
  diagnosticCodes: DiagnosticCode[];
  httpStatus?: number;
  contentLength?: number;
  archived: boolean;
  suppressed: boolean;
  sawCurrentSrc: boolean;
  filenameHint?: string;
  role?: CandidateRole;
  segmentCount?: number;
  live?: boolean;
  /** Площадочный источник: сюда кладётся ссылка на страницу ролика. */
  importSite?: 'youtube' | 'vk';
  importId?: string;
  importUrl?: string;
  /** Результат пробы helper'а: переживает перерисовку popup'а. */
  importFormats?: CompanionFormat[];
  importChoices?: QualityChoice[];
  importError?: CompanionError;
  importUploader?: string;
  importChecked?: boolean;
};

export type DiagnosticItem = {
  code: DiagnosticCode;
  title: string;
  detail: string;
  action: string;
  subject?: string;
};

export type DownloadPhase =
  | 'discovered'
  | 'validating'
  /** Задача принята, но ждёт свободного места в очереди загрузок. */
  | 'queued'
  | 'ready'
  | 'downloading'
  | 'assembling'
  | 'remuxing'
  | 'verifying'
  | 'completed'
  | 'paused'
  | 'retrying'
  | 'failed'
  | 'cancelled'
  | 'unsupported';

export type DownloadTask = {
  id: string;
  candidateId: string;
  state: DownloadPhase;
  filename?: string;
  savedPath?: string;
  /** Запись потока: связанная tape, активное время и признак остановки по пределу. */
  tapeId?: string;
  recording?: boolean;
  recordActiveMs?: number;
  recordPaused?: boolean;
  recordLimit?: 'time' | 'size';
  recordNotice?: string;
  bytesReceived?: number;
  totalBytes?: number;
  expectedBytes?: number;
  error?: string;
  action?: string;
  /**
   * Замечание к уже сохранённому файлу: он целый, но что-то пошло иначе.
   * Не ошибка и не повод считать загрузку неудачной.
   */
  warning?: string;
  browserDownloadId?: number;
  segmentDone?: number;
  segmentTotal?: number;
  /** Задача helper'а и выбранное качество для площадочного источника. */
  companionJobId?: string;
  companionChoice?: string;
  updatedAt: number;
};

export type InaccessibleFrame = {
  url: string;
  origin: string;
  reason: string;
};

export type PermissionGap = {
  origin: string;
  reason: string;
  /** `download` — с этого домена идёт сам файл, а не встроенный плеер. */
  kind?: 'download';
};

export type TabSession = {
  tabId: number;
  pageUrl: string;
  documentTitle?: string;
  sessionId: string;
  documentTimeOrigin: number;
  hookLate: boolean;
  topScanned: boolean;
  hasEmptyMediaElement: boolean;
  inaccessibleFrames: InaccessibleFrame[];
  permissionGaps: PermissionGap[];
  candidates: Candidate[];
  downloads: DownloadTask[];
  overflow: boolean;
  updatedAt: number;
  diagnostics: DiagnosticItem[];
};

export type RawObservation = {
  url?: string;
  origin: DetectionOrigin;
  via: string;
  mimeType?: string;
  title?: string;
  poster?: string;
  durationSec?: number;
  width?: number;
  height?: number;
  fromCurrentSrc?: boolean;
  isBlob?: boolean;
  mse?: boolean;
  drm?: DrmState;
  subtitleTracks?: SubtitleTrack[];
  httpStatus?: number;
  linkExpired?: boolean;
  contentLength?: number;
  contentLengthExact?: boolean;
  filenameHint?: string;
  extraOrigins?: DetectionOrigin[];
  variants?: Variant[];
  audioTracks?: AudioTrack[];
  live?: boolean;
};

export type ScanBatch = {
  pageUrl: string;
  frameUrl: string;
  hookLate: boolean;
  documentTitle: string;
  hasEmptyMediaElement: boolean;
  observations: RawObservation[];
  inaccessibleFrames: InaccessibleFrame[];
};

export type NetworkObservation = {
  tabId: number;
  frameId: number;
  url: string;
  mimeType?: string;
  httpStatus?: number;
  error?: string;
  redirectUrl?: string;
  contentLength?: number;
  linkExpired?: boolean;
  filenameHint?: string;
};

export const MAX_CANDIDATES = 2000;
export const JSON_SCAN_LIMIT = 2 * 1024 * 1024;
export const API_BODY_LIMIT = 512 * 1024;
export const OBSERVER_DEBOUNCE_MS = 350;
