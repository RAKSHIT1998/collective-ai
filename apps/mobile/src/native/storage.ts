// Persistence. Tokens live in the OS keychain/keystore (SecureStore); local
// conversations and settings in AsyncStorage on the device only.
import * as SecureStore from 'expo-secure-store';
import AsyncStorage from '@react-native-async-storage/async-storage';
import type { Tokens, TokenStore } from '../core/api';
import type { RoutingPreference } from '../core/routing';

const TOKENS = 'collective.tokens.v1';

export const secureTokenStore: TokenStore = {
  async load() {
    const s = await SecureStore.getItemAsync(TOKENS);
    return s ? (JSON.parse(s) as Tokens) : null;
  },
  async save(t) {
    if (t) await SecureStore.setItemAsync(TOKENS, JSON.stringify(t));
    else await SecureStore.deleteItemAsync(TOKENS);
  },
};

export interface Settings {
  onboarded: boolean;
  routing: RoutingPreference;
  theme: 'system' | 'dark' | 'light';
  activeModel: string | null;
  retentionDays: number; // 0 = keep until deleted
  notifyOnComplete: boolean;
  syncHistory: boolean; // upload local-only chats to account history (off by default)
  coordinatorUrl: string | null; // override of EXPO_PUBLIC_COORDINATOR_URL
}

export const defaultSettings: Settings = {
  onboarded: false,
  routing: 'local_only', // shared is never default without informed consent
  theme: 'system',
  activeModel: null,
  retentionDays: 0,
  notifyOnComplete: true,
  syncHistory: false,
  coordinatorUrl: null,
};

const SETTINGS = 'collective.settings.v1';
export async function loadSettings(): Promise<Settings> {
  const s = await AsyncStorage.getItem(SETTINGS);
  return { ...defaultSettings, ...(s ? JSON.parse(s) : {}) };
}
export async function saveSettings(s: Settings): Promise<void> {
  await AsyncStorage.setItem(SETTINGS, JSON.stringify(s));
}

// ---------------------------------------------------------------- conversations
// Stored as an index plus one key per conversation so long histories are
// loaded on demand, never all at once.
export interface StoredMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  model: string;
  route: 'local' | 'shared';
  jobId?: string; // shared jobs: used to resume after restart
  status?: 'streaming' | 'done' | 'error' | 'stopped';
  source?: string; // human-readable execution source
  createdAt: number;
}
export interface ConversationMeta {
  id: string;
  title: string;
  privacy: 'local_only' | 'shared_allowed';
  updatedAt: number;
}

const INDEX = 'collective.conv.index.v1';
const convKey = (id: string) => `collective.conv.${id}`;

export async function listConversations(): Promise<ConversationMeta[]> {
  const s = await AsyncStorage.getItem(INDEX);
  const all: ConversationMeta[] = s ? JSON.parse(s) : [];
  return all.sort((a, b) => b.updatedAt - a.updatedAt);
}
async function saveIndex(all: ConversationMeta[]) {
  await AsyncStorage.setItem(INDEX, JSON.stringify(all));
}
export async function upsertConversation(meta: ConversationMeta): Promise<void> {
  const all = (await listConversations()).filter((c) => c.id !== meta.id);
  await saveIndex([meta, ...all]);
}
export async function loadMessages(id: string): Promise<StoredMessage[]> {
  const s = await AsyncStorage.getItem(convKey(id));
  return s ? JSON.parse(s) : [];
}
export async function saveMessages(id: string, msgs: StoredMessage[]): Promise<void> {
  await AsyncStorage.setItem(convKey(id), JSON.stringify(msgs));
}
export async function deleteConversation(id: string): Promise<void> {
  await AsyncStorage.removeItem(convKey(id));
  await saveIndex((await listConversations()).filter((c) => c.id !== id));
}
export async function deleteAllConversations(): Promise<void> {
  const all = await listConversations();
  await AsyncStorage.multiRemove([INDEX, ...all.map((c) => convKey(c.id))]);
}
/** Applies the retention setting. */
export async function enforceRetention(days: number): Promise<number> {
  if (!days) return 0;
  const cutoff = Date.now() - days * 86400_000;
  const old = (await listConversations()).filter((c) => c.updatedAt < cutoff);
  for (const c of old) await deleteConversation(c.id);
  return old.length;
}
