import http from 'http';
http.createServer((req, res) => res.end('Slimey alive')).listen(process.env.PORT || 3000);
import 'dotenv/config';
import './quiet.js';
import { start } from './wa.js';
import { startTelegram } from './telegram.js';
const pkg = JSON.parse(readFileSync('./package.json', 'utf8'));
const stale = Object.entries(pkg.dependencies || {})
  .filter(([name, spec]) => {
    const file = `./node_modules/${name}/package.json`;
    if (!existsSync(file)) return true;
    if (/^\d/.test(spec)) return JSON.parse(readFileSync(file, 'utf8')).version !== spec; // exact pins must match
    return false;
  })
  .map(([name]) => name);

if (stale.length) {
  console.log(`[setup] Installing/updating: ${stale.join(', ')} ...`);
  try {
    execSync('npm install --omit=dev --no-audit --no-fund', { stdio: 'inherit' });
    console.log('[setup] Dependencies ready.');
  } catch (e) {
    console.error('[setup] npm install failed (git must be installed for Baileys):', e.message);
    process.exit(1);
  }
}

await import('./app.js');
