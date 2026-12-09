import { randomInt } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

const statePath = resolve('.data/auto-infer-schedule.json');
const timezone = 'Africa/Lagos';
const startMinute = 8 * 60;
const endMinute = 22 * 60;

export type AutoInferenceJob = {
  at: string;
  status: 'pending' | 'running' | 'finished' | 'skipped';
};

export type AutoInferenceDay = {
  date: string;
  jobs: AutoInferenceJob[];
  spentRaw: string;
  stopped: boolean;
  stoppedReason?: 'low_balance' | 'balance_check_failed' | 'daily_cap' | 'configuration' | 'unresolved' | 'dependency_update_required';
};

export async function getTodaySchedule(now = new Date()): Promise<AutoInferenceDay> {
  const date = lagosDateKey(now);
  try {
    const parsed = JSON.parse(await readFile(statePath, 'utf8')) as Partial<AutoInferenceDay>;
    if (parsed.date === date && Array.isArray(parsed.jobs)
      && parsed.jobs.every((job) => job && typeof job.at === 'string'
        && Number.isFinite(Date.parse(job.at))
        && ['pending', 'running', 'finished', 'skipped'].includes(String(job.status)))
      && typeof parsed.spentRaw === 'string' && /^\d+$/.test(parsed.spentRaw)
      && typeof parsed.stopped === 'boolean'
      && (parsed.stoppedReason === undefined || ['low_balance', 'balance_check_failed', 'daily_cap', 'configuration', 'unresolved', 'dependency_update_required'].includes(parsed.stoppedReason))) {
      return parsed as AutoInferenceDay;
    }
    if (parsed.date === date) throw new Error('Automatic inference schedule state is invalid; refusing to create a replacement schedule.');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error('Automatic inference schedule state is unreadable; refusing to create a replacement schedule.');
    }
  }

  const jobs = createJobs(date);
  const schedule: AutoInferenceDay = { date, jobs, spentRaw: '0', stopped: false };
  await saveTodaySchedule(schedule);
  return schedule;
}

export async function saveTodaySchedule(schedule: AutoInferenceDay): Promise<void> {
  await mkdir(dirname(statePath), { recursive: true });
  await writeFile(statePath, `${JSON.stringify(schedule, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
}

export function nextLagosMorning(now = new Date()): Date {
  const { year, month, day } = dateParts(now);
  const nextDate = new Date(Date.UTC(year, month - 1, day + 1));
  const date = `${nextDate.getUTCFullYear()}-${twoDigits(nextDate.getUTCMonth() + 1)}-${twoDigits(nextDate.getUTCDate())}`;
  return localTimeToUtc(date, startMinute);
}

export function lagosDateKey(now = new Date()): string {
  const { year, month, day } = dateParts(now);
  return `${year}-${twoDigits(month)}-${twoDigits(day)}`;
}

export function randomPrompt(): string {
  const prompts = [
    'Explain one useful idea from probability in plain language, with a short example.',
    'Give a concise explanation of how a Merkle tree helps verify data.',
    'Suggest a practical way to reduce energy use in a small office and explain why it helps.',
    'Compare breadth-first search and depth-first search in a short example.',
    'Describe a simple experiment that demonstrates the greenhouse effect.',
    'Explain the difference between authentication and authorization with an everyday analogy.',
    'Write a four-line poem about a robot learning to garden.',
    'Give three steps for checking whether a source of information is reliable.',
    'Explain why compression can reduce file size, using a simple example.',
    'Describe one historical invention that changed how people communicate.',
  ];
  return prompts[randomInt(prompts.length)]!;
}

function createJobs(date: string): AutoInferenceJob[] {
  const count = randomInt(3, 6);
  const minutes = new Set<number>();
  while (minutes.size < count) minutes.add(randomInt(startMinute, endMinute));
  return [...minutes]
    .sort((left, right) => left - right)
    .map((minute) => ({ at: localTimeToUtc(date, minute).toISOString(), status: 'pending' }));
}

function localTimeToUtc(date: string, minute: number): Date {
  const [year, month, day] = date.split('-').map(Number);
  const target = Date.UTC(year!, month! - 1, day!, Math.floor(minute / 60), minute % 60);
  let guess = target;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const local = dateParts(new Date(guess));
    const actualAsUtc = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute);
    guess += target - actualAsUtc;
  }
  return new Date(guess);
}

function dateParts(date: Date): { year: number; month: number; day: number; hour: number; minute: number } {
  const values = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const part = (type: string): number => Number(values.find((value) => value.type === type)?.value);
  return { year: part('year'), month: part('month'), day: part('day'), hour: part('hour'), minute: part('minute') };
}

function twoDigits(value: number): string {
  return String(value).padStart(2, '0');
}
