// Is the Node major this project runs on (.nvmrc) still supported? Node's own release schedule decides.
//   node scripts/node-eol.mjs      — exit 1 when the major is past its end of life, or the schedule has no date for it
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const SCHEDULE = 'https://raw.githubusercontent.com/nodejs/Release/main/schedule.json';

/**
 * @param {Record<string, { end?: string } | undefined>} schedule
 * @param {string} major
 * @param {Date} today
 * @returns {{ supported: boolean, line: string }}
 */
export function nodeSupport(schedule, major, today) {
  const end = schedule[`v${major}`]?.end;
  // No date is a failure too: a check that cannot tell must not print OK.
  if (!end || Number.isNaN(Date.parse(end))) return { supported: false, line: `Node's release schedule has no end date for v${major}` };
  return today.getTime() < Date.parse(end)
    ? { supported: true, line: `Node ${major} is supported until ${end}` }
    : { supported: false, line: `Node ${major} reached its end of life on ${end}` };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const major = readFileSync(new URL('../.nvmrc', import.meta.url), 'utf8').trim();
  let schedule;
  try {
    const response = await fetch(SCHEDULE, { signal: AbortSignal.timeout(20_000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    schedule = JSON.parse(await response.text());
  } catch (error) {
    console.error(`node-eol: could not read ${SCHEDULE}: ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  }
  const { supported, line } = nodeSupport(schedule, major, new Date());
  (supported ? console.log : console.error)(`node-eol: ${line}`);
  process.exit(supported ? 0 : 1);
}
