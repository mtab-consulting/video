import { describe, expect, it } from 'vitest';
import {
  choiceToken,
  classifyYtdlpError,
  defaultChoice,
  describeCompanionError,
  detectSiteImport,
  estimateFromFormats,
  matchesDetectedSite,
  normalizeFormat,
  parseChoiceToken,
  parseCompanionError,
  parseHealth,
  parsePostprocessLine,
  parseProgressLine,
  parseRemoteJob,
  qualityChoices,
  siteFilename,
  type CompanionFormat,
} from '../../extension/src/common/site-import';

describe('распознавание ссылок YouTube', () => {
  it('принимает все обычные формы ссылки', () => {
    const cases = [
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      'https://youtube.com/watch?v=dQw4w9WgXcQ&t=42s',
      'https://m.youtube.com/watch?v=dQw4w9WgXcQ',
      'https://youtu.be/dQw4w9WgXcQ',
      'https://youtu.be/dQw4w9WgXcQ?si=tracking',
      'https://www.youtube.com/shorts/dQw4w9WgXcQ',
      'https://www.youtube.com/embed/dQw4w9WgXcQ',
      'https://www.youtube.com/live/dQw4w9WgXcQ',
      'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ',
      'https://www.youtube.com/watch_popup?v=dQw4w9WgXcQ',
    ];
    for (const url of cases) {
      const detected = detectSiteImport(url);
      expect(detected, url).toMatchObject({ site: 'youtube', id: 'dQw4w9WgXcQ' });
      expect(detected?.canonicalUrl).toBe('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    }
  });

  it('не принимает идентификатор неверной длины и чужие хо­сты', () => {
    expect(detectSiteImport('https://www.youtube.com/watch?v=short')).toBeNull();
    expect(detectSiteImport('https://www.youtube.com/watch?v=waytoolongid123')).toBeNull();
    expect(detectSiteImport('https://youtube.com.evil.test/watch?v=dQw4w9WgXcQ')).toBeNull();
    expect(detectSiteImport('https://notyoutube.com/watch?v=dQw4w9WgXcQ')).toBeNull();
    expect(detectSiteImport('https://www.youtube.com/feed/subscriptions')).toBeNull();
    expect(detectSiteImport('')).toBeNull();
    expect(detectSiteImport(undefined)).toBeNull();
    expect(detectSiteImport('javascript:alert(1)')).toBeNull();
  });
});

describe('распознавание ссылок VK', () => {
  it('понимает vk.com, vk.ru, vkvideo.ru и video_ext.php', () => {
    const cases: Array<[string, string]> = [
      ['https://vk.com/video-22822305_456241864', '-22822305_456241864'],
      ['https://vk.ru/video-22822305_456241864', '-22822305_456241864'],
      ['https://vkvideo.ru/video-22822305_456241864', '-22822305_456241864'],
      ['https://m.vk.com/video-22822305_456241864', '-22822305_456241864'],
      ['https://vk.com/video22822305_456241864', '22822305_456241864'],
      ['https://vk.com/clip-22822305_456241864', '-22822305_456241864'],
      ['https://vk.com/video_ext.php?oid=-22822305&id=456241864&hash=abc', '-22822305_456241864'],
      ['https://vk.com/video-22822305_456241864?list=abc', '-22822305_456241864'],
    ];
    for (const [url, id] of cases) {
      expect(detectSiteImport(url), url).toMatchObject({ site: 'vk', id });
      expect(detectSiteImport(url)?.canonicalUrl).toBe(`https://vk.com/video${id}`);
    }
  });

  it('не принимает профиль, ленту и мусор', () => {
    expect(detectSiteImport('https://vk.com/durov')).toBeNull();
    expect(detectSiteImport('https://vk.com/feed')).toBeNull();
    expect(detectSiteImport('https://vk.com/video')).toBeNull();
    expect(detectSiteImport('https://vk.com/video-0_0')).toBeNull();
    expect(detectSiteImport('https://vk.evil.test/video-1_2')).toBeNull();
  });

  it('сохраняет знак владельца и не путает его с сообществом', () => {
    expect(detectSiteImport('https://vk.com/video-1_2')?.id).toBe('-1_2');
    expect(detectSiteImport('https://vk.com/video1_2')?.id).toBe('1_2');
  });
});

describe('совпадение цели helper\'а с карточкой', () => {
  it('сравнивает сайт и идентификатор', () => {
    const detected = detectSiteImport('https://youtu.be/dQw4w9WgXcQ')!;
    expect(matchesDetectedSite(detected, { site: 'youtube', id: 'dQw4w9WgXcQ' })).toBe(true);
    expect(matchesDetectedSite(detected, { site: 'vk', id: 'dQw4w9WgXcQ' })).toBe(false);
    expect(matchesDetectedSite(detected, { site: 'youtube', id: 'aaaaaaaaaaa' })).toBe(false);
    expect(matchesDetectedSite(detected, null)).toBe(false);
  });
});

const vkFormats: CompanionFormat[] = [
  { id: 'dash-1080', kind: 'video', ext: 'mp4', height: 1080, vcodec: 'avc1.640028' },
  { id: 'dash-audio', kind: 'audio', ext: 'm4a', acodec: 'mp4a.40.2' },
  { id: 'url480', kind: 'muxed', ext: 'mp4', height: 480 },
  { id: 'url360', kind: 'muxed', ext: 'mp4', height: 360 },
  { id: 'hls720', kind: 'video', ext: 'mp4', height: 720, vcodec: 'avc1.64001F' },
];

describe('разбор форматов yt-dlp', () => {
  it('определяет muxed, video и audio', () => {
    expect(normalizeFormat({ id: 'a', ext: 'mp4', height: 720, vcodec: 'avc1', acodec: 'mp4a' })).toMatchObject({ kind: 'muxed' });
    expect(normalizeFormat({ id: 'b', ext: 'mp4', height: 720, vcodec: 'avc1', acodec: 'none' })).toMatchObject({ kind: 'video' });
    expect(normalizeFormat({ id: 'c', ext: 'm4a', vcodec: 'none', acodec: 'mp4a' })).toMatchObject({ kind: 'audio' });
  });

  it('считает прогрессивный MP4 без кодеков готовым файлом со звуком', () => {
    // VK отдаёт `url480` без vcodec/acodec: это цельный MP4, а не дорожка.
    expect(normalizeFormat({ id: 'url480', ext: 'mp4', height: 480 })).toMatchObject({ kind: 'muxed' });
    expect(normalizeFormat({ id: 'x', ext: 'm4a', height: undefined })).toBeNull();
  });

  it('не пропускает формат без признаков медиа и с длинным id', () => {
    expect(normalizeFormat(null)).toBeNull();
    expect(normalizeFormat({})).toBeNull();
    expect(normalizeFormat({ id: 'x', ext: 'mp4', vcodec: 'none', acodec: 'none' })).toBeNull();
    expect(normalizeFormat({ id: 'a'.repeat(100), ext: 'mp4', height: 720 })).toBeNull();
  });
});

describe('качества для UI', () => {
  it('даёт по одному пункту на высоту и отдельный пункт для звука', () => {
    const choices = qualityChoices(vkFormats);
    expect(choices.map((choice) => choice.label)).toEqual(['1080p', '720p', '480p', '360p', 'Только звук, M4A']);
  });

  it('предпочитает mp4, если на этой высоте есть mp4-дорожка', () => {
    const choices = qualityChoices(vkFormats);
    const full = choices.find((choice) => choice.kind === 'video' && choice.maxHeight === 1080);
    expect(full).toMatchObject({ container: 'mp4' });
  });

  it('по умолчанию выбирает не выше 1080p', () => {
    const choices = qualityChoices([
      { id: 'a', kind: 'video', ext: 'mp4', height: 2160 },
      { id: 'b', kind: 'video', ext: 'mp4', height: 1080 },
    ]);
    expect(defaultChoice(choices)).toMatchObject({ maxHeight: 1080 });
  });

  it('не предлагает качеств для пустого списка', () => {
    expect(qualityChoices([])).toEqual([]);
    expect(defaultChoice([])).toBeUndefined();
  });

  it('переживает цикл token → choice', () => {
    for (const token of ['v:720:mp4', 'v:480:webm', 'a:m4a', 'a:mp3']) {
      const choice = parseChoiceToken(token);
      expect(choice, token).not.toBeNull();
      expect(choiceToken(choice!)).toBe(token);
    }
  });

  it('отклоняет испорченные токены качества', () => {
    expect(parseChoiceToken('v:0:mp4')).toBeNull();
    expect(parseChoiceToken('v:99999:mp4')).toBeNull();
    expect(parseChoiceToken('v:720:avi')).toBeNull();
    expect(parseChoiceToken('a:flac')).toBeNull();
    expect(parseChoiceToken('')).toBeNull();
  });

  it('оценивает размер по файлсайзам дорожек', () => {
    const formats: CompanionFormat[] = [
      { id: 'v', kind: 'video', ext: 'mp4', height: 720, filesize: 10_000_000 },
      { id: 'a', kind: 'audio', ext: 'm4a', filesize: 1_000_000 },
    ];
    expect(estimateFromFormats(formats, 720)).toBe(11_000_000);
    expect(estimateFromFormats(formats, 480)).toBeUndefined();
  });
});

describe('прогресс yt-dlp', () => {
  it('читает строку шаблона helper\'а', () => {
    const progress = parseProgressLine('UVD_PROGRESS downloading 1024 685832 NA 8384.5 81');
    expect(progress).toMatchObject({ phase: 'download', downloadedBytes: 1024, totalBytes: 685832, percent: 0, speed: 8384.5, eta: 81 });
  });

  it('считает процент и берёт оценку, если точного размера нет', () => {
    const progress = parseProgressLine('UVD_PROGRESS downloading 500000 NA 1000000 NA NA')!;
    expect(progress.totalBytes).toBe(1_000_000);
    expect(progress.percent).toBe(50);
    expect(progress.speed).toBeUndefined();
    expect(progress.eta).toBeUndefined();
  });

  it('помечает завершение как postprocess', () => {
    expect(parseProgressLine('UVD_PROGRESS finished 685832 685832 NA NA NA')).toMatchObject({ phase: 'postprocess', percent: 100 });
    expect(parsePostprocessLine('UVD_POST finished')).toEqual({ phase: 'postprocess', percent: 100 });
    expect(parsePostprocessLine('UVD_POST started')).toEqual({ phase: 'postprocess', percent: undefined });
  });

  it('игнорирует строки, не похожие на прогресс', () => {
    expect(parseProgressLine('[download] Destination: a.mp4')).toBeNull();
    expect(parseProgressLine('UVD_PROGRESS')).toBeNull();
    expect(parsePostprocessLine('[Merger] Merging formats into "a.mp4"')).toBeNull();
  });

  it('не падает на мусорных числах', () => {
    const progress = parseProgressLine('UVD_PROGRESS downloading 1e999 NaN negative NA NA')!;
    expect(progress.downloadedBytes).toBeUndefined();
    expect(progress.percent).toBeUndefined();
  });
});

describe('ошибки yt-dlp', () => {
  it('узнаёт вход, возраст, приватность, удаление, геоблок и DRM', () => {
    expect(classifyYtdlpError('ERROR: Sign in to confirm you’re not a bot').code).toBe('login-required');
    expect(classifyYtdlpError('ERROR: [youtube] x: Sign in to confirm your age').code).toBe('age-restricted');
    expect(classifyYtdlpError('ERROR: This video is private').code).toBe('private');
    expect(classifyYtdlpError('ERROR: [vk] This video has been deleted and is no longer available.').code).toBe('deleted');
    expect(classifyYtdlpError('ERROR: The uploader has not made this video available in your country').code).toBe('geo-blocked');
    expect(classifyYtdlpError('ERROR: This video is DRM protected').code).toBe('drm');
    expect(classifyYtdlpError('ERROR: Join this channel to get access').code).toBe('members-only');
    expect(classifyYtdlpError('ERROR: HTTP Error 429: Too Many Requests').code).toBe('rate-limited');
    expect(classifyYtdlpError('ERROR: HTTP Error 403: Forbidden').code).toBe('forbidden');
    expect(classifyYtdlpError('ERROR: HTTP Error 404: Not Found').code).toBe('not-found');
    expect(classifyYtdlpError('ERROR: Unsupported URL: https://x.test').code).toBe('unsupported-site');
  });

  it('узнаёт отсутствие yt-dlp и ffmpeg', () => {
    expect(classifyYtdlpError('yt-dlp: command not found').code).toBe('ytdlp-missing');
    expect(classifyYtdlpError('/bin/sh: 1: yt-dlp: not found').code).toBe('ytdlp-missing');
    expect(classifyYtdlpError('ERROR: ffmpeg not found. Please install or provide the path').code).toBe('ffmpeg-missing');
  });

  it('не подставляет чужой код для непонятного текста', () => {
    const error = classifyYtdlpError('ERROR: что-то новое от yt-dlp');
    expect(error.code).toBe('unknown');
    expect(error.detail).toContain('что-то новое');
  });

  it('не выносит в detail прогресс-строки', () => {
    const error = classifyYtdlpError('[download]  45.2% of 1MiB\nERROR: HTTP Error 403: Forbidden\n[download] 100% of 1MiB');
    expect(error.code).toBe('forbidden');
    expect(error.detail).not.toContain('[download]');
  });

  it('даёт каждой ошибке заголовок, объяснение и действие', () => {
    for (const code of ['login-required', 'drm', 'helper-unreachable', 'ytdlp-missing', 'cancelled', 'unknown'] as const) {
      const view = describeCompanionError({ code });
      expect(view.title.length).toBeGreaterThan(3);
      expect(view.message.length).toBeGreaterThan(10);
      expect(view.action.length).toBeGreaterThan(10);
    }
  });

  it('объясняет отключённый helper без технического жаргона', () => {
    const view = describeCompanionError({ code: 'helper-unreachable' });
    expect(view.action).toContain('uvd-companion');
    expect(view.title).toContain('Helper');
  });
});

describe('валидация ответов helper\'а', () => {
  it('принимает health нужной версии протокола', () => {
    const health = parseHealth({
      ok: true,
      version: '0.1.0',
      protocolVersion: 1,
      ytdlp: { ok: true, version: '2026.11.23', path: 'yt-dlp' },
      ffmpeg: { ok: false },
    });
    expect(health?.ytdlp.version).toBe('2026.11.23');
    expect(health?.ffmpeg.ok).toBe(false);
  });

  it('не принимает health без ok и с чужим типом полей', () => {
    expect(parseHealth({})).toBeNull();
    expect(parseHealth({ ok: 'yes' })).toBeNull();
    expect(parseHealth(null)).toBeNull();
  });

  it('принимает задачу только с известным состоянием', () => {
    expect(parseRemoteJob({ id: 'job_1', state: 'running' })).toMatchObject({ state: 'running' });
    expect(parseRemoteJob({ id: 'job_1', state: 'exploded' })).toBeNull();
    expect(parseRemoteJob({ state: 'done' })).toBeNull();
    expect(parseRemoteJob('job')).toBeNull();
  });

  it('не принимает fileUrl на чужой маршрут', () => {
    const bad = parseRemoteJob({ id: 'job_1', state: 'done', fileUrl: 'https://evil.test/steal' });
    expect(bad?.fileUrl).toBeUndefined();
    const good = parseRemoteJob({ id: 'job_1', state: 'done', fileUrl: '/v1/jobs/job_1/file' });
    expect(good?.fileUrl).toBe('/v1/jobs/job_1/file');
  });

  it('отбрасывает неизвестный код ошибки и сохраняет известный', () => {
    expect(parseCompanionError({ code: 'whatever' })).toBeUndefined();
    expect(parseCompanionError({ code: 'drm', detail: 'Widevine' })).toEqual({ code: 'drm', detail: 'Widevine' });
    expect(parseCompanionError(undefined)).toBeUndefined();
  });
});

describe('имя файла', () => {
  it('чистит запрещённые символы и сохраняет расширение', () => {
    expect(siteFilename('Ролик: тест / 1?', 'youtube', 'dQw4w9WgXcQ', 'mp4')).toBe('Ролик тест 1.mp4');
  });

  it('подставляет запасное имя без заголовка', () => {
    expect(siteFilename(undefined, 'youtube', 'dQw4w9WgXcQ')).toBe('youtube-dQw4w9WgXcQ.mp4');
    expect(siteFilename('   ', 'vk', '-1_2', 'm4a')).toBe('vk--1_2.m4a');
  });

  it('не пропускает путь и подмену расширения', () => {
    expect(siteFilename('../../etc/passwd', 'vk', '1_2', 'mp4')).toBe('.. .. etc passwd.mp4');
    expect(siteFilename('a', 'vk', '1_2', 'exe')).toBe('a.exe');
  });
});
