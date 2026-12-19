import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

const activityPath = resolve('.data/activity.json');
export type ActivityStatus = 'running' | 'settled' | 'pending' | 'failed' | 'nonqualifying' | 'free';
export type Activity = {
  id: string;
  startedAt: string;
  finishedAt?: string;
  route: string;
  model: string;
  status: ActivityStatus;
  channel?: string;
  settleTx?: string;
  error?: string;
};

function channelIdFromError(error: string | undefined): string | undefined {
  return error?.match(/\bchannel\b\s*:?\s*(0x[0-9a-f]{64})/i)?.[1];
}

async function readActivities(): Promise<Activity[]> {
  try {
    const value = JSON.parse(await readFile(activityPath, 'utf8')) as { activities?: unknown };
    return Array.isArray(value.activities)
      ? value.activities.filter((row): row is Activity => Boolean(row && typeof row === 'object' && 'id' in row && 'status' in row))
      : [];
  } catch {
    return [];
  }
}

async function writeActivities(activities: Activity[]): Promise<void> {
  await mkdir(dirname(activityPath), { recursive: true });
  await writeFile(activityPath, `${JSON.stringify({ activities: activities.slice(-1000) }, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
}

async function markStalePreChannelActivitiesFailed(activities: Activity[]): Promise<void> {
  const staleCutoff = Date.now() - 30 * 60 * 1000;
  let changed = false;
  for (const activity of activities) {
    if ((activity.status !== 'running' && activity.status !== 'pending')
      || channelIdFromError(activity.error) || /^0x[0-9a-f]{64}$/i.test(activity.channel ?? '')
      || !Number.isFinite(Date.parse(activity.startedAt)) || Date.parse(activity.startedAt) >= staleCutoff) continue;
    activity.status = 'failed';
    activity.finishedAt ??= new Date().toISOString();
    activity.error = [activity.error, 'Marked failed: no channel ID was recorded within 30 minutes, so no on-chain escrow is known to recover.'].filter(Boolean).join(' ').slice(0, 500);
    changed = true;
  }
  if (changed) await writeActivities(activities);
}

export async function recordInferenceStarted(route: string, model: string): Promise<string> {
  const activities = await readActivities();
  const id = randomUUID();
  activities.push({ id, startedAt: new Date().toISOString(), route, model, status: 'running' });
  await writeActivities(activities);
  return id;
}

export async function recordInferenceFinished(
  id: string,
  result: { status: Exclude<ActivityStatus, 'running'>; channel?: string; settleTx?: string; error?: string },
): Promise<void> {
  const activities = await readActivities();
  const item = activities.find((activity) => activity.id === id);
  if (!item) throw new Error('Inference activity record was not found.');
  if (item.status === 'settled' && result.status !== 'settled') return;
  item.finishedAt = new Date().toISOString();
  item.status = result.status;
  const channel = result.channel ?? channelIdFromError(result.error);
  if (channel) item.channel = channel;
  if (result.settleTx) item.settleTx = result.settleTx;
  if (result.error) item.error = result.error.slice(0, 500);
  await writeActivities(activities);
}

/** Transition a pending channel exactly once after finalized settlement evidence arrives. */
export async function recordInferenceSettled(id: string, channel: string, settleTx?: string): Promise<boolean> {
  const activities = await readActivities();
  const item = activities.find((activity) => activity.id === id);
  if (!item || item.status !== 'pending' || item.channel?.toLowerCase() !== channel.toLowerCase()) return false;
  item.status = 'settled';
  item.finishedAt = new Date().toISOString();
  if (settleTx) item.settleTx = settleTx;
  item.error = undefined;
  await writeActivities(activities);
  return true;
}

export async function recordInferenceStuck(id: string, channel: string): Promise<boolean> {
  const activities = await readActivities();
  const item = activities.find((activity) => activity.id === id);
  if (!item || item.status !== 'pending' || item.channel?.toLowerCase() !== channel.toLowerCase()
    || item.error?.includes('Stuck channel deduction recorded')) return false;
  item.error = [item.error, 'Stuck channel deduction recorded after 15 minutes without finalized settlement.'].filter(Boolean).join(' ').slice(0, 500);
  await writeActivities(activities);
  return true;
}

export async function inferenceStats(): Promise<{
  attempts: number;
  settled: number;
  failed: number;
  pending: number;
  nonqualifying: number;
  freeUnscored: number;
  lastStartedAt?: string;
}> {
  const activities = await readActivities();
  await markStalePreChannelActivitiesFailed(activities);
  return {
    attempts: activities.length,
    settled: activities.filter(({ status }) => status === 'settled').length,
    failed: activities.filter(({ status }) => status === 'failed').length,
    pending: activities.filter(({ status }) => status === 'pending' || status === 'running').length,
    nonqualifying: activities.filter(({ status }) => status === 'nonqualifying').length,
    freeUnscored: activities.filter(({ route }) => route === 'testnet-broker-free').length,
    lastStartedAt: activities
      .map(({ startedAt }) => startedAt)
      .filter((startedAt) => Number.isFinite(Date.parse(startedAt)))
      .sort((a, b) => Date.parse(b) - Date.parse(a))[0],
  };
}

export async function unsettledInferenceReports(): Promise<Activity[]> {
  const activities = await readActivities();
  await markStalePreChannelActivitiesFailed(activities);
  return activities
    .filter((activity) => activity.status === 'pending' || activity.status === 'running')
    .map((activity) => ({ ...activity, channel: activity.channel ?? channelIdFromError(activity.error) }))
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
}
