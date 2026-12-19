import 'dotenv/config';
import './lib/quiet.js';
import { start } from './lib/wa.js';
import { startTelegram } from './lib/telegram.js';

process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e));
process.on('uncaughtException', (e) => console.error('[uncaughtException]', e));

console.log('Stain Afk Bot starting...');
startTelegram();
await start();
