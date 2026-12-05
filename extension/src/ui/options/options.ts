import browser from 'webextension-polyfill';
import { hasCompanionPermission, normalizeCompanionUrl } from '../../common/settings';
import { describeCompanionError, type CompanionError, type CompanionHealth } from '../../common/site-import';

const list = document.querySelector<HTMLUListElement>('#origins')!;
const logging = document.querySelector<HTMLInputElement>('#logging')!;
const message = document.querySelector<HTMLElement>('#message')!;
const siteEnabled = document.querySelector<HTMLInputElement>('#site-enabled')!;
const companionUrl = document.querySelector<HTMLInputElement>('#companion-url')!;
const companionToken = document.querySelector<HTMLInputElement>('#companion-token')!;
const helperStatus = document.querySelector<HTMLElement>('#helper-status')!;

logging.addEventListener('change', () => {
  void browser.runtime.sendMessage({ type: 'SET_LOGGING', enabled: logging.checked });
});

document.querySelector('#clear')?.addEventListener('click', () => {
  void browser.runtime.sendMessage({ type: 'CLEAR_DATA' }).then(() => {
    message.textContent = 'Локальный список источников очищен.';
    void load();
  });
});

document.querySelector('#site-save')?.addEventListener('click', () => {
  void saveSiteImport();
});

companionUrl.addEventListener('input', () => {
  companionUrl.setCustomValidity('');
});

document.querySelector('#site-check')?.addEventListener('click', () => {
  void checkHelper();
});

void load();

async function load(): Promise<void> {
  const settings = (await browser.runtime.sendMessage({ type: 'GET_SETTINGS' })) as {
    loggingEnabled?: boolean;
    origins?: string[];
    siteImport?: { enabled?: boolean; companionUrl?: string; companionToken?: string };
  };
  logging.checked = settings.loggingEnabled === true;
  siteEnabled.checked = settings.siteImport?.enabled === true;
  companionUrl.value = settings.siteImport?.companionUrl ?? 'http://127.0.0.1:8791';
  companionToken.value = settings.siteImport?.companionToken ?? '';
  list.replaceChildren();
  const origins = (settings.origins ?? []).filter((origin) => !/^https?:\/\/(127\.0\.0\.1|localhost)\//.test(origin));
  if (origins.length === 0) {
    const item = document.createElement('li');
    item.textContent = 'Пока нет разрешённых сайтов. Откройте страницу и нажмите «Предоставить доступ».';
    list.append(item);
    return;
  }
  for (const origin of origins) {
    const item = document.createElement('li');
    item.textContent = origin;
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'Отозвать';
    button.addEventListener('click', () => {
      void browser.runtime.sendMessage({ type: 'REVOKE_ORIGIN', origin }).then(() => load());
    });
    item.append(' ', button);
    list.append(item);
  }
}

async function saveSiteImport(): Promise<void> {
  const url = normalizeCompanionUrl(companionUrl.value);
  if (!url) {
    companionUrl.setCustomValidity('Нужен адрес вида http://127.0.0.1:8791. Помощник может жить только на этом компьютере.');
    message.textContent = 'Адрес helper\'а должен быть локальным: http://127.0.0.1:8791 или http://localhost:8791. Помощник работает только на этом компьютере.';
    companionUrl.reportValidity();
    return;
  }
  companionUrl.setCustomValidity('');
  if (siteEnabled.checked && !(await hasCompanionPermission())) {
    // Разрешение на loopback запрашивается из обработчика клика: иначе браузер его не покажет.
    const granted = await browser.permissions.request({ origins: ['http://127.0.0.1/*', 'http://localhost/*'] }).catch(() => false);
    if (!granted) {
      message.textContent = 'Без доступа к 127.0.0.1 расширение не сможет связаться с helper\'ом. Импорт остаётся выключенным.';
      siteEnabled.checked = false;
      await browser.runtime.sendMessage({ type: 'SET_SITE_IMPORT', enabled: false, companionUrl: url, companionToken: companionToken.value });
      return;
    }
  }
  const response = (await browser.runtime.sendMessage({
    type: 'SET_SITE_IMPORT',
    enabled: siteEnabled.checked,
    companionUrl: url,
    companionToken: companionToken.value,
  })) as { ok?: boolean; siteImport?: { enabled?: boolean; companionUrl?: string } };
  message.textContent = response.siteImport?.enabled
    ? 'Импорт включён. Откройте страницу ролика и нажмите «Проверить helper и качества» в окне расширения.'
    : 'Импорт выключен. Обычный детект файлов и HLS работает как раньше.';
  if (siteEnabled.checked) await checkHelper();
}

async function checkHelper(): Promise<void> {
  helperStatus.hidden = false;
  helperStatus.dataset.state = 'loading';
  helperStatus.textContent = 'Спрашиваем helper…';
  const response = (await browser.runtime.sendMessage({ type: 'SITE_IMPORT_HEALTH' })) as {
    ok?: boolean;
    health?: CompanionHealth;
    error?: CompanionError;
  };
  if (response.ok === true && response.health) {
    const health = response.health;
    helperStatus.dataset.state = health.ytdlp.ok ? 'ready' : 'broken';
    const lines = [
      `Helper ${health.version}, протокол ${health.protocolVersion}.`,
      health.ytdlp.ok ? `yt-dlp: ${health.ytdlp.version ?? 'найден'}.` : `yt-dlp: ${health.ytdlp.error ?? 'не найден'}.`,
      health.ffmpeg.ok ? `ffmpeg: ${health.ffmpeg.path ?? 'найден'}.` : 'ffmpeg не найден: склейка дорожек недоступна, останутся качества с готовым MP4.',
    ];
    renderStatus(lines.join(' '), health.ytdlp.ok ? 'ready' : 'broken');
    return;
  }
  const view = describeCompanionError(response.error);
  renderStatus(`${view.title}. ${view.message} ${view.action}`, 'broken');
}

function renderStatus(text: string, state: 'ready' | 'broken'): void {
  helperStatus.replaceChildren();
  helperStatus.dataset.state = state;
  helperStatus.append(document.createTextNode(text));
}
