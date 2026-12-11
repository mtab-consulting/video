import { buildDiagnostics } from '../common/diagnostics';
import { MAX_CANDIDATES } from '../common/types';
import type {
  AudioTrack,
  Candidate,
  DetectionOrigin,
  DiagnosticCode,
  Downloadability,
  DrmState,
  NetworkObservation,
  PermissionGap,
  RawObservation,
  ScanBatch,
  SourceType,
  SubtitleTrack,
  TabSession,
  ValidationState,
  Variant,
} from '../common/types';
import { isExpiredUrl, resolveHttpUrl } from '../common/url-utils';
import { classifyUrl } from './url-classifier';
import { mergeDrm } from './probe';

const SOURCE_RANK: Record<SourceType, number> = {
  direct: 5,
  hls: 5,
  dash: 5,
  page: 4,
  'media-source': 4,
  'blob-file': 4,
  webrtc: 3,
  websocket: 3,
  'screen-recording': 3,
  unknown: 1,
};

export function createSession(tabId: number, pageUrl = ''): TabSession {
  return {
    tabId,
    pageUrl,
    sessionId: newId(),
    documentTimeOrigin: 0,
    hookLate: false,
    topScanned: false,
    hasEmptyMediaElement: false,
    inaccessibleFrames: [],
    permissionGaps: [],
    candidates: [],
    downloads: [],
    overflow: false,
    updatedAt: 0,
    diagnostics: [],
  };
}

const ARCHIVED_KEEP = 24;

export function finalizeSession(session: TabSession, now = Date.now()): TabSession {
  session.updatedAt = now;
  const archived = session.candidates.filter((candidate) => candidate.archived);
  if (archived.length > ARCHIVED_KEEP) {
    const drop = new Set(
      archived
        .sort((a, b) => a.lastSeenAt - b.lastSeenAt)
        .slice(0, archived.length - ARCHIVED_KEEP)
        .map((candidate) => candidate.id),
    );
    session.candidates = session.candidates.filter((candidate) => !drop.has(candidate.id));
  }
  session.diagnostics = buildDiagnostics(session);
  return session;
}

export function applyFullLoad(session: TabSession, timeOrigin: number): void {
  session.documentTimeOrigin = timeOrigin;
  session.candidates = session.candidates.filter((candidate) => candidate.firstSeenAt >= timeOrigin - 1000);
  session.inaccessibleFrames = [];
  session.permissionGaps = [];
  session.topScanned = false;
  session.hasEmptyMediaElement = false;
  session.hookLate = false;
  session.sessionId = newId();
}

export function applySpaNavigation(session: TabSession, href: string): void {
  session.sessionId = newId();
  if (href) session.pageUrl = href;
  for (const candidate of session.candidates) candidate.archived = true;
}

export function applyBatch(session: TabSession, batch: ScanBatch, frameId: number, now = Date.now()): void {
  if (frameId === 0 && batch.pageUrl) session.pageUrl = batch.pageUrl;
  if (frameId === 0) {
    session.topScanned = true;
    session.hookLate = batch.hookLate;
    session.hasEmptyMediaElement = batch.hasEmptyMediaElement;
    session.inaccessibleFrames = batch.inaccessibleFrames;
    if (batch.documentTitle) session.documentTitle = batch.documentTitle;
  } else if (batch.hasEmptyMediaElement) {
    session.hasEmptyMediaElement = true;
    const known = new Set(session.inaccessibleFrames.map((frame) => frame.url));
    for (const frame of batch.inaccessibleFrames) {
      if (!known.has(frame.url)) session.inaccessibleFrames.push(frame);
    }
  }
  for (const observation of batch.observations) {
    applyObservation(session, observation, frameId, batch.frameUrl, batch.documentTitle, now);
  }
  retireStaleBlobPlayers(session, frameId, batch.observations);
  regroup(session);
}

export function applyNetwork(session: TabSession, event: NetworkObservation, now = Date.now()): void {
  const url = resolveHttpUrl(event.url, event.url);
  if (!url) return;
  const status = event.httpStatus;
  const redirectOnly = status != null && status >= 300 && status < 400;
  applyObservation(
    session,
    {
      url,
      origin: 'webrequest',
      via: 'webrequest',
      mimeType: event.mimeType,
      httpStatus: !redirectOnly && status != null && status >= 200 ? status : undefined,
      linkExpired: event.linkExpired,
    contentLength: event.contentLength,
      contentLengthExact: event.contentLength != null,
      filenameHint: event.filenameHint,
      drm: 'none',
    },
    event.frameId,
    url,
    '',
    now,
  );
  regroup(session);
  if (event.error && !/ERR_ABORTED|NS_BINDING_ABORTED|NS_ERROR_ABORT/i.test(event.error)) {
    const candidate = findByUrl(session, event.frameId, url);
    if (candidate) addCode(candidate, 'NETWORK_ERROR');
  }
}

export function applyHookBatch(
  session: TabSession,
  observations: RawObservation[],
  frameId: number,
  frameUrl: string,
  pageUrl: string,
  now = Date.now(),
): void {
  if (frameId === 0 && pageUrl) session.pageUrl = pageUrl;
  for (const observation of observations) {
    applyObservation(session, observation, frameId, frameUrl, '', now);
  }
  regroup(session);
}

export function visibleCandidates(session: TabSession): Candidate[] {
  return session.candidates.filter((candidate) => !candidate.archived && !candidate.suppressed);
}

export function findCandidate(session: TabSession, id: string): Candidate | undefined {
  return session.candidates.find((candidate) => candidate.id === id);
}

function applyObservation(
  session: TabSession,
  observation: RawObservation,
  frameId: number,
  frameUrl: string,
  documentTitle: string,
  now: number,
): void {
  const rawUrl = observation.url?.trim();
  if (!rawUrl) return;
  const url = rawUrl.startsWith('blob:') || rawUrl.startsWith('data:') ? rawUrl : resolveHttpUrl(rawUrl, frameUrl || session.pageUrl || rawUrl);
  if (!url) return;
  const origin = observation.origin;
  const extraOrigins: DetectionOrigin[] = [...(observation.extraOrigins ?? [])];
  if (frameId > 0 && (observation.origin === 'dom' || observation.origin === 'metadata')) extraOrigins.push('iframe');
  const classified = classifyUrl(url, observation.mimeType, {
    fromVideoElement: observation.origin === 'dom' && ['video', 'audio', 'source'].includes(observation.via),
    fromCurrentSrc: Boolean(observation.fromCurrentSrc),
    origin: observation.origin,
    via: observation.via,
    mse: observation.mse,
    isBlob: observation.isBlob || url.startsWith('blob:'),
  });
  if (!classified.relevant) return;

  let sourceType = observation.mse ? 'media-source' : classified.sourceType;
  let downloadability = observation.mse ? 'unsupported' : classified.downloadability;
  let suppressed = observation.mse ? false : classified.suppressed;
  let confidence = observation.mse ? Math.max(classified.confidence, 60) : classified.confidence;
  if (observation.drm === 'confirmed' || observation.drm === 'suspected') downloadability = 'unsupported';

  const id = stableId([String(session.tabId), String(frameId), url]);
  let candidate = session.candidates.find((item) => item.id === id);
  if (!candidate) {
    if (session.candidates.length >= MAX_CANDIDATES) {
      session.overflow = true;
      return;
    }
    candidate = {
      id,
      tabId: session.tabId,
      frameId,
      pageUrl: session.pageUrl,
      frameUrl,
      url,
      sourceType,
      origins: [],
      drm: 'none',
      downloadability,
      validation: 'unverified',
      confidence: 0,
      firstSeenAt: now,
      lastSeenAt: now,
      diagnosticHints: [],
      diagnosticCodes: [],
      archived: false,
      suppressed,
      sawCurrentSrc: false,
    };
    session.candidates.push(candidate);
  }

  candidate.lastSeenAt = now;
  candidate.pageUrl = session.pageUrl || candidate.pageUrl;
  candidate.frameUrl = frameUrl || candidate.frameUrl;
  candidate.origins = unique([...candidate.origins, ...extraOrigins, origin]);
  candidate.drm = mergeDrm(candidate.drm, observation.drm);
  if (observation.fromCurrentSrc) candidate.sawCurrentSrc = true;
  if (observation.mimeType) candidate.mimeType = observation.mimeType.split(';', 1)[0]?.trim();
  if (observation.title) candidate.title = observation.title;
  else if (!candidate.title && documentTitle && observation.origin === 'dom') candidate.title = documentTitle;
  if (observation.poster) candidate.poster = observation.poster;
  if (observation.durationSec != null && observation.durationSec > 0 && Number.isFinite(observation.durationSec)) {
    candidate.durationSec = observation.durationSec;
  }
  if (observation.width) candidate.width = observation.width;
  if (observation.height) candidate.height = observation.height;
  if (observation.contentLength && observation.contentLength > 0) {
    const current = candidate.contentLength ?? 0;
    if (observation.contentLengthExact || current === 0 || observation.contentLength > current) {
      candidate.contentLength = observation.contentLength;
    }
  }
  if (observation.filenameHint) candidate.filenameHint = observation.filenameHint;
  candidate.subtitles = mergeSubtitles(candidate.subtitles, observation.subtitleTracks);
  candidate.variants = mergeVariants(candidate.variants, observation.variants);
  candidate.audioTracks = mergeAudio(candidate.audioTracks, observation.audioTracks);
  if (observation.live) candidate.live = true;
  if (classified.kind === 'segment') candidate.role = 'segment';
  if (classified.kind === 'subtitle') candidate.role = 'subtitle';
  if (typeof observation.httpStatus === 'number') candidate.httpStatus = observation.httpStatus;

  const videoMime = /^video\//i.test(candidate.mimeType || '') || /^audio\//i.test(candidate.mimeType || '');
  if (candidate.sawCurrentSrc && videoMime) confidence = Math.max(confidence, 95);
  const replaceType = confidence > candidate.confidence || (confidence === candidate.confidence && SOURCE_RANK[sourceType] > SOURCE_RANK[candidate.sourceType]);
  if (replaceType) {
    candidate.sourceType = sourceType;
    candidate.suppressed = suppressed;
    candidate.downloadability = downloadability;
  }
  candidate.confidence = Math.max(candidate.confidence, confidence);
  if (candidate.live) {
    addCode(candidate, 'LIVE_WINDOW_ONLY');
    candidate.downloadability = candidate.sourceType === 'hls' ? 'record-only' : 'unsupported';
  }
  if (candidate.drm === 'confirmed' || candidate.drm === 'suspected') candidate.downloadability = 'unsupported';
  if ((candidate.audioTracks?.length ?? 0) > 0 && candidate.sourceType === 'hls') addCode(candidate, 'AUDIO_VIDEO_SEPARATE');
  if (candidate.suppressed) candidate.downloadability = 'unsupported';

  const domLike = observation.origin === 'dom' || observation.origin === 'metadata' || observation.origin === 'iframe' || extraOrigins.includes('iframe');
  if (domLike && !candidate.suppressed) candidate.archived = false;

  if (isExpiredUrl(url, now) || observation.linkExpired) {
    candidate.validation = 'expired';
    addCode(candidate, 'EXPIRED_LINK');
    addHint(candidate, 'Ссылка помечена как просроченная.');
  } else if (observation.httpStatus === 401 || observation.httpStatus === 403) {
    if (candidate.validation !== 'expired') candidate.validation = 'forbidden';
    addCode(candidate, 'HTTP_401_403');
  } else if (observation.httpStatus === 404) {
    if (candidate.validation === 'unverified') candidate.validation = 'not-found';
    addCode(candidate, 'HTTP_404');
  }

  addHint(candidate, hintFor(observation, candidate.sourceType));
  if (candidate.suppressed) addHint(candidate, 'Сегмент или субтитры не показаны как отдельный ролик.');
}

function retireStaleBlobPlayers(session: TabSession, frameId: number, observations: RawObservation[]): void {
  const live = new Set(
    observations
      .map((observation) => observation.url?.trim() || '')
      .filter((url) => url.startsWith('blob:')),
  );
  if (live.size === 0) return;
  for (const candidate of session.candidates) {
    if (candidate.frameId !== frameId || candidate.archived) continue;
    if (candidate.sourceType !== 'media-source' && candidate.sourceType !== 'blob-file') continue;
    if (!candidate.url?.startsWith('blob:') || live.has(candidate.url)) continue;
    candidate.archived = true;
  }
}

export function regroup(session: TabSession): void {
  collapseListedPlaylists(session);
  const manifests = session.candidates.filter(
    (candidate) => !candidate.archived && !candidate.suppressed && (candidate.sourceType === 'hls' || candidate.sourceType === 'dash'),
  );
  for (const manifest of manifests) manifest.segmentCount = 0;
  for (const candidate of session.candidates) {
    if (candidate.archived || candidate.role === 'variant' || !candidate.url || !isSegmentUrl(candidate.url)) continue;
    const parent = bestManifest(manifests, candidate.url);
    if (!parent) continue;
    parent.segmentCount = (parent.segmentCount ?? 0) + 1;
  }
}

function collapseListedPlaylists(session: TabSession): void {
  const masters = session.candidates.filter(
    (candidate) => !candidate.archived && (candidate.sourceType === 'hls' || candidate.sourceType === 'dash') && candidate.url,
  );
  const listed = new Map<string, string>();
  for (const master of masters) {
    if (!master.url) continue;
    for (const variant of master.variants ?? []) listed.set(variant.url, master.url);
    for (const audio of master.audioTracks ?? []) if (audio.url) listed.set(audio.url, master.url);
    for (const subtitle of master.subtitles ?? []) listed.set(subtitle.url, master.url);
  }
  for (const candidate of session.candidates) {
    const owner = candidate.url ? listed.get(candidate.url) : undefined;
    if (!owner || owner === candidate.url || candidate.archived) continue;
    candidate.suppressed = true;
    candidate.downloadability = 'unsupported';
    candidate.role = 'variant';
    addHint(candidate, 'Это вариант или дорожка уже найденного манифеста, отдельным роликом не показывается.');
  }
}

function bestManifest(manifests: Candidate[], segmentUrl: string): Candidate | undefined {
  const dir = directoryOf(segmentUrl);
  let best: Candidate | undefined;
  let bestLength = -1;
  let tie = false;
  for (const manifest of manifests) {
    if (!manifest.url) continue;
    const manifestDir = directoryOf(manifest.url);
    if (!manifestDir || !dir.startsWith(manifestDir)) continue;
    if (manifestDir.length > bestLength) {
      best = manifest;
      bestLength = manifestDir.length;
      tie = false;
    } else if (manifestDir.length === bestLength && manifest.url !== best?.url) {
      tie = true;
    }
  }
  return tie ? undefined : best;
}

function directoryOf(url: string): string {
  try {
    const parsed = new URL(url);
    const path = parsed.pathname.endsWith('/') ? parsed.pathname : parsed.pathname.replace(/[^/]*$/, '');
    return `${parsed.origin}${path}`;
  } catch {
    return '';
  }
}

function isSegmentUrl(url: string): boolean {
  return /\.(ts|m4s|cmfv|cmfa)(?=[?#]|$)/i.test(url);
}

function mergeVariants(current: Variant[] | undefined, incoming: Variant[] | undefined): Variant[] | undefined {
  const all = [...(current ?? []), ...(incoming ?? [])];
  if (all.length === 0) return current;
  const map = new Map<string, Variant>();
  for (const variant of all) map.set(variant.url, { ...map.get(variant.url), ...variant });
  return [...map.values()];
}

function mergeAudio(current: AudioTrack[] | undefined, incoming: AudioTrack[] | undefined): AudioTrack[] | undefined {
  const all = [...(current ?? []), ...(incoming ?? [])];
  if (all.length === 0) return current;
  const map = new Map<string, AudioTrack>();
  for (const track of all) map.set(track.url || track.label || track.language || 'audio', { ...map.get(track.url || ''), ...track });
  return [...map.values()];
}

function hintFor(observation: RawObservation, sourceType: SourceType): string {
  if (observation.fromCurrentSrc) return 'Адрес совпал с currentSrc.';
  if (observation.via === 'jsonld') return 'Адрес взят из JSON-LD VideoObject.contentUrl.';
  if (observation.via === 'og' || observation.via === 'twitter') return 'Адрес взят из метаданных страницы.';
  if (observation.origin === 'webrequest' && observation.mimeType) return `Сетевой ответ: ${observation.mimeType}.`;
  if (observation.origin === 'resource-timing') return 'Адрес уже был в resource timing.';
  if (sourceType === 'hls' || sourceType === 'dash') return 'Распознан манифест потока.';
  return '';
}

function addHint(candidate: Candidate, hint: string): void {
  candidate.diagnosticHints ??= [];
  if (!hint || candidate.diagnosticHints.includes(hint) || candidate.diagnosticHints.length >= 12) return;
  candidate.diagnosticHints.push(hint);
}

function addCode(candidate: Candidate, code: DiagnosticCode): void {
  candidate.diagnosticCodes ??= [];
  if (!candidate.diagnosticCodes.includes(code)) candidate.diagnosticCodes.push(code);
}

function findByUrl(session: TabSession, frameId: number, url: string): Candidate | undefined {
  const id = stableId([String(session.tabId), String(frameId), url]);
  return session.candidates.find((candidate) => candidate.id === id);
}

function mergeSubtitles(current?: SubtitleTrack[], incoming?: SubtitleTrack[]): SubtitleTrack[] | undefined {
  const all = [...(current ?? []), ...(incoming ?? [])];
  if (all.length === 0) return current;
  const map = new Map<string, SubtitleTrack>();
  for (const track of all) map.set(track.url, { ...map.get(track.url), ...track });
  return [...map.values()];
}

function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}

export function stableId(parts: string[]): string {
  const text = parts.join('\u001f');
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 = Math.imul(h2 ^ code, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

function newId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function validationRank(state: ValidationState): number {
  switch (state) {
    case 'valid':
      return 5;
    case 'expired':
      return 4;
    case 'forbidden':
      return 3;
    case 'not-found':
      return 2;
    case 'error':
      return 2;
    default:
      return 1;
  }
}

export function rememberPermissionGap(session: TabSession, origin: string, reason: string, kind?: PermissionGap['kind']): void {
  if (!session.permissionGaps.some((gap) => gap.origin === origin)) {
    session.permissionGaps.push(kind ? { origin, reason, kind } : { origin, reason });
  }
}

export function clearPermissionGap(session: TabSession, origin: string): void {
  session.permissionGaps = session.permissionGaps.filter((gap) => gap.origin !== origin);
  session.inaccessibleFrames = session.inaccessibleFrames.filter((frame) => frame.origin !== origin);
}

export type { Downloadability, DrmState };
