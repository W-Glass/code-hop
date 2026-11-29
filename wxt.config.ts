import fs from 'node:fs';
import { defineConfig } from 'wxt';

function detectBraveBinary(): string | undefined {
  if (process.env.BRAVE_BINARY) {
    return process.env.BRAVE_BINARY;
  }

  const candidates =
    process.platform === 'darwin'
      ? ['/Applications/Brave Browser.app/Contents/MacOS/Brave Browser']
      : process.platform === 'win32'
        ? [
            'C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe',
            'C:\\Program Files (x86)\\BraveSoftware\\Brave-Browser\\Application\\brave.exe',
          ]
        : ['/usr/bin/brave-browser', '/usr/bin/brave', '/snap/bin/brave'];

  return candidates.find((candidate) => fs.existsSync(candidate));
}

const braveBinary = detectBraveBinary();
const chromeBinary = process.env.CHROME_BINARY;

export default defineConfig({
  manifest: ({ browser }) => ({
    name: 'Code Hop',
    description: 'IDE-like Ctrl+Click code navigation for GitHub and Bitbucket',
    version: '0.1.0',
    icons: {
      16: 'icon/16.png',
      32: 'icon/32.png',
      48: 'icon/48.png',
      96: 'icon/96.png',
      128: 'icon/128.png',
    },
    permissions: ['storage'],
    host_permissions: [
      'https://github.com/*',
      'https://raw.githubusercontent.com/*',
      'https://bitbucket.org/*',
    ],
    ...(browser === 'firefox'
      ? {
          browser_specific_settings: {
            gecko: {
              id: 'code-hop@example.com',
              strict_min_version: '109.0',
            },
          },
        }
      : {}),
  }),
  runner: {
    binaries: {
      ...(braveBinary ? { brave: braveBinary } : {}),
      ...(chromeBinary ? { chrome: chromeBinary } : {}),
    },
  },
});
