// npm run screen: the screen over a pretend office. Set AGENT_PG to use Postgres.
import { openEngine } from '../src/engine.js';
import { serveScreen } from '../src/screen.js';
import { office, fill } from './office.js';

const engine = openEngine(process.env.AGENT_PG || 'office.db', office);
await fill(engine);
const screen = await serveScreen(engine, { port: Number(process.env.PORT ?? 4300), host: process.env.HOST ?? '127.0.0.1', key: process.env.AGENT_KEY });
console.log(`Screen: http://127.0.0.1:${screen.port}/#key=${screen.key}`);
for (;;) if (!(await engine.tick())) await new Promise((r) => setTimeout(r, 300));
