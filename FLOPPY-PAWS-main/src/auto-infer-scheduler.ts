import { randomInt } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

const statePath = resolve('.data/auto-infer-schedule.json');
const startMinute = 8 * 60;
const endMinute = 22 * 60;

export type AutoInferenceJob = {
  at: string;
  status: 'pending' | 'running' | 'finished' | 'skipped';
};

export type AutoInferenceDay = {
  budgetVersion: 4;
  date: string;
  jobs: AutoInferenceJob[];
  spentRaw: string;
  stopped: boolean;
  stoppedReason?: 'low_balance' | 'balance_check_failed' | 'daily_cap' | 'session_cap' | 'schedule_migration' | 'spend_limit_migration' | 'configuration' | 'unresolved' | 'dependency_update_required';
};

export async function getTodaySchedule(now = new Date()): Promise<AutoInferenceDay> {
  const date = localDateKey(now);
  try {
    const parsed = JSON.parse(await readFile(statePath, 'utf8')) as Omit<Partial<AutoInferenceDay>, 'budgetVersion' | 'stoppedReason'> & {
      budgetVersion?: number;
      stoppedReason?: AutoInferenceDay['stoppedReason'];
    };
    if (typeof parsed.date === 'string' && Array.isArray(parsed.jobs)
      && parsed.jobs.every((job) => job && typeof job.at === 'string'
        && Number.isFinite(Date.parse(job.at))
        && ['pending', 'running', 'finished', 'skipped'].includes(String(job.status)))
      && typeof parsed.spentRaw === 'string' && /^\d+$/.test(parsed.spentRaw)
      && typeof parsed.stopped === 'boolean'
      && (parsed.stoppedReason === undefined || ['low_balance', 'balance_check_failed', 'daily_cap', 'session_cap', 'schedule_migration', 'spend_limit_migration', 'configuration', 'unresolved', 'dependency_update_required'].includes(parsed.stoppedReason))
      && (parsed.budgetVersion === undefined || parsed.budgetVersion === 2 || parsed.budgetVersion === 3 || parsed.budgetVersion === 4)) {
      if (parsed.budgetVersion === 4 && parsed.date === date) return parsed as AutoInferenceDay;

      if (parsed.budgetVersion !== 4) {
        const migrated = { ...parsed, budgetVersion: 4, date, stopped: true, stoppedReason: 'schedule_migration' } as AutoInferenceDay;
        for (const job of migrated.jobs) if (job.status === 'pending') job.status = 'skipped';
        await saveTodaySchedule(migrated);
        return migrated;
      }
    }
    if (parsed.date === date) throw new Error('Automatic inference schedule state is invalid; refusing to create a replacement schedule.');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error('Automatic inference schedule state is unreadable; refusing to create a replacement schedule.');
    }
  }

  const jobs = createJobs(date);
  const schedule: AutoInferenceDay = { budgetVersion: 4, date, jobs, spentRaw: '0', stopped: false };
  await saveTodaySchedule(schedule);
  return schedule;
}

export async function saveTodaySchedule(schedule: AutoInferenceDay): Promise<void> {
  await mkdir(dirname(statePath), { recursive: true });
  await writeFile(statePath, `${JSON.stringify(schedule, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
}

export function nextLocalMorning(now = new Date()): Date {
  return new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() + 1,
    Math.floor(startMinute / 60),
    startMinute % 60,
  );
}

export function localDateKey(now = new Date()): string {
  return `${now.getFullYear()}-${twoDigits(now.getMonth() + 1)}-${twoDigits(now.getDate())}`;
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
  return `${prompts[randomInt(prompts.length)]} Give a thorough, useful answer with clear sections, concrete examples, and practical detail. Aim to use the available response budget while staying focused and accurate.`;
}

function createJobs(date: string): AutoInferenceJob[] {
  const count = randomInt(3, 6);
  const minutes = new Set<number>();
  while (minutes.size < count) minutes.add(randomInt(startMinute, endMinute));
  const [year, month, day] = date.split('-').map(Number);
  return [...minutes]
    .sort((left, right) => left - right)
    .map((minute) => ({
      at: new Date(year!, month! - 1, day!, Math.floor(minute / 60), minute % 60).toISOString(),
      status: 'pending',
    }));
}

function twoDigits(value: number): string {
  return String(value).padStart(2, '0');
}
