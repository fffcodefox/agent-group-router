import fs from 'node:fs';
import { codexDecision } from './guard.mjs';

const payload = JSON.parse(fs.readFileSync(0, 'utf8'));
process.stdout.write(JSON.stringify(codexDecision(payload)));
