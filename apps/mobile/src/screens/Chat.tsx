// Chat: local (llama.rn) or shared (coordinator) generation with streaming,
// stop, regenerate, copy, edit, per-conversation privacy and honest source
// labels. Shared jobs survive app restarts: unfinished ones are resumed from
// the coordinator's durable event log.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { FlatList, KeyboardAvoidingView, Platform, Pressable, Text, TextInput, View } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ApiError, ChatMessage } from '../core/api';
import { followJob, newIdempotencyKey } from '../core/jobs';
import { decideRoute, Decision, fitsInMemory, Route } from '../core/routing';
import { useApp } from '../state/AppState';
import * as storage from '../native/storage';
import type { ConversationMeta, StoredMessage } from '../native/storage';
import * as modelStore from '../native/modelStore';
import * as local from '../native/localLlm';
import { trackJob, untrackJob } from '../native/background';
import { xhrTransport } from '../native/xhrTransport';
import { Badge, Button, EmptyState, ErrorBanner, IconButton, NetworkDot, Segmented, Sheet } from '../ui/components';
import { Markdown } from '../ui/Markdown';
import { radius, space, type, useTheme } from '../ui/theme';

const uid = () => Math.random().toString(36).slice(2) + Date.now().toString(36);
const MAX_HISTORY_CHARS = 12000; // keep prompts inside small-model context windows

function historyFor(msgs: StoredMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  let n = 0;
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (m.status === 'error' || !m.content) continue;
    n += m.content.length;
    if (n > MAX_HISTORY_CHARS && out.length) break;
    out.unshift({ role: m.role, content: m.content });
  }
  return out;
}

function sourceLabel(v: { worker_kind: string; region: string } | undefined): string {
  if (!v) return 'Shared network';
  const kind = v.worker_kind === 'gpu_server' ? 'GPU server' : v.worker_kind === 'mobile' ? 'phone' : v.worker_kind;
  return `Shared network · ${kind}${v.region ? ` · ${v.region}` : ''}`;
}

export function Chat({ openModels }: { openModels: () => void }) {
  const c = useTheme();
  const insets = useSafeAreaInsets();
  const app = useApp();
  const [convs, setConvs] = useState<ConversationMeta[]>([]);
  const [conv, setConv] = useState<ConversationMeta | null>(null);
  const [msgs, setMsgs] = useState<StoredMessage[]>([]);
  const [input, setInput] = useState('');
  const [editing, setEditing] = useState<string | null>(null); // message id being edited
  const [busy, setBusy] = useState<null | { route: Route; messageId: string; jobId?: string }>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [banner, setBanner] = useState<{ msg: string; action?: () => void; actionLabel?: string } | null>(null);
  const [ask, setAsk] = useState<{ decision: Extract<Decision, { kind: 'ask' }>; text: string } | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [menuFor, setMenuFor] = useState<StoredMessage | null>(null);
  const [renaming, setRenaming] = useState<ConversationMeta | null>(null);
  const [renameText, setRenameText] = useState('');
  const aborts = useRef(new Map<string, AbortController>());
  const listRef = useRef<FlatList<StoredMessage>>(null);
  const msgsRef = useRef(msgs);
  msgsRef.current = msgs;

  const model = app.models.find((m) => m.id === app.settings.activeModel) ?? null;
  const installedModel = app.settings.activeModel ? modelStore.installed(app.settings.activeModel) : null;

  // ---------------------------------------------------------------- persistence
  const persist = useCallback(async (id: string, next: StoredMessage[]) => {
    await storage.saveMessages(id, next);
  }, []);
  const mutate = useCallback((convId: string, fn: (m: StoredMessage[]) => StoredMessage[], save = true) => {
    setMsgs((cur) => {
      const next = fn(cur);
      if (save) void persist(convId, next);
      return next;
    });
  }, [persist]);

  const reloadList = useCallback(async () => setConvs(await storage.listConversations()), []);
  useEffect(() => { void reloadList(); }, [reloadList]);

  const openConv = useCallback(async (meta: ConversationMeta | null) => {
    aborts.current.forEach((a) => a.abort());
    aborts.current.clear();
    setBusy(null);
    setBanner(null);
    setEditing(null);
    setConv(meta);
    const loaded = meta ? await storage.loadMessages(meta.id) : [];
    // A local generation interrupted by an app kill cannot be resumed.
    const fixed = loaded.map((m) => (m.status === 'streaming' && m.route === 'local' ? { ...m, status: 'stopped' as const } : m));
    setMsgs(fixed);
    // Resume unfinished shared jobs from the durable event log.
    if (meta) for (const m of fixed) if (m.status === 'streaming' && m.route === 'shared' && m.jobId) void followShared(meta.id, m.id, m.jobId);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Open the most recent conversation on first load.
  const opened = useRef(false);
  useEffect(() => {
    if (!opened.current && convs.length) {
      opened.current = true;
      void openConv(convs[0]);
    }
  }, [convs, openConv]);

  // ---------------------------------------------------------------- shared
  const followShared = useCallback(async (convId: string, messageId: string, jobId: string) => {
    const ctrl = new AbortController();
    aborts.current.set(messageId, ctrl);
    setBusy({ route: 'shared', messageId, jobId });
    let lastSave = 0;
    try {
      const view = await followJob({
        api: app.api, transport: xhrTransport, jobId, fromSeq: 0, signal: ctrl.signal,
        onUpdate: (v) => {
          setStatus(v.status === 'QUEUED' ? 'Waiting for a shared worker…' : v.status === 'ASSIGNED' || v.status === 'ACCEPTED' ? 'Worker is loading…' : v.status === 'RETRYING' ? 'Worker dropped out, retrying on another…' : null);
          const now = Date.now();
          const save = now - lastSave > 1500;
          if (save) lastSave = now;
          mutate(convId, (cur) => cur.map((m) => m.id === messageId ? { ...m, content: v.text, source: sourceLabel(v.source) } : m), save);
        },
      });
      if (ctrl.signal.aborted) return;
      const done = view.status === 'COMPLETED';
      mutate(convId, (cur) => cur.map((m) => m.id === messageId ? {
        ...m, content: view.text, status: done ? 'done' : view.status === 'CANCELLED' ? 'stopped' : 'error', source: sourceLabel(view.source),
      } : m));
      if (!done && view.status !== 'CANCELLED') {
        setBanner({ msg: view.status === 'EXPIRED' ? 'No shared worker picked this up in time. Your credits were returned.' : `The request failed: ${view.error ?? 'unknown error'}. Credits for unfinished work are returned.` });
      }
      if (view.usage) app.toast(view.usage.self_hosted ? 'Ran on your own worker: no charge' : `${view.usage.credits_charged} credits used`);
      await untrackJob(jobId);
      void app.refresh();
    } catch (e) {
      if (ctrl.signal.aborted) return;
      setBanner({ msg: e instanceof ApiError ? e.message : 'Lost the connection to this answer. It keeps generating on the network; reopen the chat to resume.' });
    } finally {
      aborts.current.delete(messageId);
      setBusy((b) => (b?.messageId === messageId ? null : b));
      setStatus(null);
    }
  }, [app, mutate]);

  // ---------------------------------------------------------------- run
  const ensureConversation = async (firstText: string): Promise<ConversationMeta> => {
    if (conv) return conv;
    const meta: ConversationMeta = {
      id: uid(),
      title: firstText.slice(0, 48).replace(/\s+/g, ' ').trim() || 'New chat',
      privacy: app.settings.routing === 'local_only' ? 'local_only' : 'shared_allowed',
      updatedAt: Date.now(),
    };
    await storage.upsertConversation(meta);
    setConv(meta);
    void reloadList();
    return meta;
  };

  const decide = (privacy: ConversationMeta['privacy']): Decision => decideRoute({
    preference: app.settings.routing,
    sharedConsent: app.sharedConsent && !!app.user,
    conversationPrivacy: privacy,
    localModelReady: !!installedModel && fitsInMemory(model?.required_ram_mb ?? 0, app.device?.totalMemoryMb ?? null),
    online: app.device?.online ?? !app.networkError,
    sharedAvailable: !!app.network?.shared_available && (model?.online_workers ?? 0) > 0,
    thermalOk: true, // Expo exposes no thermal API; llama.rn load/inference errors are surfaced instead
  });

  const run = async (route: Route, meta: ConversationMeta, base: StoredMessage[]) => {
    if (!model) return;
    const assistant: StoredMessage = {
      id: uid(), role: 'assistant', content: '', model: model.id, route, status: 'streaming', createdAt: Date.now(),
      source: route === 'local' ? 'On this device' : 'Shared network',
    };
    const history = historyFor(base);
    const next = [...base, assistant];
    setMsgs(next);
    await persist(meta.id, next);
    await storage.upsertConversation({ ...meta, updatedAt: Date.now() });

    if (route === 'local') {
      setBusy({ route, messageId: assistant.id });
      try {
        if (!local.isLoaded(model.id)) {
          setStatus('Loading model…');
          await local.load(model.id, installedModel!.path, (p) => setStatus(`Loading model… ${Math.round(p)}%`));
        }
        setStatus(null);
        let acc = '';
        let lastSave = 0;
        const res = await local.generate(history, (t) => {
          acc += t;
          const now = Date.now();
          const save = now - lastSave > 1500;
          if (save) lastSave = now;
          mutate(meta.id, (cur) => cur.map((m) => (m.id === assistant.id ? { ...m, content: acc } : m)), save);
        });
        mutate(meta.id, (cur) => cur.map((m) => m.id === assistant.id ? {
          ...m, content: res.text, status: res.stopped ? 'stopped' : 'done',
          source: `On this device${res.tokensPerSecond ? ` · ${res.tokensPerSecond.toFixed(1)} tok/s` : ''}`,
        } : m));
      } catch (e) {
        mutate(meta.id, (cur) => cur.map((m) => (m.id === assistant.id ? { ...m, status: 'error' } : m)));
        setBanner({ msg: `The on-device model couldn’t run: ${(e as Error).message}. Try a smaller model or close other apps.` });
      } finally {
        setBusy(null);
        setStatus(null);
      }
      return;
    }

    // shared
    try {
      setStatus('Sending to the network…');
      const job = await app.api.submitJob({ model: model.id, messages: history, idempotencyKey: newIdempotencyKey(), max_tokens: 768 });
      mutate(meta.id, (cur) => cur.map((m) => (m.id === assistant.id ? { ...m, jobId: job.id } : m)));
      await trackJob({ jobId: job.id, conversationId: meta.id, messageId: assistant.id, lastSeq: 0, startedAt: Date.now() });
      await followShared(meta.id, assistant.id, job.id);
    } catch (e) {
      setStatus(null);
      mutate(meta.id, (cur) => cur.map((m) => (m.id === assistant.id ? { ...m, status: 'error' } : m)));
      const err = e as ApiError;
      if (err.code === 'insufficient_credits') setBanner({ msg: 'Not enough credits for this request.' });
      else if (err.code === 'no_shared_capacity' && installedModel) {
        setBanner({ msg: 'No shared worker can take this right now.', actionLabel: 'Run on device', action: () => { setBanner(null); void regenerate('local'); } });
      } else if (err.code === 'shared_consent_required') setBanner({ msg: 'Shared inference needs your consent. Turn it on in Privacy.' });
      else setBanner({ msg: err.message ?? 'Request failed.' });
    }
  };

  const proceed = async (text: string, route: Route) => {
    const meta = await ensureConversation(text);
    let base = msgsRef.current;
    if (editing) {
      const idx = base.findIndex((m) => m.id === editing);
      if (idx >= 0) base = base.slice(0, idx);
      setEditing(null);
    }
    const user: StoredMessage = { id: uid(), role: 'user', content: text, model: model!.id, route, createdAt: Date.now() };
    base = [...base, user];
    await run(route, meta, base);
  };

  const send = async () => {
    const text = input.trim();
    if (!text || busy) return;
    setBanner(null);
    if (!model) {
      setBanner({ msg: 'Choose a model first.', actionLabel: 'Models', action: openModels });
      return;
    }
    const d = decide(conv?.privacy ?? (app.settings.routing === 'local_only' ? 'local_only' : 'shared_allowed'));
    if (d.kind === 'blocked') {
      setBanner({ msg: d.reason, ...(d.action === 'download_model' ? { actionLabel: 'Models', action: openModels } : {}) });
      return;
    }
    setInput('');
    if (d.kind === 'ask') {
      setAsk({ decision: d, text });
      return;
    }
    await proceed(text, d.route);
  };

  const regenerate = async (force?: Route) => {
    if (!conv || busy) return;
    let base = msgsRef.current;
    while (base.length && base[base.length - 1].role === 'assistant') base = base.slice(0, -1);
    if (!base.length) return;
    let route: Route | undefined = force;
    if (!route) {
      const d = decide(conv.privacy);
      if (d.kind === 'blocked') return setBanner({ msg: d.reason });
      if (d.kind === 'ask') return setBanner({ msg: d.reason, actionLabel: d.options[0] === 'local' ? 'Run on device' : 'Use shared', action: () => { setBanner(null); void regenerate(d.options[0]); } });
      route = d.route;
    }
    await run(route, conv, base);
  };

  const stop = async () => {
    if (!busy) return;
    if (busy.route === 'local') await local.stop();
    else if (busy.jobId) {
      try {
        await app.api.cancelJob(busy.jobId);
      } catch {
        /* the stream reports the final state */
      }
    }
  };

  const setPrivacy = async (p: ConversationMeta['privacy']) => {
    if (!conv) return;
    if (p === 'shared_allowed' && !app.sharedConsent) {
      setBanner({ msg: 'Turn on shared inference in Privacy before allowing it for a conversation.' });
      return;
    }
    const meta = { ...conv, privacy: p };
    setConv(meta);
    await storage.upsertConversation(meta);
    void reloadList();
  };

  // ---------------------------------------------------------------- render
  const netState = app.networkError ? 'offline' : app.network?.shared_available ? 'online' : 'degraded';
  const renderItem = ({ item, index }: { item: StoredMessage; index: number }) => {
    const mine = item.role === 'user';
    const last = index === msgs.length - 1;
    return (
      <Pressable onLongPress={() => setMenuFor(item)} accessibilityHint="Long press for options" style={{ paddingHorizontal: space.lg, marginBottom: space.lg }}>
        {mine ? (
          <View style={{ alignSelf: 'flex-end', maxWidth: '86%', backgroundColor: c.userBubble, borderRadius: radius.lg, paddingHorizontal: space.md, paddingVertical: 10, opacity: editing === item.id ? 0.5 : 1 }}>
            <Text style={[type.body, { color: c.text }]} selectable>{item.content}</Text>
          </View>
        ) : (
          <View>
            {item.content ? <Markdown text={item.content} onCopied={() => app.toast('Copied')} /> : item.status === 'streaming' ? <Text style={[type.body, { color: c.textFaint }]}>{status ?? '…'}</Text> : null}
            <View style={{ flexDirection: 'row', alignItems: 'center', marginTop: space.sm, gap: space.xs }}>
              <Badge label={item.source ?? (item.route === 'local' ? 'On this device' : 'Shared network')} tone={item.route === 'local' ? 'success' : 'violet'} />
              {item.status === 'stopped' ? <Badge label="Stopped" /> : null}
              {item.status === 'error' ? <Badge label="Failed" tone="danger" /> : null}
              <View style={{ flex: 1 }} />
              {item.status !== 'streaming' ? (
                <>
                  <IconButton glyph="⧉" label="Copy response" onPress={async () => { await Clipboard.setStringAsync(item.content); app.toast('Copied'); }} />
                  {last ? <IconButton glyph="↻" label="Regenerate response" onPress={() => regenerate()} disabled={!!busy} /> : null}
                </>
              ) : null}
            </View>
          </View>
        )}
      </Pressable>
    );
  };

  return (
    <KeyboardAvoidingView style={{ flex: 1, backgroundColor: c.bg }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <View style={{ paddingTop: insets.top + space.sm, paddingHorizontal: space.md, paddingBottom: space.sm, flexDirection: 'row', alignItems: 'center', borderBottomWidth: 1, borderBottomColor: c.border }}>
        <IconButton glyph="☰" label="Conversations" onPress={() => { void reloadList(); setHistoryOpen(true); }} />
        <Pressable onPress={openModels} style={{ flex: 1, alignItems: 'center' }} accessibilityRole="button" accessibilityLabel={`Model: ${model?.name ?? 'none selected'}. Change model`}>
          <Text style={[type.heading, { color: c.text }]} numberOfLines={1}>{model?.name ?? 'Choose a model'}</Text>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
            <NetworkDot state={netState} />
            <Text style={[type.caption, { color: c.textMuted }]}>
              {conv?.privacy === 'local_only' || app.settings.routing === 'local_only' ? 'Device only' : app.network ? `${app.network.online_workers} shared worker${app.network.online_workers === 1 ? '' : 's'} online` : 'Network unavailable'}
              {app.balance ? ` · ${app.balance.available.toLocaleString()} credits` : ''}
            </Text>
          </View>
        </Pressable>
        <IconButton glyph="✎" label="New chat" onPress={() => openConv(null)} />
      </View>

      {conv && app.settings.routing !== 'local_only' ? (
        <View style={{ paddingHorizontal: space.lg, paddingTop: space.sm }}>
          <Segmented options={[{ value: 'local_only', label: 'Device only' }, { value: 'shared_allowed', label: 'Shared allowed' }]} value={conv.privacy} onChange={setPrivacy} />
        </View>
      ) : null}

      <FlatList
        ref={listRef}
        data={msgs}
        keyExtractor={(m) => m.id}
        renderItem={renderItem}
        contentContainerStyle={{ paddingTop: space.lg, flexGrow: 1 }}
        onContentSizeChange={() => listRef.current?.scrollToEnd({ animated: false })}
        ListEmptyComponent={
          <EmptyState
            title={model ? 'Ask anything' : 'No model selected'}
            body={!model ? 'Download a model to chat privately on this device.' : app.settings.routing === 'local_only' ? 'Answers are generated on this device. Nothing leaves your phone.' : 'Answers come from this device or the shared network. Each reply shows where it ran.'}
            action={!model ? <Button title="Browse models" onPress={openModels} /> : undefined}
          />
        }
        keyboardDismissMode="interactive"
      />

      {banner ? (
        <View style={{ paddingHorizontal: space.lg, paddingBottom: space.sm }}>
          <ErrorBanner message={banner.msg} onRetry={banner.action} />
        </View>
      ) : null}
      {editing ? (
        <View style={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: space.lg }}>
          <Text style={[type.caption, { color: c.accent, flex: 1 }]}>Editing message: sending replaces it and everything after it</Text>
          <Button title="Cancel" variant="ghost" onPress={() => { setEditing(null); setInput(''); }} style={{ minHeight: 32 }} />
        </View>
      ) : null}
      <View style={{ flexDirection: 'row', alignItems: 'flex-end', padding: space.md, paddingBottom: Math.max(insets.bottom, space.md), gap: space.sm }}>
        <TextInput
          value={input}
          onChangeText={setInput}
          placeholder="Message"
          placeholderTextColor={c.textFaint}
          multiline
          accessibilityLabel="Message"
          style={[type.body, { flex: 1, color: c.text, backgroundColor: c.elevated, borderRadius: 22, paddingHorizontal: space.lg, paddingTop: 12, paddingBottom: 12, maxHeight: 160, borderWidth: 1, borderColor: c.border }]}
        />
        {busy ? (
          <Pressable onPress={stop} accessibilityRole="button" accessibilityLabel="Stop generating" style={{ width: 46, height: 46, borderRadius: 23, backgroundColor: c.elevated, alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderColor: c.border }}>
            <View style={{ width: 14, height: 14, borderRadius: 3, backgroundColor: c.text }} />
          </Pressable>
        ) : (
          <Pressable onPress={send} disabled={!input.trim()} accessibilityRole="button" accessibilityLabel="Send message" style={{ width: 46, height: 46, borderRadius: 23, backgroundColor: input.trim() ? c.accent : c.elevated, alignItems: 'center', justifyContent: 'center' }}>
            <Text style={{ color: input.trim() ? c.accentText : c.textFaint, fontSize: 20, fontWeight: '700' }}>↑</Text>
          </Pressable>
        )}
      </View>

      <Sheet visible={!!ask} onClose={() => setAsk(null)} title="Choose where to run">
        <Text style={[type.body, { color: c.textMuted, marginBottom: space.lg }]}>{ask?.decision.reason}</Text>
        {ask?.decision.options.includes('shared') ? (
          <Text style={[type.small, { color: c.warning, marginBottom: space.md }]}>The worker that processes a shared request can read it.</Text>
        ) : null}
        {ask?.decision.options.map((r) => (
          <Button key={r} title={r === 'local' ? 'Run on this device' : 'Send to shared network'} onPress={() => { const t = ask.text; setAsk(null); void proceed(t, r); }} style={{ marginBottom: space.sm }} />
        ))}
        <Button title="Cancel" variant="ghost" onPress={() => { if (ask) setInput(ask.text); setAsk(null); }} />
      </Sheet>

      <Sheet visible={!!menuFor} onClose={() => setMenuFor(null)} title="Message">
        <Button title="Copy" variant="secondary" onPress={async () => { await Clipboard.setStringAsync(menuFor!.content); setMenuFor(null); app.toast('Copied'); }} style={{ marginBottom: space.sm }} />
        {menuFor?.role === 'user' && !busy ? (
          <Button title="Edit and resend" variant="secondary" onPress={() => { setEditing(menuFor.id); setInput(menuFor.content); setMenuFor(null); }} style={{ marginBottom: space.sm }} />
        ) : null}
        <Button title="Close" variant="ghost" onPress={() => setMenuFor(null)} />
      </Sheet>

      <Sheet visible={historyOpen} onClose={() => setHistoryOpen(false)} title="Conversations">
        {renaming ? (
          <View>
            <TextInput value={renameText} onChangeText={setRenameText} autoFocus accessibilityLabel="Conversation name"
              style={[type.body, { color: c.text, backgroundColor: c.elevated, borderRadius: radius.md, padding: space.md, marginBottom: space.md }]} />
            <Button title="Save" onPress={async () => {
              const meta = { ...renaming, title: renameText.trim() || renaming.title };
              await storage.upsertConversation(meta);
              if (conv?.id === meta.id) setConv(meta);
              setRenaming(null);
              void reloadList();
            }} />
          </View>
        ) : (
          <FlatList
            data={convs}
            keyExtractor={(x) => x.id}
            style={{ maxHeight: 480 }}
            ListEmptyComponent={<Text style={[type.small, { color: c.textMuted }]}>No conversations yet. They are stored only on this device.</Text>}
            renderItem={({ item }) => (
              <View style={{ flexDirection: 'row', alignItems: 'center', minHeight: 52 }}>
                <Pressable style={{ flex: 1 }} onPress={() => { setHistoryOpen(false); void openConv(item); }} accessibilityRole="button" accessibilityLabel={`Open ${item.title}`}>
                  <Text style={[type.body, { color: item.id === conv?.id ? c.accent : c.text }]} numberOfLines={1}>{item.title}</Text>
                  <Text style={[type.caption, { color: c.textFaint }]}>{item.privacy === 'local_only' ? 'Device only' : 'Shared allowed'} · {new Date(item.updatedAt).toLocaleDateString()}</Text>
                </Pressable>
                <IconButton glyph="✎" label={`Rename ${item.title}`} onPress={() => { setRenaming(item); setRenameText(item.title); }} />
                <IconButton glyph="🗑" label={`Delete ${item.title}`} onPress={async () => {
                  await storage.deleteConversation(item.id);
                  if (conv?.id === item.id) void openConv(null);
                  void reloadList();
                }} />
              </View>
            )}
          />
        )}
      </Sheet>
    </KeyboardAvoidingView>
  );
}

