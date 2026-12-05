// Community: public channels with replies, and end-to-end encrypted direct
// messages, relayed by the network's coordinators (see docs/community.md).
// Everything shown is signature-checked on this phone.
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, AppState as RNAppState, FlatList, KeyboardAvoidingView, Platform, Pressable, RefreshControl, Text, TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ApiError } from '../core/api';
import { fingerprint, MAX_POST_CHARS, CHANNEL_RE } from '../core/community';
import { CommunityClient, Conversation, Person, Post } from '../core/communityClient';
import { hasJoined, identityStore, loadBlocked, markJoined, random, saveBlocked } from '../native/communityIdentity';
import { useApp } from '../state/AppState';
import { Badge, Button, Card, EmptyState, ErrorBanner, Field, SectionTitle, Segmented, Sheet } from '../ui/components';
import { radius, space, type, useTheme } from '../ui/theme';

type View_ = { kind: 'home' } | { kind: 'channel'; name: string } | { kind: 'dm'; peer: string };

const ago = (sec: number) => {
  const d = Math.max(0, Date.now() / 1000 - sec);
  if (d < 60) return 'now';
  if (d < 3600) return `${Math.floor(d / 60)}m`;
  if (d < 86400) return `${Math.floor(d / 3600)}h`;
  return new Date(sec * 1000).toLocaleDateString();
};
const nameOf = (p: Person) => p.profile?.name ?? 'Unknown';
const errText = (e: unknown) => (e instanceof ApiError ? e.message : (e as Error)?.message ?? 'Something went wrong.');

function usePolling(fn: () => void, ms: number, active: boolean) {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => { if (RNAppState.currentState === 'active') ref.current(); }, ms);
    return () => clearInterval(t);
  }, [ms, active]);
}

function Composer({ placeholder, onSend, hint }: { placeholder: string; onSend: (t: string) => Promise<void>; hint?: React.ReactNode }) {
  const c = useTheme();
  const insets = useSafeAreaInsets();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const send = async () => {
    if (!text.trim() || busy) return;
    setBusy(true);
    try {
      await onSend(text);
      setText('');
    } finally {
      setBusy(false);
    }
  };
  return (
    <View style={{ borderTopWidth: 1, borderTopColor: c.border, backgroundColor: c.surface }}>
      {hint}
      <View style={{ flexDirection: 'row', alignItems: 'flex-end', padding: space.md, paddingBottom: Math.max(insets.bottom, space.md), gap: space.sm }}>
        <TextInput value={text} onChangeText={setText} placeholder={placeholder} placeholderTextColor={c.textFaint} multiline maxLength={MAX_POST_CHARS}
          accessibilityLabel={placeholder}
          style={[type.body, { flex: 1, color: c.text, backgroundColor: c.elevated, borderRadius: 22, paddingHorizontal: space.lg, paddingTop: 12, paddingBottom: 12, maxHeight: 140, borderWidth: 1, borderColor: c.border }]} />
        <Pressable onPress={send} disabled={!text.trim() || busy} accessibilityRole="button" accessibilityLabel="Send"
          style={{ width: 46, height: 46, borderRadius: 23, backgroundColor: text.trim() ? c.accent : c.elevated, alignItems: 'center', justifyContent: 'center' }}>
          <Text style={{ color: text.trim() ? c.accentText : c.textFaint, fontSize: 20, fontWeight: '700' }}>{busy ? '…' : '↑'}</Text>
        </Pressable>
      </View>
    </View>
  );
}

export function Community() {
  const app = useApp();
  const c = useTheme();
  const insets = useSafeAreaInsets();
  const user = app.user;
  const client = useMemo(() => (user ? new CommunityClient(app.api, identityStore(app.api.primaryUrl, user.id), random) : null), [app.api, user?.id]);
  const [joined, setJoined] = useState<boolean | null>(null);
  const [ready, setReady] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [view, setView] = useState<View_>({ kind: 'home' });
  const [tab, setTab] = useState<'channels' | 'messages'>('channels');
  const [relays, setRelays] = useState<{ p2p: boolean; peers: number } | null>(null);
  const [blockedVersion, setBlockedVersion] = useState(0);

  useEffect(() => { void hasJoined().then(setJoined); }, []);

  const start = useCallback(async () => {
    if (!client || !user) return;
    setErr(null);
    try {
      client.blocked = await loadBlocked();
      await client.ensureReady(user.id, user.display_name || 'Member');
      setReady(true);
      const st = await app.api.communityStatus();
      setRelays({ p2p: st.p2p_enabled, peers: st.relay_peers.length });
    } catch (e) {
      setErr(errText(e));
    }
  }, [client, user, app.api]);

  useEffect(() => { if (joined) void start(); }, [joined, start]);

  const block = useCallback(async (p: Person) => {
    if (!client) return;
    client.blocked.add(p.pubkey);
    await saveBlocked(client.blocked);
    setBlockedVersion((v) => v + 1);
    app.toast(`Blocked ${nameOf(p)}`);
    setView({ kind: 'home' });
  }, [client, app]);

  if (!user) return <EmptyState title="Sign in to join the community" body="Community posts and messages are tied to your account on this coordinator." />;

  if (joined === false) {
    return (
      <View style={{ flex: 1, paddingTop: insets.top + space.lg, paddingHorizontal: space.lg }}>
        <Text style={[type.title, { color: c.text, marginBottom: space.md }]}>Community</Text>
        <Card>
          <Text style={[type.body, { color: c.text, marginBottom: space.md }]}>Before you join</Text>
          <Text style={[type.small, { color: c.textMuted, marginBottom: space.sm }]}>• Channel posts are public. They are copied to every coordinator on the network, signed with a key that stays on this phone.</Text>
          <Text style={[type.small, { color: c.textMuted, marginBottom: space.sm }]}>• Direct messages are end-to-end encrypted on your phone. Coordinators can't read them, but they do see who you message, when, and how long the message is.</Text>
          <Text style={[type.small, { color: c.textMuted, marginBottom: space.sm }]}>• Your keys exist only on this phone. If you lose it, you lose access to your past messages.</Text>
          <Text style={[type.small, { color: c.textMuted, marginBottom: space.md }]}>• You can delete your posts, block people and report abuse. Deleting your account removes everything you posted from every coordinator that follows the network's rules.</Text>
          <Button title="Join the community" onPress={async () => { await markJoined(); setJoined(true); }} />
        </Card>
      </View>
    );
  }

  if (!ready || !client) {
    return (
      <View style={{ flex: 1, paddingTop: insets.top + space.lg, paddingHorizontal: space.lg }}>
        <Text style={[type.title, { color: c.text, marginBottom: space.md }]}>Community</Text>
        {err ? <ErrorBanner message={err} onRetry={start} /> : <Text style={[type.small, { color: c.textMuted }]}>Setting up your keys…</Text>}
      </View>
    );
  }

  if (view.kind === 'channel') return <ChannelView client={client} name={view.name} onBack={() => setView({ kind: 'home' })} onBlock={block} onMessage={(p) => setView({ kind: 'dm', peer: p })} />;
  if (view.kind === 'dm') return <DMThread client={client} peer={view.peer} onBack={() => setView({ kind: 'home' })} onBlock={block} />;

  return (
    <View style={{ flex: 1, paddingTop: insets.top }}>
      <View style={{ paddingHorizontal: space.lg, paddingTop: space.lg }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
          <Text style={[type.title, { color: c.text }]}>Community</Text>
          {relays ? <Badge label={relays.p2p ? `${relays.peers + 1} RELAYS` : '1 RELAY'} tone={relays.p2p && relays.peers > 0 ? 'success' : 'neutral'} /> : null}
        </View>
        <Text style={[type.caption, { color: c.textFaint, marginTop: 2 }]}>You are {client.person(client.identity!.pubkey).profile?.name ?? 'Member'} · {fingerprint(client.identity!.pubkey)}</Text>
        <View style={{ marginTop: space.md }}>
          <Segmented options={[{ value: 'channels', label: 'Channels' }, { value: 'messages', label: 'Messages' }]} value={tab} onChange={setTab} />
        </View>
      </View>
      {tab === 'channels'
        ? <ChannelList client={client} onOpen={(name) => setView({ kind: 'channel', name })} />
        : <Inbox key={blockedVersion} client={client} onOpen={(peer) => setView({ kind: 'dm', peer })} onUnblocked={() => setBlockedVersion((v) => v + 1)} />}
    </View>
  );
}

function ChannelList({ client, onOpen }: { client: CommunityClient; onOpen: (name: string) => void }) {
  const c = useTheme();
  const [chs, setChs] = useState<{ name: string; posts_30d: number; last_post_at: number }[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [newName, setNewName] = useState('');
  const load = useCallback(async () => {
    try {
      setChs(await client.channels());
      setErr(null);
    } catch (e) {
      setErr(errText(e));
    }
  }, [client]);
  useEffect(() => { void load(); }, [load]);
  const open = () => {
    const n = newName.trim().toLowerCase().replace(/\s+/g, '-');
    if (!CHANNEL_RE.test(n)) return Alert.alert('Channel name', 'Use 1–32 lowercase letters, digits or hyphens.');
    setNewName('');
    onOpen(n);
  };
  return (
    <FlatList
      data={chs ?? []}
      keyExtractor={(x) => x.name}
      contentContainerStyle={{ padding: space.lg }}
      refreshControl={<RefreshControl refreshing={false} onRefresh={load} />}
      ListHeaderComponent={<>
        {err ? <ErrorBanner message={err} onRetry={load} /> : null}
        <View style={{ flexDirection: 'row', gap: space.sm, alignItems: 'flex-end', marginBottom: space.md }}>
          <View style={{ flex: 1 }}><Field label="Open or start a channel" value={newName} onChangeText={setNewName} placeholder="e.g. local-models" autoCapitalize="none" onSubmitEditing={open} /></View>
          <Button title="Open" variant="secondary" onPress={open} disabled={!newName.trim()} />
        </View>
      </>}
      renderItem={({ item }) => (
        <Pressable onPress={() => onOpen(item.name)} accessibilityRole="button" accessibilityLabel={`Channel ${item.name}`}>
          <Card style={{ marginBottom: space.sm }}>
            <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
              <Text style={[type.body, { color: c.text, fontWeight: '600' }]}># {item.name}</Text>
              <Text style={[type.caption, { color: c.textFaint }]}>{item.posts_30d ? `${item.posts_30d} posts · ${ago(item.last_post_at)}` : 'quiet'}</Text>
            </View>
          </Card>
        </Pressable>
      )}
    />
  );
}

function ChannelView({ client, name, onBack, onBlock, onMessage }: {
  client: CommunityClient; name: string; onBack: () => void; onBlock: (p: Person) => void; onMessage: (pubkey: string) => void;
}) {
  const app = useApp();
  const c = useTheme();
  const insets = useSafeAreaInsets();
  const [posts, setPosts] = useState<Post[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [replyTo, setReplyTo] = useState<Post | null>(null);
  const [menu, setMenu] = useState<Post | null>(null);
  const load = useCallback(async () => {
    try {
      setPosts(await client.posts(name));
      setErr(null);
    } catch (e) {
      setErr(errText(e));
    }
  }, [client, name]);
  useEffect(() => { void load(); }, [load]);
  usePolling(load, 5000, true);
  const byId = useMemo(() => new Map((posts ?? []).map((p) => [p.event.id, p])), [posts]);

  return (
    <KeyboardAvoidingView style={{ flex: 1, paddingTop: insets.top }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <View style={{ flexDirection: 'row', alignItems: 'center', padding: space.md, borderBottomWidth: 1, borderBottomColor: c.border }}>
        <Button title="‹ Back" variant="ghost" onPress={onBack} style={{ minHeight: 36 }} />
        <Text style={[type.heading, { color: c.text, marginLeft: space.sm }]}># {name}</Text>
      </View>
      {err ? <View style={{ padding: space.md }}><ErrorBanner message={err} onRetry={load} /></View> : null}
      <FlatList
        inverted
        data={posts ?? []}
        keyExtractor={(p) => p.event.id}
        contentContainerStyle={{ padding: space.lg }}
        ListEmptyComponent={posts ? <View style={{ transform: [{ scaleY: -1 }] }}><EmptyState title="No posts yet" body="Start the conversation. Posts are public and signed by your key." /></View> : undefined}
        renderItem={({ item }) => {
          const parent = item.event.reply_to ? byId.get(item.event.reply_to) : undefined;
          return (
            <Pressable onLongPress={() => setMenu(item)} onPress={() => setMenu(item)} accessibilityHint="Opens actions for this post">
              <View style={{ marginBottom: space.md }}>
                <Text style={[type.caption, { color: c.textFaint }]}>
                  <Text style={{ color: item.mine ? c.accent : c.text, fontWeight: '600' }}>{nameOf(item.author)}</Text> · {fingerprint(item.author.pubkey)} · {ago(item.event.created_at)}
                </Text>
                {item.event.reply_to ? (
                  <Text numberOfLines={1} style={[type.caption, { color: c.textMuted, borderLeftWidth: 2, borderLeftColor: c.border, paddingLeft: 6, marginTop: 2 }]}>
                    ↪ {parent ? `${nameOf(parent.author)}: ${parent.event.content}` : 'reply to an earlier post'}
                  </Text>
                ) : null}
                <Text style={[type.body, { color: c.text, marginTop: 2 }]} selectable>{item.event.content}</Text>
              </View>
            </Pressable>
          );
        }}
      />
      <Composer placeholder={replyTo ? `Reply to ${nameOf(replyTo.author)}` : `Post in #${name}`}
        hint={replyTo ? (
          <View style={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: space.lg, paddingTop: space.sm }}>
            <Text numberOfLines={1} style={[type.caption, { color: c.accent, flex: 1 }]}>Replying to {nameOf(replyTo.author)}: {replyTo.event.content}</Text>
            <Button title="Cancel" variant="ghost" onPress={() => setReplyTo(null)} style={{ minHeight: 28 }} />
          </View>
        ) : null}
        onSend={async (t) => {
          try {
            await client.post(name, t, replyTo?.event.id);
            setReplyTo(null);
            await load();
          } catch (e) {
            Alert.alert('Not posted', errText(e));
            throw e;
          }
        }} />
      <Sheet visible={!!menu} onClose={() => setMenu(null)} title={menu ? nameOf(menu.author) : ''}>
        {menu ? <>
          <Text style={[type.caption, { color: c.textFaint, marginBottom: space.md }]}>Key fingerprint {fingerprint(menu.author.pubkey)}</Text>
          <Button title="Reply" variant="secondary" style={{ marginBottom: space.sm }} onPress={() => { setReplyTo(menu); setMenu(null); }} />
          {menu.mine ? (
            <Button title="Delete my post" variant="danger" onPress={async () => {
              const m = menu;
              setMenu(null);
              try { await client.deletePost(m.event.id); app.toast('Post deleted'); await load(); } catch (e) { Alert.alert('Not deleted', errText(e)); }
            }} />
          ) : <>
            <Button title="Send a private message" variant="secondary" style={{ marginBottom: space.sm }} onPress={() => { const p = menu.author.pubkey; setMenu(null); onMessage(p); }} />
            <Button title="Report" variant="secondary" style={{ marginBottom: space.sm }} onPress={() => {
              const m = menu;
              setMenu(null);
              Alert.alert('Report this post?', 'Moderators will review it and can remove it from the whole network.', [
                { text: 'Cancel', style: 'cancel' },
                { text: 'Spam', onPress: () => client.report(m.event.id, 'spam').then(() => app.toast('Reported')).catch((e) => Alert.alert('Not reported', errText(e))) },
                { text: 'Abuse or harm', onPress: () => client.report(m.event.id, 'abuse').then(() => app.toast('Reported')).catch((e) => Alert.alert('Not reported', errText(e))) },
              ]);
            }} />
            <Button title={`Block ${nameOf(menu.author)}`} variant="danger" onPress={() => { const p = menu.author; setMenu(null); onBlock(p); }} />
          </>}
        </> : null}
      </Sheet>
    </KeyboardAvoidingView>
  );
}

function Inbox({ client, onOpen, onUnblocked }: { client: CommunityClient; onOpen: (peer: string) => void; onUnblocked: () => void }) {
  const c = useTheme();
  const [convs, setConvs] = useState<Conversation[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [found, setFound] = useState<Person[] | null>(null);
  const load = useCallback(async () => {
    try {
      await client.syncDMs();
      setConvs(await client.conversations());
      setErr(null);
    } catch (e) {
      setErr(errText(e));
    }
  }, [client]);
  useEffect(() => { void load(); }, [load]);
  usePolling(load, 5000, true);
  const find = async () => {
    if (!search.trim()) return;
    try { setFound(await client.searchPeople(search)); } catch (e) { setErr(errText(e)); }
  };
  return (
    <FlatList
      data={convs ?? []}
      keyExtractor={(x) => x.peer.pubkey}
      contentContainerStyle={{ padding: space.lg }}
      refreshControl={<RefreshControl refreshing={false} onRefresh={load} />}
      ListHeaderComponent={<>
        {err ? <ErrorBanner message={err} onRetry={load} /> : null}
        <View style={{ flexDirection: 'row', gap: space.sm, alignItems: 'flex-end' }}>
          <View style={{ flex: 1 }}><Field label="New message: find a person by name" value={search} onChangeText={setSearch} onSubmitEditing={find} autoCapitalize="none" /></View>
          <Button title="Find" variant="secondary" onPress={find} disabled={!search.trim()} />
        </View>
        {found ? (
          <Card style={{ marginTop: space.sm }}>
            {found.length === 0 ? <Text style={[type.small, { color: c.textMuted }]}>Nobody found.</Text> : found.map((p) => (
              <Pressable key={p.pubkey} onPress={() => { setFound(null); setSearch(''); onOpen(p.pubkey); }} accessibilityRole="button" style={{ paddingVertical: space.sm }}>
                <Text style={[type.body, { color: c.text }]}>{nameOf(p)}</Text>
                <Text style={[type.caption, { color: c.textFaint }]}>{fingerprint(p.pubkey)}{p.profile?.about ? ` · ${p.profile.about}` : ''}</Text>
              </Pressable>
            ))}
            <Text style={[type.caption, { color: c.textFaint, marginTop: space.sm }]}>Names aren't unique: check the fingerprint with the person.</Text>
          </Card>
        ) : null}
        <SectionTitle>Conversations</SectionTitle>
      </>}
      ListEmptyComponent={convs ? <Text style={[type.small, { color: c.textMuted }]}>No messages yet.</Text> : undefined}
      ListFooterComponent={client.blocked.size ? (
        <View style={{ marginTop: space.lg }}>
          <SectionTitle>Blocked</SectionTitle>
          <Text style={[type.small, { color: c.textMuted, marginBottom: space.sm }]}>{client.blocked.size} blocked. Their posts and messages are hidden on this phone.</Text>
          <Button title="Unblock everyone" variant="secondary" onPress={async () => { client.blocked.clear(); await saveBlocked(client.blocked); onUnblocked(); }} />
        </View>
      ) : undefined}
      renderItem={({ item }) => {
        const last = item.messages[item.messages.length - 1];
        return (
          <Pressable onPress={() => onOpen(item.peer.pubkey)} accessibilityRole="button" accessibilityLabel={`Conversation with ${nameOf(item.peer)}`}>
            <Card style={{ marginBottom: space.sm }}>
              <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
                <Text style={[type.body, { color: c.text, fontWeight: '600' }]}>{nameOf(item.peer)}</Text>
                <Text style={[type.caption, { color: c.textFaint }]}>{ago(item.lastAt)}</Text>
              </View>
              <Text numberOfLines={1} style={[type.small, { color: c.textMuted }]}>{last.mine ? 'You: ' : ''}{last.text ?? '(could not decrypt)'}</Text>
            </Card>
          </Pressable>
        );
      }}
    />
  );
}

function DMThread({ client, peer, onBack, onBlock }: { client: CommunityClient; peer: string; onBack: () => void; onBlock: (p: Person) => void }) {
  const c = useTheme();
  const insets = useSafeAreaInsets();
  const [conv, setConv] = useState<Conversation | null>(null);
  const [person, setPerson] = useState<Person>(client.person(peer));
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      await client.loadProfiles([peer]);
      setPerson(client.person(peer));
      await client.syncDMs();
      setConv((await client.conversations()).find((x) => x.peer.pubkey === peer) ?? null);
      setErr(null);
    } catch (e) {
      setErr(errText(e));
    }
  }, [client, peer]);
  useEffect(() => { void load(); }, [load]);
  usePolling(load, 4000, true);
  const msgs = [...(conv?.messages ?? [])].reverse();
  return (
    <KeyboardAvoidingView style={{ flex: 1, paddingTop: insets.top }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <View style={{ flexDirection: 'row', alignItems: 'center', padding: space.md, borderBottomWidth: 1, borderBottomColor: c.border }}>
        <Button title="‹ Back" variant="ghost" onPress={onBack} style={{ minHeight: 36 }} />
        <View style={{ flex: 1, marginLeft: space.sm }}>
          <Text style={[type.heading, { color: c.text }]}>{nameOf(person)}</Text>
          <Text style={[type.caption, { color: c.textFaint }]}>🔒 End-to-end encrypted · {fingerprint(peer)}</Text>
        </View>
        <Button title="Block" variant="ghost" onPress={() => Alert.alert(`Block ${nameOf(person)}?`, 'Their posts and messages will be hidden on this phone.', [
          { text: 'Cancel', style: 'cancel' }, { text: 'Block', style: 'destructive', onPress: () => onBlock(person) }])} style={{ minHeight: 36 }} />
      </View>
      {err ? <View style={{ padding: space.md }}><ErrorBanner message={err} onRetry={load} /></View> : null}
      <FlatList
        inverted
        data={msgs}
        keyExtractor={(m) => m.id}
        contentContainerStyle={{ padding: space.lg }}
        ListEmptyComponent={<View style={{ transform: [{ scaleY: -1 }] }}><EmptyState title="Say hello" body="Messages are encrypted on this phone. Coordinators relay them without being able to read them." /></View>}
        renderItem={({ item }) => (
          <View style={{ alignSelf: item.mine ? 'flex-end' : 'flex-start', maxWidth: '85%', marginBottom: space.sm }}>
            <View style={{ backgroundColor: item.mine ? c.accent : c.elevated, borderRadius: radius.lg, paddingHorizontal: space.md, paddingVertical: space.sm }}>
              <Text style={[type.body, { color: item.mine ? c.accentText : c.text }]} selectable>{item.text ?? '(could not decrypt this message)'}</Text>
            </View>
            <Text style={[type.caption, { color: c.textFaint, alignSelf: item.mine ? 'flex-end' : 'flex-start', marginTop: 2 }]}>{ago(item.at)}</Text>
          </View>
        )}
      />
      <Composer placeholder={`Message ${nameOf(person)}`} onSend={async (t) => {
        try {
          await client.sendDM(peer, t);
          await load();
        } catch (e) {
          Alert.alert('Not sent', errText(e));
          throw e;
        }
      }} />
    </KeyboardAvoidingView>
  );
}
