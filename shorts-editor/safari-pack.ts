import { deflateSync } from 'node:zlib';
import type { Plugin } from 'vite';

const manifest = {
  manifest_version: 3,
  name: 'Нарезка шортс',
  description: 'Локальная нарезка коротких роликов. Видео не уходит с устройства.',
  version: '0.1.0',
  icons: {
    48: 'icons/icon-48.png',
    96: 'icons/icon-96.png',
    128: 'icons/icon-128.png',
    256: 'icons/icon-256.png',
  },
  action: {
    default_title: 'Открыть нарезку шортс',
    default_icon: {
      48: 'icons/icon-48.png',
      96: 'icons/icon-96.png',
    },
  },
  background: {
    service_worker: 'background.js',
  },
  permissions: ['tabs'],
};

const background = `const api = globalThis.browser ?? globalThis.chrome;

api.action.onClicked.addListener(async (tab) => {
  const url = api.runtime.getURL('index.html');
  try {
    const current = tab && tab.windowId != null ? await api.windows.get(tab.windowId) : undefined;
    const width = 1180;
    const height = Math.max(680, current && current.height ? current.height : 860);
    const screenLeft = current && current.left ? current.left : 0;
    const screenWidth = current && current.width ? current.width : 1200;
    const toTheLeft = screenLeft - width - 12;
    await api.windows.create({
      url,
      type: 'popup',
      width,
      height,
      left: Math.round(toTheLeft >= 0 ? toTheLeft : screenLeft + screenWidth + 12),
      top: Math.round(current && current.top ? current.top : 40),
    });
  } catch (error) {
    await api.tabs.create({ url });
  }
});
`;

export function safariExtension(): Plugin {
  return {
    name: 'safari-extension',
    apply: 'build',
    transformIndexHtml(html) {
      return html.replaceAll(' crossorigin', '');
    },
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'manifest.json', source: JSON.stringify(manifest, null, 2) });
      this.emitFile({ type: 'asset', fileName: 'background.js', source: background });
      for (const size of [48, 96, 128, 256]) {
        this.emitFile({ type: 'asset', fileName: `icons/icon-${size}.png`, source: iconPng(size) });
      }
    },
  };
}

function iconPng(size: number): Buffer {
  const stride = size * 4 + 1;
  const raw = Buffer.alloc(stride * size);
  for (let y = 0; y < size; y += 1) {
    const row = y * stride;
    raw[row] = 0;
    for (let x = 0; x < size; x += 1) {
      const pixel = row + 1 + x * 4;
      const light = inPlayTriangle((x + 0.5) / size, (y + 0.5) / size);
      raw[pixel] = light ? 255 : 15;
      raw[pixel + 1] = light ? 255 : 118;
      raw[pixel + 2] = light ? 255 : 110;
      raw[pixel + 3] = 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function inPlayTriangle(x: number, y: number): boolean {
  return barycentric(x, y, 0.38, 0.26, 0.38, 0.74, 0.76, 0.5);
}

function barycentric(px: number, py: number, ax: number, ay: number, bx: number, by: number, cx: number, cy: number): boolean {
  const v0x = cx - ax;
  const v0y = cy - ay;
  const v1x = bx - ax;
  const v1y = by - ay;
  const v2x = px - ax;
  const v2y = py - ay;
  const dot00 = v0x * v0x + v0y * v0y;
  const dot01 = v0x * v1x + v0y * v1y;
  const dot02 = v0x * v2x + v0y * v2y;
  const dot11 = v1x * v1x + v1y * v1y;
  const dot12 = v1x * v2x + v1y * v2y;
  const denom = dot00 * dot11 - dot01 * dot01;
  if (denom === 0) return false;
  const u = (dot11 * dot02 - dot01 * dot12) / denom;
  const v = (dot00 * dot12 - dot01 * dot02) / denom;
  return u >= 0 && v >= 0 && u + v <= 1;
}

function chunk(type: string, data: Buffer): Buffer {
  const name = Buffer.from(type);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([name, data])), 0);
  return Buffer.concat([length, name, data, crc]);
}

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}
