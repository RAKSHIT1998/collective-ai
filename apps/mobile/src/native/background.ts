// Background reliability for shared jobs.
//
// Generation always runs server-side, so locking the phone or switching apps
// never stops it. We persist the ids of unfinished jobs; on return to the
// foreground (or a relaunch after the OS killed the app) the chat screen
// resumes each stream from its last sequence number. A periodic background
// task (OS-scheduled, best effort, ~15 min minimum on both platforms) checks
// unfinished jobs and posts a local notification when one completes.
//
// We do NOT keep the app alive artificially. iOS grants only short,
// system-scheduled background windows; long jobs are covered by resuming on
// next open (and, once configured, server push — see docs/mobile/background.md).
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as BackgroundTask from 'expo-background-task';
import * as TaskManager from 'expo-task-manager';
import * as Notifications from 'expo-notifications';
import { ApiClient } from '../core/api';
import { TERMINAL } from '../core/jobs';
import { secureTokenStore } from './storage';

const KEY = 'collective.pendingJobs.v1';
export const TASK = 'collective-check-jobs';

export interface PendingJob {
  jobId: string;
  conversationId: string;
  messageId: string;
  lastSeq: number;
  startedAt: number;
}

export async function pendingJobs(): Promise<PendingJob[]> {
  const s = await AsyncStorage.getItem(KEY);
  return s ? JSON.parse(s) : [];
}
export async function trackJob(p: PendingJob): Promise<void> {
  const all = (await pendingJobs()).filter((j) => j.jobId !== p.jobId);
  await AsyncStorage.setItem(KEY, JSON.stringify([...all, p]));
}
export async function untrackJob(jobId: string): Promise<void> {
  await AsyncStorage.setItem(KEY, JSON.stringify((await pendingJobs()).filter((j) => j.jobId !== jobId)));
}

let baseUrl = '';
export function configureBackground(url: string) {
  baseUrl = url;
}

TaskManager.defineTask(TASK, async () => {
  try {
    const jobs = await pendingJobs();
    if (!jobs.length || !baseUrl) return BackgroundTask.BackgroundTaskResult.Success;
    const api = new ApiClient({ baseUrl, tokens: secureTokenStore });
    for (const p of jobs) {
      const j = await api.job(p.jobId);
      if (TERMINAL.has(j.status)) {
        await Notifications.scheduleNotificationAsync({
          content: {
            title: j.status === 'COMPLETED' ? 'Your answer is ready' : 'Your request didn’t finish',
            body: j.status === 'COMPLETED' ? 'Open Collective AI to read the response.' : 'Open Collective AI to retry or run it on your device.',
            data: { conversationId: p.conversationId },
          },
          trigger: null,
        });
        await untrackJob(p.jobId);
      }
    }
    return BackgroundTask.BackgroundTaskResult.Success;
  } catch {
    return BackgroundTask.BackgroundTaskResult.Failed;
  }
});

export async function enableBackgroundChecks(): Promise<void> {
  const status = await BackgroundTask.getStatusAsync();
  if (status === BackgroundTask.BackgroundTaskStatus.Available) {
    await BackgroundTask.registerTaskAsync(TASK, { minimumInterval: 15 });
  }
}

export async function requestNotificationPermission(): Promise<boolean> {
  const cur = await Notifications.getPermissionsAsync();
  if (cur.granted) return true;
  return (await Notifications.requestPermissionsAsync()).granted;
}
