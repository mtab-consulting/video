import browser from 'webextension-polyfill';

const list = document.querySelector<HTMLUListElement>('#origins')!;
const logging = document.querySelector<HTMLInputElement>('#logging')!;
const message = document.querySelector<HTMLElement>('#message')!;

logging.addEventListener('change', () => {
  void browser.runtime.sendMessage({ type: 'SET_LOGGING', enabled: logging.checked });
});

document.querySelector('#clear')?.addEventListener('click', () => {
  void browser.runtime.sendMessage({ type: 'CLEAR_DATA' }).then(() => {
    message.textContent = 'Локальный список источников очищен.';
    void load();
  });
});

void load();

async function load(): Promise<void> {
  const settings = (await browser.runtime.sendMessage({ type: 'GET_SETTINGS' })) as {
    loggingEnabled?: boolean;
    origins?: string[];
  };
  logging.checked = settings.loggingEnabled === true;
  list.replaceChildren();
  const origins = settings.origins ?? [];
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
