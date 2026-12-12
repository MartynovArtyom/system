// Собирает deploy/worker.js — файл, который браузерный агент вставляет в редактор Cloudflare.
// Это src/worker.ts без типов: TypeScript только убирает типы, логика та же.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { transpileDeploy } from './transpile.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const src = readFileSync(`${root}src/worker.ts`, 'utf8');
writeFileSync(`${root}deploy/worker.js`, transpileDeploy(src));
console.log('deploy/worker.js собран');
