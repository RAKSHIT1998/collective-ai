// Community: public channels with replies, and end-to-end encrypted direct
// messages, relayed by the network's coordinators (see docs/community.md).
// Everything shown is signature-checked on this phone.
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, AppState as RNAppState, FlatList, Image, KeyboardAvoidingView, Platform, Pressable, RefreshControl, ScrollView, Text, TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ApiError } from '../core/api';
import { DmImage, fingerprint, MAX_IMAGES, MAX_POST_CHARS, MIN_PASSPHRASE, CHANNEL_RE, parsePost } from '../core/community';
import { CommunityClient, Conversation, Person, Post } from '../core/communityClient';
import { hasJoined, identityStore, loadBlocked, markJoined, random, saveBlocked } from '../native/communityIdentity';
import { PickedPhoto, dataUri, pickPhotos } from '../native/photos';
import { useApp } from '../state/AppState';
import { Badge, Button, Card, EmptyState, ErrorBanner, Field, SectionTitle, Segmented, Sheet } from '../ui/components';
import { radius, space, type, useTheme } from '../ui/theme';
import { DiscoverView, ExploreFeed, GroupsView, HomeFeed, PersonView, RelaySettings, useSocial } from './Social';

type View_ = { kind: 'home' } | { kind: 'channel'; name: string } | { kind: 'dm'; peer: string } | { kind: 'person'; pubkey: string };
type Tab = 'home' | 'explore' | 'discover' | 'groups' | 'channels' | 'messages';
const TABS: { value: Tab; label: string }[] = [
  { value: 'home', label: 'Home' }, { value: 'explore', label: 'Explore' }, { value: 'discover', label: 'Discover' },
  { value: 'groups', label: 'Groups' }, { value: 'channels', label: 'Channels' }, { value: 'messages', label: 'Messages' },
];

export const ago = (sec: number) => {
  const d = Math.max(0, Date.now() / 1000 - sec);
  if (d < 60) return 'now';
  if (d < 3600) return `${Math.floor(d / 60)}m`;
  if (d < 86400) return `${Math.floor(d / 3600)}h`;
  return new Date(sec * 1000).toLocaleDateString();
};
export const nameOf = (p: { profile: { name: string } | null }) => p.profile?.name ?? 'Unknown';
const summary = (content: string) => { const p = parsePost(content); return p.text || (p.images.length ? '🖼 Photo' : ''); };
export const errText = (e: unknown) => (e instanceof ApiError ? e.message : (e as Error)?.message ?? 'Something went wrong.');

export function usePolling(fn: () => void, ms: number, active: boolean) {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => { if (RNAppState.currentState === 'active') ref.current(); }, ms);
    return () => clearInterval(t);
  }, [ms, active]);
}

export function Composer({ placeholder, onSend, hint }: { placeholder: string; onSend: (t: string, photos: Uint8Array[]) => Promise<void>; hint?: React.ReactNode }) {
  const c = useTheme();
  const insets = useSafeAreaInsets();
  const [text, setText] = useState('');
  const [photos, setPhotos] = useState<PickedPhoto[]>([]);
  const [busy, setBusy] = useState(false);
  const canSend = (!!text.trim() || photos.length > 0) && !busy;
  const send = async () => {
    if (!canSend) return;
    setBusy(true);
    try {
      await onSend(text, photos.map((p) => p.bytes));
      setText('');
      setPhotos([]);
    } catch {
      /* the caller showed the error; keep the draft */
    } finally {
      setBusy(false);
    }
  };
  const attach = async () => {
    try {
      const got = await pickPhotos(MAX_IMAGES - photos.length);
      setPhotos((p) => [...p, ...got].slice(0, MAX_IMAGES));
    } catch (e) {
      Alert.alert('Photo', errText(e));
    }
  };
  return (
    <View style={{ borderTopWidth: 1, borderTopColor: c.border, backgroundColor: c.surface }}>
      {hint}
      {photos.length ? (
        <ScrollView horizontal contentContainerStyle={{ gap: space.sm, paddingHorizontal: space.md, paddingTop: space.sm }}>
          {photos.map((p, i) => (
            <Pressable key={p.uri + i} onPress={() => setPhotos((x) => x.filter((_, j) => j !== i))} accessibilityLabel="Remove photo">
              <Image source={{ uri: p.uri }} style={{ width: 64, height: 64, borderRadius: radius.sm }} />
              <Text style={{ position: 'absolute', top: 2, right: 4, color: '#fff', fontWeight: '700' }}>×</Text>
            </Pressable>
          ))}
        </ScrollView>
      ) : null}
      <View style={{ flexDirection: 'row', alignItems: 'flex-end', padding: space.md, paddingBottom: Math.max(insets.bottom, space.md), gap: space.sm }}>
        <Pressable onPress={attach} disabled={busy || photos.length >= MAX_IMAGES} accessibilityRole="button" accessibilityLabel="Add a photo"
          style={{ width: 46, height: 46, borderRadius: 23, backgroundColor: c.elevated, alignItems: 'center', justifyContent: 'center' }}>
          <Text style={{ fontSize: 20, opacity: photos.length >= MAX_IMAGES ? 0.4 : 1 }}>🖼</Text>
        </Pressable>
        <TextInput value={text} onChangeText={setText} placeholder={placeholder} placeholderTextColor={c.textFaint} multiline maxLength={MAX_POST_CHARS - 400}
          accessibilityLabel={placeholder}
          style={[type.body, { flex: 1, color: c.text, backgroundColor: c.elevated, borderRadius: 22, paddingHorizontal: space.lg, paddingTop: 12, paddingBottom: 12, maxHeight: 140, borderWidth: 1, borderColor: c.border }]} />
        <Pressable onPress={send} disabled={!canSend} accessibilityRole="button" accessibilityLabel="Send"
          style={{ width: 46, height: 46, borderRadius: 23, backgroundColor: canSend ? c.accent : c.elevated, alignItems: 'center', justifyContent: 'center' }}>
          <Text style={{ color: canSend ? c.accentText : c.textFaint, fontSize: 20, fontWeight: '700' }}>{busy ? '…' : '↑'}</Text>
        </Pressable>
      </View>
    </View>
  );
}

/** Shows photos once their bytes are fetched (and, for DMs, decrypted). */
export function Photos({ load, keys }: { load: (i: number) => Promise<Uint8Array>; keys: string[] }) {
  const c = useTheme();
  const [uris, setUris] = useState<(string | null | undefined)[]>(keys.map(() => undefined));
  const [full, setFull] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    keys.forEach((_, i) => {
      load(i).then((b) => dataUri(b)).catch(() => null).then((u) => { if (live) setUris((x) => { const y = [...x]; y[i] = u; return y; }); });
    });
    return () => { live = false; };
  }, [keys.join(',')]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!keys.length) return null;
  return (
    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 4, marginTop: 4 }}>
      {uris.map((u, i) => (
        <Pressable key={keys[i]} onPress={() => u && setFull(u)} accessibilityRole="imagebutton" accessibilityLabel="Photo">
          <View style={{ width: keys.length === 1 ? 240 : 118, height: keys.length === 1 ? 180 : 118, borderRadius: radius.md, overflow: 'hidden', backgroundColor: c.elevated, alignItems: 'center', justifyContent: 'center' }}>
            {u ? <Image source={{ uri: u }} style={{ width: '100%', height: '100%' }} resizeMode="cover" />
              : <Text style={[type.caption, { color: c.textFaint }]}>{u === null ? 'Photo unavailable' : 'Loading…'}</Text>}
          </View>
        </Pressable>
      ))}
      <Sheet visible={!!full} onClose={() => setFull(null)} title="Photo">
        {full ? <Image source={{ uri: full }} style={{ width: '100%', aspectRatio: 1 }} resizeMode="contain" /> : null}
      </Sheet>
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
  const [tab, setTab] = useState<Tab>('home');
  const [tag, setTag] = useState<string | null>(null);
  const [relaySheet, setRelaySheet] = useState(false);
  const { social, relays: extraRelays, setRelays: setExtraRelays } = useSocial(ready ? client : null);
  const [relays, setRelays] = useState<{ p2p: boolean; peers: number } | null>(null);
  const [blockedVersion, setBlockedVersion] = useState(0);
  const [restore, setRestore] = useState(false);
  const [freshOk, setFreshOk] = useState(false);

  useEffect(() => { void hasJoined().then(setJoined); }, []);

  const start = useCallback(async () => {
    if (!client || !user) return;
    setErr(null);
    try {
      client.blocked = await loadBlocked();
      // A new phone for an account that has a key backup: offer to restore
      // it before creating fresh keys (which couldn't read old messages).
      if (!freshOk && !(await client.hasLocalIdentity()) && (await client.hasBackup())) {
        setRestore(true);
        return;
      }
      setRestore(false);
      await client.ensureReady(user.id, user.display_name || 'Member');
      setReady(true);
      const st = await app.api.communityStatus();
      setRelays({ p2p: st.p2p_enabled, peers: st.relay_peers.length });
    } catch (e) {
      setErr(errText(e));
    }
  }, [client, user, app.api, freshOk]);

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
          <Text style={[type.small, { color: c.textMuted, marginBottom: space.sm }]}>• Your keys are kept on this phone. Back them up with a passphrase (Messages tab) to keep your messages if you lose it.</Text>
          <Text style={[type.small, { color: c.textMuted, marginBottom: space.md }]}>• You can delete your posts, block people and report abuse. Deleting your account removes everything you posted from every coordinator that follows the network's rules.</Text>
          <Button title="Join the community" onPress={async () => { await markJoined(); setJoined(true); }} />
        </Card>
      </View>
    );
  }

  if (restore && client) {
    return <RestoreKeys client={client} onDone={() => { setRestore(false); void start(); }} onFresh={() => setFreshOk(true)} />;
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
  if (view.kind === 'person' && social) {
    return <PersonView social={social} pubkey={view.pubkey} onBack={() => setView({ kind: 'home' })} onMessage={(p) => setView({ kind: 'dm', peer: p })}
      onBlock={(p) => block({ pubkey: p.pubkey, profile: p.profile })} onTag={(t) => { setTag(t); setTab('explore'); setView({ kind: 'home' }); }} />;
  }
  if (view.kind === 'dm') return <DMThread client={client} peer={view.peer} onBack={() => setView({ kind: 'home' })} onBlock={block} />;

  return (
    <View style={{ flex: 1, paddingTop: insets.top }}>
      <View style={{ paddingHorizontal: space.lg, paddingTop: space.lg }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
          <Text style={[type.title, { color: c.text }]}>Community</Text>
          <Pressable onPress={() => setRelaySheet(true)} accessibilityRole="button" accessibilityLabel="Relays">
            {relays ? <Badge label={`${(relays.p2p ? relays.peers + 1 : 1) + extraRelays.length} RELAYS ›`} tone={relays.p2p && relays.peers > 0 ? 'success' : 'neutral'} /> : <Badge label="RELAYS ›" />}
          </Pressable>
        </View>
        <Text style={[type.caption, { color: c.textFaint, marginTop: 2 }]}>You are {client.person(client.identity!.pubkey).profile?.name ?? 'Member'} · {fingerprint(client.identity!.pubkey)}</Text>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: space.sm, marginTop: space.md }}>
          {TABS.map((t) => (
            <Pressable key={t.value} onPress={() => setTab(t.value)} accessibilityRole="tab" accessibilityState={{ selected: tab === t.value }}
              style={{ paddingHorizontal: space.md, paddingVertical: 7, borderRadius: 18, backgroundColor: tab === t.value ? c.accent : c.elevated }}>
              <Text style={[type.small, { color: tab === t.value ? c.accentText : c.text, fontWeight: '600' }]}>{t.label}</Text>
            </Pressable>
          ))}
        </ScrollView>
      </View>
      {social && tab === 'home' ? <HomeFeed key={blockedVersion} social={social} onPerson={(k) => setView({ kind: 'person', pubkey: k })} onTag={(t) => { setTag(t); setTab('explore'); }} />
        : social && tab === 'explore' ? <ExploreFeed key={blockedVersion} social={social} onPerson={(k) => setView({ kind: 'person', pubkey: k })} tag={tag} setTag={setTag} />
          : social && tab === 'discover' ? <DiscoverView social={social} onMessage={(p) => setView({ kind: 'dm', peer: p })} />
            : social && tab === 'groups' ? <GroupsView social={social} community={client} />
              : tab === 'channels'
                ? <ChannelList client={client} onOpen={(name) => setView({ kind: 'channel', name })} />
                : <Inbox key={blockedVersion} client={client} onOpen={(peer) => setView({ kind: 'dm', peer })} onUnblocked={() => setBlockedVersion((v) => v + 1)} />}
      {social ? <RelaySettings visible={relaySheet} onClose={() => setRelaySheet(false)} social={social} relays={extraRelays} setRelays={setExtraRelays} /> : null}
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
          const body = parsePost(item.event.content);
          return (
            <Pressable onLongPress={() => setMenu(item)} onPress={() => setMenu(item)} accessibilityHint="Opens actions for this post">
              <View style={{ marginBottom: space.md }}>
                <Text style={[type.caption, { color: c.textFaint }]}>
                  <Text style={{ color: item.mine ? c.accent : c.text, fontWeight: '600' }}>{nameOf(item.author)}</Text> · {fingerprint(item.author.pubkey)} · {ago(item.event.created_at)}
                </Text>
                {item.event.reply_to ? (
                  <Text numberOfLines={1} style={[type.caption, { color: c.textMuted, borderLeftWidth: 2, borderLeftColor: c.border, paddingLeft: 6, marginTop: 2 }]}>
                    ↪ {parent ? `${nameOf(parent.author)}: ${summary(parent.event.content)}` : 'reply to an earlier post'}
                  </Text>
                ) : null}
                {body.text ? <Text style={[type.body, { color: c.text, marginTop: 2 }]} selectable>{body.text}</Text> : null}
                <Photos keys={body.images} load={(i) => client.postImage(body.images[i])} />
              </View>
            </Pressable>
          );
        }}
      />
      <Composer placeholder={replyTo ? `Reply to ${nameOf(replyTo.author)}` : `Post in #${name}`}
        hint={replyTo ? (
          <View style={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: space.lg, paddingTop: space.sm }}>
            <Text numberOfLines={1} style={[type.caption, { color: c.accent, flex: 1 }]}>Replying to {nameOf(replyTo.author)}: {summary(replyTo.event.content)}</Text>
            <Button title="Cancel" variant="ghost" onPress={() => setReplyTo(null)} style={{ minHeight: 28 }} />
          </View>
        ) : null}
        onSend={async (t, photos) => {
          try {
            await client.post(name, t, replyTo?.event.id, photos);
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
      ListFooterComponent={<>
        <BackupKeys client={client} />
        {client.blocked.size ? (
          <View style={{ marginTop: space.lg }}>
            <SectionTitle>Blocked</SectionTitle>
            <Text style={[type.small, { color: c.textMuted, marginBottom: space.sm }]}>{client.blocked.size} blocked. Their posts and messages are hidden on this phone.</Text>
            <Button title="Unblock everyone" variant="secondary" onPress={async () => { client.blocked.clear(); await saveBlocked(client.blocked); onUnblocked(); }} />
          </View>
        ) : null}
      </>}
      renderItem={({ item }) => {
        const last = item.messages[item.messages.length - 1];
        return (
          <Pressable onPress={() => onOpen(item.peer.pubkey)} accessibilityRole="button" accessibilityLabel={`Conversation with ${nameOf(item.peer)}`}>
            <Card style={{ marginBottom: space.sm }}>
              <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
                <Text style={[type.body, { color: c.text, fontWeight: '600' }]}>{nameOf(item.peer)}</Text>
                <Text style={[type.caption, { color: c.textFaint }]}>{ago(item.lastAt)}</Text>
              </View>
              <Text numberOfLines={1} style={[type.small, { color: c.textMuted }]}>{last.mine ? 'You: ' : ''}{last.text === null ? '(could not decrypt)' : last.text || (last.images.length ? '🖼 Photo' : '')}</Text>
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
              {item.text === null ? <Text style={[type.body, { color: item.mine ? c.accentText : c.text }]}>(could not decrypt this message)</Text>
                : item.text ? <Text style={[type.body, { color: item.mine ? c.accentText : c.text }]} selectable>{item.text}</Text> : null}
              <Photos keys={item.images.map((x: DmImage) => x.blob)} load={(i) => client.dmImage(item.images[i])} />
            </View>
            <Text style={[type.caption, { color: c.textFaint, alignSelf: item.mine ? 'flex-end' : 'flex-start', marginTop: 2 }]}>{ago(item.at)}</Text>
          </View>
        )}
      />
      <Composer placeholder={`Message ${nameOf(person)}`} onSend={async (t, photos) => {
        try {
          await client.sendDM(peer, t, photos);
          await load();
        } catch (e) {
          Alert.alert('Not sent', errText(e));
          throw e;
        }
      }} />
    </KeyboardAvoidingView>
  );
}

/** Restoring keys from the relay's passphrase-encrypted backup on a new phone. */
function RestoreKeys({ client, onDone, onFresh }: { client: CommunityClient; onDone: () => void; onFresh: () => void }) {
  const c = useTheme();
  const insets = useSafeAreaInsets();
  const [pass, setPass] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | undefined>();
  return (
    <View style={{ flex: 1, paddingTop: insets.top + space.lg, paddingHorizontal: space.lg }}>
      <Text style={[type.title, { color: c.text, marginBottom: space.md }]}>Restore your keys</Text>
      <Card>
        <Text style={[type.small, { color: c.textMuted, marginBottom: space.md }]}>Your account has a backup of your community keys. Enter its passphrase to read your past messages on this phone.</Text>
        <Field label="Backup passphrase" value={pass} onChangeText={setPass} secureTextEntry autoCapitalize="none" error={err} />
        <Button title={busy ? 'Restoring…' : 'Restore'} disabled={!pass || busy} onPress={async () => {
          setBusy(true);
          setErr(undefined);
          try { await client.restore(pass); onDone(); } catch (e) { setErr(errText(e)); } finally { setBusy(false); }
        }} />
        <Button title="Start with new keys instead" variant="ghost" style={{ marginTop: space.sm }} onPress={() => Alert.alert('Start with new keys?',
          "You won't be able to read messages sent to your old keys on this phone. Your backup stays until you replace it.",
          [{ text: 'Cancel', style: 'cancel' }, { text: 'New keys', style: 'destructive', onPress: onFresh }])} />
      </Card>
    </View>
  );
}

/** Making or replacing the passphrase-encrypted key backup. */
function BackupKeys({ client }: { client: CommunityClient }) {
  const app = useApp();
  const c = useTheme();
  const [has, setHas] = useState<boolean | null>(null);
  const [open, setOpen] = useState(false);
  const [a, setA] = useState('');
  const [b, setB] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { client.hasBackup().then(setHas).catch(() => setHas(null)); }, [client]);
  const short = a.length > 0 && a.length < MIN_PASSPHRASE;
  const mismatch = b.length > 0 && a !== b;
  return (
    <View style={{ marginTop: space.lg }}>
      <SectionTitle>Key backup</SectionTitle>
      <Text style={[type.small, { color: c.textMuted, marginBottom: space.sm }]}>
        {has ? 'Your keys are backed up, encrypted with your passphrase. ' : 'Your keys are only on this phone. '}
        A backup lets you read your messages on a new phone. The relay stores it but can't open it without the passphrase.
      </Text>
      <Button title={has ? 'Replace backup' : 'Back up my keys'} variant="secondary" onPress={() => setOpen(true)} />
      <Sheet visible={open} onClose={() => setOpen(false)} title="Back up your keys">
        <Text style={[type.small, { color: c.textMuted, marginBottom: space.md }]}>
          Choose a long passphrase you don't use anywhere else (at least {MIN_PASSPHRASE} characters; a few random words works well). If you forget it, the backup can't be opened, by anyone.
        </Text>
        <Field label="Passphrase" value={a} onChangeText={setA} secureTextEntry autoCapitalize="none" error={short ? `At least ${MIN_PASSPHRASE} characters` : undefined} />
        <Field label="Repeat passphrase" value={b} onChangeText={setB} secureTextEntry autoCapitalize="none" error={mismatch ? "Doesn't match" : undefined} />
        <Button title={busy ? 'Encrypting…' : 'Save backup'} disabled={busy || a.length < MIN_PASSPHRASE || a !== b} onPress={async () => {
          setBusy(true);
          try {
            await client.backUp(a);
            setHas(true);
            setOpen(false);
            setA('');
            setB('');
            app.toast('Keys backed up');
          } catch (e) {
            Alert.alert('Not backed up', errText(e));
          } finally {
            setBusy(false);
          }
        }} />
      </Sheet>
    </View>
  );
}

