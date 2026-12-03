// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { collectFromDocument } from '../../extension/src/discovery/dom-collect';

function defineMedia(element: HTMLVideoElement, value: { width: number; height: number; duration: number }): void {
  Object.defineProperty(element, 'videoWidth', { configurable: true, value: value.width });
  Object.defineProperty(element, 'videoHeight', { configurable: true, value: value.height });
  Object.defineProperty(element, 'duration', { configurable: true, value: value.duration });
}

describe('сбор DOM', () => {
  it('находит video, source, Open Graph и JSON-LD', () => {
    document.head.replaceChildren();
    document.body.replaceChildren();
    document.title = 'Страница';
    document.head.innerHTML = `
      <meta property="og:title" content="OG заголовок" />
      <meta property="og:video" content="/og.mp4" />
      <script type="application/ld+json">
        {"@type":"VideoObject","name":"JSON ролик","contentUrl":"/json.mp4","duration":"PT2S"}
      </script>
    `;
    document.body.innerHTML = `
      <video title="Прямой">
        <source src="/inside.webm" type="video/webm" />
        <track src="/subs.vtt" srclang="ru" label="Русский" />
      </video>
      <a href="/linked.mp4">файл</a>
    `;
    const result = collectFromDocument(document, 'http://127.0.0.1:4173/pages/demo.html');
    const urls = result.observations.map((item) => item.url);
    expect(urls).toContain('http://127.0.0.1:4173/inside.webm');
    expect(urls).toContain('http://127.0.0.1:4173/og.mp4');
    expect(urls).toContain('http://127.0.0.1:4173/json.mp4');
    expect(urls).toContain('http://127.0.0.1:4173/linked.mp4');
    expect(result.observations.find((item) => item.url?.endsWith('/inside.webm'))?.subtitleTracks?.[0]?.language).toBe('ru');
  });

  it('читает video внутри open shadow root', () => {
    document.head.replaceChildren();
    document.body.innerHTML = '<div id="host"></div>';
    const host = document.querySelector('#host');
    expect(host).toBeTruthy();
    const shadow = host!.attachShadow({ mode: 'open' });
    const video = document.createElement('video');
    video.setAttribute('src', '/shadow.mp4');
    shadow.append(video);
    const result = collectFromDocument(document, 'http://127.0.0.1/shadow.html');
    expect(result.observations.some((item) => item.url === 'http://127.0.0.1/shadow.mp4')).toBe(true);
  });

  it('берёт длительность основного плеера, а не соседних blob', () => {
    document.head.replaceChildren();
    document.body.replaceChildren();
    document.title = 'Ролик';
    const small = document.createElement('video');
    small.src = 'blob:https://www.youtube.com/small';
    const main = document.createElement('video');
    main.className = 'html5-main-video';
    main.src = 'blob:https://www.youtube.com/main';
    document.body.append(small, main);
    defineMedia(small, { width: 640, height: 360, duration: 5114 });
    defineMedia(main, { width: 1280, height: 720, duration: 886 });
    const result = collectFromDocument(document, 'https://www.youtube.com/watch?v=1');
    const blobs = result.observations.filter((item) => item.url?.startsWith('blob:'));
    expect(blobs.map((item) => item.url)).toEqual(['blob:https://www.youtube.com/main']);
    expect(blobs[0]?.durationSec).toBe(886);
  });

  it('сообщает о чужом iframe и не делает вид, что видео нет', () => {
    document.head.replaceChildren();
    document.body.innerHTML = '<iframe src="http://localhost:4173/pages/player.html"></iframe>';
    const result = collectFromDocument(document, 'http://127.0.0.1:4173/pages/iframe-cross.html');
    expect(result.inaccessibleFrames[0]?.origin).toBe('http://localhost:4173');
  });
});
