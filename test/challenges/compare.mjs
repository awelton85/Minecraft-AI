#!/usr/bin/env node
// Per-course delta table between two challenge-suite result files.
//   node test/challenges/compare.mjs before.json after.json [--keys]
import { readFileSync } from 'node:fs';

const [fa, fb] = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const showKeys = process.argv.includes('--keys');
if (!fa || !fb) { console.error('usage: compare.mjs a.json b.json [--keys]'); process.exit(2); }
const A = JSON.parse(readFileSync(fa, 'utf8'));
const B = JSON.parse(readFileSync(fb, 'utf8'));

const fmtN = (v) => (v === null || v === undefined ? '-' : String(v));
/** "a -> b" with a marker: '+' better, '-' worse (lowerBetter decides the direction). */
function delta(a, b, lowerBetter = true, eps = 0) {
  const s = `${fmtN(a)} -> ${fmtN(b)}`;
  if (a === null || a === undefined || b === null || b === undefined || Math.abs(a - b) <= eps) return s;
  return s + ((b < a) === lowerBetter ? '  +' : '  -');
}

const rows = [['course', 'success', 'median s', 'stuck', 'deaths', 'mean dmg', 'rubber', 'hung/threw']];
const names = [...new Set([...Object.keys(A.courses), ...Object.keys(B.courses)])];
let better = 0, worse = 0;
for (const n of names) {
  const a = A.courses[n]?.summary, b = B.courses[n]?.summary;
  if (!a || !b) { rows.push([n, a ? 'only in A' : 'only in B', '', '', '', '', '', '']); continue; }
  const sr = delta(a.successRate, b.successRate, false);
  if (sr.endsWith('+')) better++; else if (sr.endsWith('-')) worse++;
  rows.push([
    n,
    `${a.successes}/${a.runs} -> ${b.successes}/${b.runs}${sr.endsWith('+') ? '  +' : sr.endsWith('-') ? '  -' : ''}`,
    delta(a.medianTimeS, b.medianTimeS, true, Math.max(1, 0.15 * (a.medianTimeS ?? 0))),
    delta(a.stuck, b.stuck),
    delta(a.deaths, b.deaths),
    delta(a.meanDamage, b.meanDamage, true, 1),
    delta(a.forcedMoves, b.forcedMoves),
    delta(a.hung + a.thrown, b.hung + b.thrown),
  ]);
  if (showKeys) {
    for (const k of new Set([...Object.keys(a.keys ?? {}), ...Object.keys(b.keys ?? {})])) {
      rows.push([`  ${k}`, `${fmtN(a.keys?.[k])} -> ${fmtN(b.keys?.[k])}`, '', '', '', '', '', '']);
    }
  }
}
const w = rows[0].map((_, i) => Math.max(...rows.map((r) => String(r[i]).length)));
console.log(`A: ${A.label} (${A.date}, commit ${A.commit}, mineflayer ${A.versions?.mineflayer}, x${A.repeat})`);
console.log(`B: ${B.label} (${B.date}, commit ${B.commit}, mineflayer ${B.versions?.mineflayer}, x${B.repeat})\n`);
rows.forEach((r, j) => {
  console.log(r.map((c, i) => String(c).padEnd(w[i])).join('  '));
  if (j === 0) console.log(w.map((x) => '-'.repeat(x)).join('  '));
});
console.log(`\n'+' = B better, '-' = B worse. Success rate: ${better} courses better, ${worse} worse. Times only flagged beyond 15%.`);
console.log('With 3 runs a course, a one-run difference is within the noise: rerun the course with --repeat 10 before believing it.');
