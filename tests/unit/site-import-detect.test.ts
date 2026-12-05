import { describe, expect, it } from 'vitest';
import { DEFAULT_SITE_IMPORT, normalizeCompanionUrl, normalizeSiteImportSettings } from '../../extension/src/common/site-import';
import { applySiteImport, isSiteImportCandidate, removeSiteImports } from '../../extension/src/discovery/site-import-detect';
import { createSession, finalizeSession, visibleCandidates } from '../../extension/src/discovery/candidate-manager';

describe('адрес helper\'а', () => {
  it('пускает только loopback с портом', () => {
    expect(normalizeCompanionUrl('http://127.0.0.1:8791')).toBe('http://127.0.0.1:8791');
    expect(normalizeCompanionUrl('http://localhost:8791')).toBe('http://localhost:8791');
    expect(normalizeCompanionUrl('http://127.0.0.1:8791/')).toBe('http://127.0.0.1:8791');
    expect(normalizeCompanionUrl('  http://127.0.0.1:9000  ')).toBe('http://127.0.0.1:9000');
  });

  it('не пускает внешние и опасные адреса', () => {
    for (const bad of [
      'http://example.com:8791',
      'https://127.0.0.1:8791',
      'http://127.0.0.1',
      'http://127.0.0.1:0',
      'http://127.0.0.1:99999',
      'http://127.0.0.1:8791/v1/health',
      'file:///etc/passwd',
      'http://0.0.0.0:8791',
      'http://192.168.1.2:8791',
      '',
    ]) {
      expect(normalizeCompanionUrl(bad), bad).toBeNull();
    }
  });

  it('по умолчанию функция выключена и адрес — loopback', () => {
    expect(DEFAULT_SITE_IMPORT.enabled).toBe(false);
    expect(DEFAULT_SITE_IMPORT.companionUrl).toBe('http://127.0.0.1:8791');
  });

  it('чинит испорченные настройки из storage', () => {
    expect(normalizeSiteImportSettings(null)).toEqual(DEFAULT_SITE_IMPORT);
    expect(normalizeSiteImportSettings({ enabled: 'yes', companionUrl: 'http://evil.test:1' })).toEqual({
      enabled: false,
      companionUrl: DEFAULT_SITE_IMPORT.companionUrl,
      companionToken: '',
    });
    expect(normalizeSiteImportSettings({ enabled: true, companionUrl: 'http://127.0.0.1:9000', companionToken: 42 })).toEqual({
      enabled: true,
      companionUrl: 'http://127.0.0.1:9000',
      companionToken: '',
    });
  });
});

describe('площадочная карточка в сессии', () => {
  it('появляется для страницы YouTube и помечена companion', () => {
    const session = createSession(1, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    expect(applySiteImport(session, session.pageUrl, 'Название ролика', 1_000)).toBe(true);
    const visible = visibleCandidates(session);
    expect(visible).toHaveLength(1);
    expect(visible[0]).toMatchObject({
      sourceType: 'page',
      downloadability: 'companion',
      importSite: 'youtube',
      importId: 'dQw4w9WgXcQ',
      importUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      title: 'Название ролика',
      origins: ['site-adapter'],
    });
    expect(visible[0]?.drm).toBe('unknown');
    expect(isSiteImportCandidate(visible[0]!)).toBe(true);
  });

  it('не дублирует карточку при повторных вызовах', () => {
    const session = createSession(1, 'https://vk.com/video-1_2');
    applySiteImport(session, session.pageUrl, 'A', 1_000);
    applySiteImport(session, session.pageUrl, 'A', 1_100);
    applySiteImport(session, session.pageUrl, 'A', 1_200);
    expect(session.candidates.filter((candidate) => candidate.sourceType === 'page')).toHaveLength(1);
  });

  it('оживляет архивную карточку после возврата на страницу', () => {
    const session = createSession(1, 'https://vk.com/video-1_2');
    applySiteImport(session, session.pageUrl, 'A', 1_000);
    session.candidates[0]!.archived = true;
    applySiteImport(session, session.pageUrl, 'A', 2_000);
    expect(session.candidates[0]?.archived).toBe(false);
  });

  it('не создаёт карточку для обычной страницы', () => {
    const session = createSession(1, 'https://example.test/watch');
    expect(applySiteImport(session, session.pageUrl, 'Что-то', 1_000)).toBe(false);
    expect(session.candidates).toHaveLength(0);
  });

  it('удаляется, когда функция выключена', () => {
    const session = createSession(1, 'https://vk.com/video-1_2');
    applySiteImport(session, session.pageUrl, 'A', 1_000);
    expect(session.candidates).toHaveLength(1);
    removeSiteImports(session);
    expect(session.candidates).toHaveLength(0);
  });

  it('не мешает обычному детекту прямого файла на той же странице', () => {
    const session = createSession(1, 'https://vk.com/video-1_2');
    session.candidates.push({
      id: 'direct-1',
      tabId: 1,
      frameId: 0,
      pageUrl: session.pageUrl,
      url: 'https://cdn.test/a.mp4',
      sourceType: 'direct',
      origins: ['webrequest'],
      drm: 'none',
      downloadability: 'direct',
      validation: 'valid',
      confidence: 92,
      firstSeenAt: 1,
      lastSeenAt: 1,
      diagnosticHints: [],
      diagnosticCodes: [],
      archived: false,
      suppressed: false,
      sawCurrentSrc: false,
    });
    applySiteImport(session, session.pageUrl, 'A', 2);
    finalizeSession(session, 2);
    expect(visibleCandidates(session).map((candidate) => candidate.sourceType).sort()).toEqual(['direct', 'page']);
  });

  it('не подставляет площадочную карточку дважды для разных схем ссылки', () => {
    const session = createSession(1, 'https://youtu.be/dQw4w9WgXcQ');
    applySiteImport(session, 'https://youtu.be/dQw4w9WgXcQ', 'A', 1);
    applySiteImport(session, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'A', 2);
    expect(session.candidates).toHaveLength(1);
  });
});

describe('диагностика и отчёт для площадки', () => {
  it('добавляет подсказку SITE_IMPORT_AVAILABLE и не маскирует ссылку целиком', async () => {
    const { buildDiagnostics } = await import('../../extension/src/common/diagnostics');
    const { buildDiagnosticReport } = await import('../../extension/src/common/report');
    const session = createSession(1, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    applySiteImport(session, session.pageUrl, 'Ролик', 1_000);
    finalizeSession(session, 1_000);
    const codes = session.diagnostics.map((item) => item.code);
    expect(codes).toContain('SITE_IMPORT_AVAILABLE');
    expect(buildDiagnostics(session).map((item) => item.code)).toContain('SITE_IMPORT_AVAILABLE');
    const report = buildDiagnosticReport(session) as { candidates: Array<Record<string, unknown>> };
    const entry = report.candidates.find((candidate) => candidate.sourceType === 'page');
    expect(entry?.importSite).toBe('youtube');
    expect(entry?.importUrl).toBe('https://www.youtube.com/watch?v=***');
    expect(JSON.stringify(report)).not.toContain('dQw4w9WgXcQ');
  });

  it('не подсказывает про helper на обычной странице', () => {
    const session = createSession(1, 'https://example.test/watch');
    finalizeSession(session, 1_000);
    expect(session.diagnostics.map((item) => item.code)).not.toContain('SITE_IMPORT_AVAILABLE');
  });
});
