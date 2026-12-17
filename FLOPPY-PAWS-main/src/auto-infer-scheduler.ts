import { randomInt } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

const statePath = resolve('.data/auto-infer-schedule.json');

export type AutoInferenceJob = {
  at: string;
  status: 'pending' | 'running' | 'finished' | 'skipped';
};

export type AutoInferenceDay = {
  budgetVersion: 5;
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
      && (parsed.budgetVersion === undefined || parsed.budgetVersion === 2 || parsed.budgetVersion === 3 || parsed.budgetVersion === 4 || parsed.budgetVersion === 5)) {
      if (parsed.date === date) {
        if (parsed.budgetVersion === 5) return parsed as AutoInferenceDay;
        const migrated = { ...parsed, budgetVersion: 5 } as AutoInferenceDay;
        if (['daily_cap', 'session_cap', 'schedule_migration', 'spend_limit_migration'].includes(migrated.stoppedReason ?? '')) {
          migrated.stopped = false;
          delete migrated.stoppedReason;
        }
        if (!migrated.stopped && !migrated.jobs.some((job) => job.status === 'pending' || job.status === 'running')) {
          migrated.jobs.push({ at: new Date(now.getTime() + 1000).toISOString(), status: 'pending' });
        }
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
  const schedule: AutoInferenceDay = { budgetVersion: 5, date, jobs, spentRaw: '0', stopped: false };
  await saveTodaySchedule(schedule);
  return schedule;
}

export async function saveTodaySchedule(schedule: AutoInferenceDay): Promise<void> {
  await mkdir(dirname(statePath), { recursive: true });
  await writeFile(statePath, `${JSON.stringify(schedule, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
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

function createJobs(_date: string): AutoInferenceJob[] {
  return [{ at: new Date(Date.now() + 1000).toISOString(), status: 'pending' }];
}

function twoDigits(value: number): string {
  return String(value).padStart(2, '0');
}
