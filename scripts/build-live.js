// Builds dist/live.html: the real engine and the page in one file, with no server.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const at = (p) => fileURLToPath(new URL(`../${p}`, import.meta.url));
const out = await build({ entryPoints: [at('web/live/main.js')], bundle: true, write: false, format: 'esm', minify: true, platform: 'browser', target: 'es2022',
  alias: { 'node:crypto': at('web/live/crypto.js') }, external: ['node:sqlite', 'node:fs', 'node:path', 'pg', 'fs', 'path', 'crypto'], logLevel: 'warning' });
const js = out.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
const page = readFileSync(at('web/live/index.html'), 'utf8').replace('/*CSS*/', () => `@font-face{font-family:"Source Serif";src:url(data:font/woff2;base64,${readFileSync(at('web/live/serif.woff2')).toString('base64')}) format("woff2");font-weight:200 900}\n${readFileSync(at('web/live/style.css'), 'utf8')}`).replace('/*SHOT*/', () => readFileSync(at('web/live/screen.jpg')).toString('base64')).replace('<script>/*JS*/</script>', () => `<script type="module">${js}</script>`);
mkdirSync(at('dist'), { recursive: true });
writeFileSync(at('dist/live.html'), page);
console.log(`dist/live.html ${(page.length / 1024).toFixed(0)} KB`);
