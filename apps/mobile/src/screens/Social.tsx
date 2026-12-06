// Social screens over the relay pool: home timeline with stories, explore
// and hashtags, profiles with a photo grid, encrypted groups, Discover and
// matches, and the list of relays this phone uses. Everything shown was
// signature-checked on this phone (socialClient.ts / relays.ts).
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, FlatList, Image, KeyboardAvoidingView, Platform, Pressable, RefreshControl, ScrollView, Text, TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Discover, fingerprint, parsePost } from '../core/community';
import { CommunityClient, Person } from '../core/communityClient';
import { RelayInfo, RelayPool } from '../core/relays';
import { Author, DiscoverCard, FeedItem, Group, GroupChatMessage, SocialClient, Stats, StoryGroup } from '../core/socialClient';
import { random } from '../native/communityIdentity';
import { dataUri, pickPhotos } from '../native/photos';
import { loadRelays, normaliseRelayUrl, saveRelays } from '../native/relaySettings';
import { useApp } from '../state/AppState';
import { Badge, Button, Card, EmptyState, ErrorBanner, Field, Segmented, Sheet } from '../ui/components';
import { radius, space, type, useTheme } from '../ui/theme';
import { Composer, Photos, ago, errText, nameOf, usePolling } from './Community';

// ---------------------------------------------------------------- client

/** A SocialClient over the coordinators (with the account token) plus the person's own relays. */
export function useSocial(community: CommunityClient | null) {
  const app = useApp();
  const extra = useRef<string[]>([]);
  const [relays, setRelaysState] = useState<string[]>([]);
  useEffect(() => { void loadRelays().then((r) => { extra.current = r; setRelaysState(r); }); }, []);
  const social = useMemo(() => {
    if (!community) return null;
    const pool = new RelayPool(() => [
      ...app.api.coordinators.map((url) => ({ url, token: () => app.api.accessToken() })),
      ...extra.current.map((url) => ({ url })),
    ]);
    return new SocialClient(pool, () => community.identity!, random);
  }, [community, app.api]);
  if (social && community) social.blocked = community.blocked;
  const setRelays = useCallback(async (urls: string[]) => {
    extra.current = urls;
    setRelaysState(urls);
    await saveRelays(urls);
  }, []);
  return { social, relays, setRelays };
}

// ---------------------------------------------------------------- shared pieces

function Avatar({ author, size = 40, ring }: { author: Author | Person; size?: number; ring?: boolean }) {
  const c = useTheme();
  const name = nameOf(author);
  const hue = parseInt(fingerprint(author.pubkey).slice(0, 4), 16) % 360;
  return (
    <View style={{ width: size, height: size, borderRadius: size / 2, alignItems: 'center', justifyContent: 'center', backgroundColor: `hsl(${hue}, 45%, 45%)`,
      borderWidth: ring ? 2 : 0, borderColor: c.accent }}>
      <Text style={{ color: '#fff', fontWeight: '700', fontSize: size * 0.42 }}>{name.slice(0, 1).toUpperCase()}</Text>
    </View>
  );
}

/** Post text with tappable #hashtags. */
function RichText({ text, onTag }: { text: string; onTag?: (t: string) => void }) {
  const c = useTheme();
  const parts = text.split(/((?:^|[^\p{L}\p{N}_])#[\p{L}\p{N}_]{1,32})/u);
  return (
    <Text style={[type.body, { color: c.text, marginTop: 2 }]} selectable>
      {parts.map((p, i) => {
        const m = p.match(/^([^#]*)#([\p{L}\p{N}_]{1,32})$/u);
        if (!m) return <Text key={i}>{p}</Text>;
        return <Text key={i}>{m[1]}<Text style={{ color: c.accent }} onPress={onTag ? () => onTag(m[2].toLowerCase()) : undefined}>#{m[2]}</Text></Text>;
      })}
    </Text>
  );
}

function PostCard({ item, stats, social, onPerson, onTag, onReply, onChanged }: {
  item: FeedItem; stats?: Stats; social: SocialClient; onPerson: (k: string) => void; onTag: (t: string) => void;
  onReply: (i: { event: FeedItem['event']; author: Author }) => void; onChanged: () => void;
}) {
  const c = useTheme();
  const app = useApp();
  const shown = item.original ?? item;
  const sid = shown.event.id;
  const body = parsePost(shown.event.content);
  const [busy, setBusy] = useState(false);
  const act = async (f: () => Promise<unknown>, done?: string) => {
    if (busy) return;
    setBusy(true);
    try { await f(); if (done) app.toast(done); onChanged(); } catch (e) { Alert.alert('Not done', errText(e)); } finally { setBusy(false); }
  };
  const hearts = stats ? Object.values(stats.reactions).reduce((a, b) => a + b, 0) : 0;
  return (
    <View style={{ paddingVertical: space.md, borderBottomWidth: 1, borderBottomColor: c.border }}>
      {item.original ? (
        <Text style={[type.caption, { color: c.textMuted, marginBottom: 4 }]}>🔁 {nameOf(item.author)} reposted{item.event.content ? `: “${item.event.content}”` : ''}</Text>
      ) : null}
      <View style={{ flexDirection: 'row', gap: space.md }}>
        <Pressable onPress={() => onPerson(shown.author.pubkey)} accessibilityLabel={`Open ${nameOf(shown.author)}'s profile`}>
          <Avatar author={shown.author} />
        </Pressable>
        <View style={{ flex: 1 }}>
          <Text style={[type.caption, { color: c.textFaint }]}>
            <Text style={{ color: c.text, fontWeight: '600' }} onPress={() => onPerson(shown.author.pubkey)}>{nameOf(shown.author)}</Text> · {fingerprint(shown.author.pubkey)} · {ago(shown.event.created_at)}
          </Text>
          {shown.event.reply_to ? <Text style={[type.caption, { color: c.textMuted }]}>↪ reply</Text> : null}
          {body.text ? <RichText text={body.text} onTag={onTag} /> : null}
          <Photos keys={body.images} load={(i) => social.image(body.images[i])} />
          <View style={{ flexDirection: 'row', gap: space.xl, marginTop: space.sm }}>
            <Pressable onPress={() => onReply(shown)} accessibilityLabel="Reply" hitSlop={8}>
              <Text style={[type.small, { color: c.textMuted }]}>💬 {stats?.replies ?? 0}</Text>
            </Pressable>
            <Pressable hitSlop={8} accessibilityLabel={stats?.my_repost ? 'Undo repost' : 'Repost'}
              onPress={() => act(() => (stats?.my_repost ? social.remove(stats.my_repost) : social.repost(sid)), stats?.my_repost ? 'Repost removed' : 'Reposted')}>
              <Text style={[type.small, { color: stats?.my_repost ? c.success : c.textMuted }]}>🔁 {stats?.reposts ?? 0}</Text>
            </Pressable>
            <Pressable hitSlop={8} accessibilityLabel={stats?.my_reaction ? 'Unlike' : 'Like'}
              onPress={() => act(() => (stats?.my_reaction ? social.remove(stats.my_reaction) : social.like(sid)))}>
              <Text style={[type.small, { color: stats?.my_reaction ? c.danger : c.textMuted }]}>{stats?.my_reaction ? '❤️' : '🤍'} {hearts}</Text>
            </Pressable>
            {item.mine && !item.original ? (
              <Pressable hitSlop={8} accessibilityLabel="Delete my post" onPress={() => Alert.alert('Delete this post?', 'It is removed from every relay that receives the deletion.', [
                { text: 'Cancel', style: 'cancel' }, { text: 'Delete', style: 'destructive', onPress: () => act(() => social.remove(item.event.id), 'Deleted') },
              ])}>
                <Text style={[type.small, { color: c.textFaint }]}>🗑</Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      </View>
    </View>
  );
}

/** A list of posts with counts, pull to refresh, polling, and a reply composer. */
function Feed({ social, load, onPerson, onTag, header, empty }: {
  social: SocialClient; load: () => Promise<FeedItem[]>; onPerson: (k: string) => void; onTag: (t: string) => void;
  header?: React.ReactElement; empty: { title: string; body: string };
}) {
  const c = useTheme();
  const [items, setItems] = useState<FeedItem[] | null>(null);
  const [stats, setStats] = useState<Map<string, Stats>>(new Map());
  const [err, setErr] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [replyTo, setReplyTo] = useState<{ event: FeedItem['event']; author: Author } | null>(null);
  const refresh = useCallback(async () => {
    try {
      const got = await load();
      setItems(got);
      setStats(await social.stats([...new Set(got.map((i) => (i.original ?? i).event.id))]));
      setErr(null);
    } catch (e) {
      setErr(errText(e));
    }
  }, [load, social]);
  useEffect(() => { void refresh(); }, [refresh]);
  usePolling(refresh, 10000, true);
  return (
    <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <FlatList
        data={items ?? []}
        keyExtractor={(i) => i.event.id}
        ListHeaderComponent={<>{header}{err ? <ErrorBanner message={err} onRetry={refresh} /> : null}</>}
        contentContainerStyle={{ paddingHorizontal: space.lg, paddingBottom: space.lg }}
        refreshControl={<RefreshControl refreshing={refreshing} tintColor={c.textMuted} onRefresh={async () => { setRefreshing(true); await refresh(); setRefreshing(false); }} />}
        ListEmptyComponent={items ? <EmptyState title={empty.title} body={empty.body} /> : <Text style={[type.small, { color: c.textMuted, padding: space.lg }]}>Loading…</Text>}
        renderItem={({ item }) => (
          <PostCard item={item} stats={stats.get((item.original ?? item).event.id)} social={social} onPerson={onPerson} onTag={onTag}
            onReply={setReplyTo} onChanged={refresh} />
        )}
      />
      <Composer placeholder={replyTo ? `Reply to ${nameOf(replyTo.author)}` : 'Share something (#tags work)'}
        hint={replyTo ? (
          <View style={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: space.lg, paddingTop: space.sm }}>
            <Text numberOfLines={1} style={[type.caption, { color: c.accent, flex: 1 }]}>Replying to {nameOf(replyTo.author)}</Text>
            <Button title="Cancel" variant="ghost" onPress={() => setReplyTo(null)} style={{ minHeight: 28 }} />
          </View>
        ) : null}
        onSend={async (t, photos) => {
          try {
            await social.post(t, photos, replyTo?.event.id);
            setReplyTo(null);
            await refresh();
          } catch (e) {
            Alert.alert('Not posted', errText(e));
            throw e;
          }
        }} />
    </KeyboardAvoidingView>
  );
}

// ---------------------------------------------------------------- stories

function StoriesRow({ social, onChanged }: { social: SocialClient; onChanged?: () => void }) {
  const c = useTheme();
  const app = useApp();
  const [groups, setGroups] = useState<StoryGroup[]>([]);
  const [open, setOpen] = useState<StoryGroup | null>(null);
  const [idx, setIdx] = useState(0);
  const [img, setImg] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [text, setText] = useState('');
  const [photo, setPhoto] = useState<{ bytes: Uint8Array; uri: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => { try { setGroups(await social.stories()); } catch { /* the feed shows errors */ } }, [social]);
  useEffect(() => { void load(); }, [load]);
  usePolling(load, 30000, true);
  const story = open?.stories[idx];
  useEffect(() => {
    setImg(null);
    const h = story ? SocialClient.storyParts(story).images[0] : undefined;
    if (h) void social.image(h).then((b) => setImg(dataUri(b))).catch(() => setImg(null));
  }, [story?.id, social]); // eslint-disable-line react-hooks/exhaustive-deps
  const mine = groups.find((g) => g.author.pubkey === social.me);
  return (
    <>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: space.md, paddingVertical: space.md }}>
        <Pressable onPress={() => setAdding(true)} accessibilityLabel="Add a story" style={{ alignItems: 'center', width: 64 }}>
          <View style={{ width: 56, height: 56, borderRadius: 28, borderWidth: 2, borderStyle: 'dashed', borderColor: c.border, alignItems: 'center', justifyContent: 'center' }}>
            <Text style={{ color: c.accent, fontSize: 24 }}>+</Text>
          </View>
          <Text style={[type.caption, { color: c.textMuted }]} numberOfLines={1}>{mine ? 'Add' : 'Your story'}</Text>
        </Pressable>
        {groups.map((g) => (
          <Pressable key={g.author.pubkey} onPress={() => { setOpen(g); setIdx(0); }} accessibilityLabel={`${nameOf(g.author)}'s story`} style={{ alignItems: 'center', width: 64 }}>
            <Avatar author={g.author} size={56} ring />
            <Text style={[type.caption, { color: c.textMuted }]} numberOfLines={1}>{g.author.pubkey === social.me ? 'You' : nameOf(g.author)}</Text>
          </Pressable>
        ))}
      </ScrollView>
      <Sheet visible={!!open} onClose={() => setOpen(null)} title={open ? `${nameOf(open.author)} · ${idx + 1}/${open.stories.length}` : ''}>
        {story ? (
          <Pressable onPress={() => (idx + 1 < open!.stories.length ? setIdx(idx + 1) : setOpen(null))} accessibilityHint="Next story">
            {img ? <Image source={{ uri: img }} style={{ width: '100%', aspectRatio: 0.8, borderRadius: radius.md }} resizeMode="cover" /> : null}
            {SocialClient.storyParts(story).text ? <Text style={[type.title, { color: c.text, marginTop: space.md }]}>{SocialClient.storyParts(story).text}</Text> : null}
            <Text style={[type.caption, { color: c.textFaint, marginTop: space.sm }]}>{ago(story.created_at)} · disappears 24 hours after posting</Text>
            {story.pubkey === social.me ? <Button title="Delete this story" variant="ghost" style={{ marginTop: space.md }} onPress={async () => {
              try { await social.remove(story.id); setOpen(null); await load(); } catch (e) { Alert.alert('Not deleted', errText(e)); }
            }} /> : null}
          </Pressable>
        ) : null}
      </Sheet>
      <Sheet visible={adding} onClose={() => setAdding(false)} title="New story">
        <Text style={[type.small, { color: c.textMuted, marginBottom: space.md }]}>Public, and shown for 24 hours. Relays then delete it; anyone could have saved a copy before that.</Text>
        {photo ? <Image source={{ uri: photo.uri }} style={{ width: '100%', aspectRatio: 1, borderRadius: radius.md, marginBottom: space.md }} /> : null}
        <Button title={photo ? 'Change photo' : 'Add a photo'} variant="secondary" style={{ marginBottom: space.md }} onPress={async () => {
          try { const p = await pickPhotos(1); if (p[0]) setPhoto(p[0]); } catch (e) { Alert.alert('Photo', errText(e)); }
        }} />
        <Field label="Text (optional)" value={text} onChangeText={setText} maxLength={280} />
        <Button title="Share story" loading={busy} disabled={!text.trim() && !photo} onPress={async () => {
          setBusy(true);
          try {
            await social.postStory(text, photo?.bytes ?? null);
            setText(''); setPhoto(null); setAdding(false);
            app.toast('Story shared for 24 hours');
            await load();
            onChanged?.();
          } catch (e) { Alert.alert('Not shared', errText(e)); } finally { setBusy(false); }
        }} />
      </Sheet>
    </>
  );
}

// ---------------------------------------------------------------- home and explore

export function HomeFeed({ social, onPerson, onTag }: { social: SocialClient; onPerson: (k: string) => void; onTag: (t: string) => void }) {
  const load = useCallback(() => social.home(), [social]);
  return <Feed social={social} load={load} onPerson={onPerson} onTag={onTag} header={<StoriesRow social={social} />}
    empty={{ title: 'Your timeline is empty', body: 'Follow people from Explore or Discover, or share something yourself.' }} />;
}

export function ExploreFeed({ social, onPerson, tag, setTag }: { social: SocialClient; onPerson: (k: string) => void; tag: string | null; setTag: (t: string | null) => void }) {
  const c = useTheme();
  const [trending, setTrending] = useState<{ tag: string; posts: number }[]>([]);
  useEffect(() => { void social.trending().then(setTrending).catch(() => setTrending([])); }, [social]);
  const load = useCallback(() => (tag ? social.tagged(tag) : social.explore()), [social, tag]);
  const header = (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: space.sm, paddingVertical: space.md }}>
      {tag ? <Pressable onPress={() => setTag(null)} style={{ paddingHorizontal: space.md, paddingVertical: 6, borderRadius: 16, backgroundColor: c.accent }}>
        <Text style={[type.small, { color: c.accentText }]}>#{tag} ✕</Text>
      </Pressable> : null}
      {trending.filter((t) => t.tag !== tag).map((t) => (
        <Pressable key={t.tag} onPress={() => setTag(t.tag)} style={{ paddingHorizontal: space.md, paddingVertical: 6, borderRadius: 16, backgroundColor: c.elevated }}>
          <Text style={[type.small, { color: c.text }]}>#{t.tag} <Text style={{ color: c.textFaint }}>{t.posts}</Text></Text>
        </Pressable>
      ))}
      {!tag && trending.length === 0 ? <Text style={[type.caption, { color: c.textFaint }]}>No trending hashtags in the last day.</Text> : null}
    </ScrollView>
  );
  return <Feed key={tag ?? ''} social={social} load={load} onPerson={onPerson} onTag={setTag} header={header}
    empty={{ title: tag ? `Nothing tagged #${tag}` : 'Nothing here yet', body: 'Posts from everyone your relays know about appear here.' }} />;
}

// ---------------------------------------------------------------- profiles

export function PersonView({ social, pubkey, onBack, onMessage, onBlock, onTag }: {
  social: SocialClient; pubkey: string; onBack: () => void; onMessage: (k: string) => void; onBlock: (p: Author) => void; onTag: (t: string) => void;
}) {
  const c = useTheme();
  const insets = useSafeAreaInsets();
  const [author, setAuthor] = useState<Author>({ pubkey, profile: null });
  const [counts, setCounts] = useState<{ following: number; followers: number } | null>(null);
  const [following, setFollowing] = useState<boolean | null>(null);
  const [tab, setTab] = useState<'grid' | 'posts'>('grid');
  const [items, setItems] = useState<FeedItem[]>([]);
  const [busy, setBusy] = useState(false);
  const me = pubkey === social.me;
  const load = useCallback(async () => {
    await social.loadProfiles([pubkey], true);
    setAuthor(social.author(pubkey));
    setCounts(await social.followers(pubkey).catch(() => null));
    if (!me) setFollowing((await social.myFollowing()).includes(pubkey));
    setItems(await social.postsBy(pubkey).catch(() => []));
  }, [social, pubkey, me]);
  useEffect(() => { void load(); }, [load]);
  const photos = items.filter((i) => !i.original).flatMap((i) => parsePost(i.event.content).images);
  const d = author.profile?.discover;
  return (
    <View style={{ flex: 1, paddingTop: insets.top }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', padding: space.md, borderBottomWidth: 1, borderBottomColor: c.border }}>
        <Button title="‹ Back" variant="ghost" onPress={onBack} style={{ minHeight: 36 }} />
      </View>
      <ScrollView contentContainerStyle={{ padding: space.lg }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: space.lg }}>
          <Avatar author={author} size={72} />
          <View style={{ flex: 1 }}>
            <Text style={[type.title, { color: c.text }]}>{nameOf(author)}</Text>
            <Text style={[type.caption, { color: c.textFaint }]}>Key {fingerprint(pubkey)}</Text>
            {counts ? <Text style={[type.small, { color: c.textMuted, marginTop: 2 }]}>{counts.followers} followers · {counts.following} following</Text> : null}
          </View>
        </View>
        {author.profile?.about ? <Text style={[type.body, { color: c.text, marginTop: space.md }]}>{author.profile.about}</Text> : null}
        {d ? <Text style={[type.small, { color: c.textMuted, marginTop: space.sm }]}>On Discover for {d.intent}{d.area ? ` · ${d.area}` : ''}</Text> : null}
        {!me ? (
          <View style={{ flexDirection: 'row', gap: space.sm, marginTop: space.md }}>
            <Button title={following ? 'Following ✓' : 'Follow'} variant={following ? 'secondary' : 'primary'} loading={busy} style={{ flex: 1 }} onPress={async () => {
              setBusy(true);
              try { await social.setFollowing(pubkey, !following); setFollowing(!following); setCounts(await social.followers(pubkey).catch(() => counts)); }
              catch (e) { Alert.alert('Not changed', errText(e)); } finally { setBusy(false); }
            }} />
            <Button title="Message" variant="secondary" style={{ flex: 1 }} onPress={() => onMessage(pubkey)} />
            <Button title="Block" variant="ghost" onPress={() => onBlock(author)} />
          </View>
        ) : null}
        <View style={{ marginTop: space.lg }}>
          <Segmented options={[{ value: 'grid', label: `Photos ${photos.length}` }, { value: 'posts', label: `Posts ${items.length}` }]} value={tab} onChange={setTab} />
        </View>
        {tab === 'grid' ? (
          photos.length ? <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 2, marginTop: space.md }}>
            {photos.map((h) => <GridPhoto key={h} social={social} hash={h} />)}
          </View> : <Text style={[type.small, { color: c.textMuted, marginTop: space.md }]}>No photos yet.</Text>
        ) : items.map((i) => (
          <View key={i.event.id} style={{ paddingVertical: space.sm, borderBottomWidth: 1, borderBottomColor: c.border }}>
            <Text style={[type.caption, { color: c.textFaint }]}>{i.original ? `🔁 reposted ${nameOf(i.original.author)} · ` : ''}{ago(i.event.created_at)}</Text>
            <RichText text={parsePost((i.original ?? i).event.content).text || '🖼 Photo'} onTag={onTag} />
          </View>
        ))}
      </ScrollView>
    </View>
  );
}

function GridPhoto({ social, hash }: { social: SocialClient; hash: string }) {
  const c = useTheme();
  const [uri, setUri] = useState<string | null>(null);
  useEffect(() => { void social.image(hash).then((b) => setUri(dataUri(b))).catch(() => setUri(null)); }, [social, hash]);
  return (
    <View style={{ width: '32.8%', aspectRatio: 1, backgroundColor: c.elevated }}>
      {uri ? <Image source={{ uri }} style={{ width: '100%', height: '100%' }} resizeMode="cover" /> : null}
    </View>
  );
}

// ---------------------------------------------------------------- groups

export function GroupsView({ social, community }: { social: SocialClient; community: CommunityClient }) {
  const c = useTheme();
  const [groups, setGroups] = useState<Group[] | null>(null);
  const [open, setOpen] = useState<Group | null>(null);
  const [creating, setCreating] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(async () => {
    try { await social.syncInbox(); setGroups(await social.groups()); setErr(null); } catch (e) { setErr(errText(e)); }
  }, [social]);
  useEffect(() => { void load(); }, [load]);
  usePolling(load, 15000, !open);
  if (open) return <GroupThread social={social} group={open} onBack={() => { setOpen(null); void load(); }} />;
  return (
    <ScrollView contentContainerStyle={{ padding: space.lg }}>
      {err ? <ErrorBanner message={err} onRetry={load} /> : null}
      <Button title="New group" onPress={() => setCreating(true)} style={{ marginBottom: space.md }} />
      {groups === null ? <Text style={[type.small, { color: c.textMuted }]}>Loading…</Text>
        : groups.length === 0 ? <EmptyState title="No groups yet" body="Groups are end-to-end encrypted: relays carry messages they can't read. Start one with people you know." />
          : groups.map((g) => (
            <Pressable key={g.invite.group} onPress={() => setOpen(g)}>
              <Card style={{ marginBottom: space.sm }}>
                <Text style={[type.heading, { color: c.text }]}>🔒 {g.invite.name}</Text>
                <Text style={[type.caption, { color: c.textFaint }]}>{g.invite.members.length} members{g.creator === social.me ? ' · you made it' : ''}</Text>
              </Card>
            </Pressable>
          ))}
      <NewGroup visible={creating} onClose={() => setCreating(false)} social={social} community={community} onCreated={(g) => { setCreating(false); setOpen(g); }} />
    </ScrollView>
  );
}

function NewGroup({ visible, onClose, social, community, onCreated }: {
  visible: boolean; onClose: () => void; social: SocialClient; community: CommunityClient; onCreated: (g: Group) => void;
}) {
  const c = useTheme();
  const [name, setName] = useState('');
  const [q, setQ] = useState('');
  const [found, setFound] = useState<Person[]>([]);
  const [picked, setPicked] = useState<Map<string, string>>(new Map());
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!visible) return;
    void (async () => {
      const keys = await social.myFollowing().catch(() => []);
      await social.loadProfiles(keys);
      setFound(keys.map((k) => social.author(k)));
    })();
  }, [visible, social]);
  return (
    <Sheet visible={visible} onClose={onClose} title="New encrypted group">
      <Field label="Group name" value={name} onChangeText={setName} maxLength={60} />
      <TextInput value={q} onChangeText={setQ} placeholder="Find people by name" placeholderTextColor={c.textFaint}
        onSubmitEditing={async () => { try { setFound(await community.searchPeople(q)); } catch (e) { Alert.alert('Search', errText(e)); } }}
        style={[type.body, { color: c.text, backgroundColor: c.elevated, borderRadius: radius.md, padding: space.md, marginBottom: space.sm }]} />
      {found.map((p) => (
        <Pressable key={p.pubkey} onPress={() => setPicked((m) => { const n = new Map(m); if (n.has(p.pubkey)) n.delete(p.pubkey); else n.set(p.pubkey, nameOf(p)); return n; })}
          style={{ flexDirection: 'row', alignItems: 'center', gap: space.md, paddingVertical: 6 }}>
          <Text style={{ fontSize: 18 }}>{picked.has(p.pubkey) ? '☑️' : '⬜️'}</Text>
          <Text style={[type.body, { color: c.text, flex: 1 }]}>{nameOf(p)}</Text>
          <Text style={[type.caption, { color: c.textFaint }]}>{fingerprint(p.pubkey)}</Text>
        </Pressable>
      ))}
      <Text style={[type.caption, { color: c.textFaint, marginVertical: space.sm }]}>
        The group key is sent to each member in an encrypted message. Relays see that a group exists, who posts to it and when, but not what is said.
      </Text>
      <Button title={`Create with ${picked.size} ${picked.size === 1 ? 'person' : 'people'}`} disabled={!name.trim() || picked.size === 0} loading={busy} onPress={async () => {
        setBusy(true);
        try { const g = await social.createGroup(name, [...picked.keys()]); setName(''); setPicked(new Map()); onCreated(g); }
        catch (e) { Alert.alert('Not created', errText(e)); } finally { setBusy(false); }
      }} />
    </Sheet>
  );
}

function GroupThread({ social, group, onBack }: { social: SocialClient; group: Group; onBack: () => void }) {
  const c = useTheme();
  const insets = useSafeAreaInsets();
  const [g, setG] = useState(group);
  const [msgs, setMsgs] = useState<GroupChatMessage[]>([]);
  const [info, setInfo] = useState(false);
  const load = useCallback(async () => { try { setMsgs(await social.groupMessages(g)); } catch { /* keep what we have */ } }, [social, g]);
  useEffect(() => { void load(); }, [load]);
  usePolling(load, 4000, true);
  useEffect(() => { void social.loadProfiles(g.invite.members); }, [social, g]);
  return (
    <KeyboardAvoidingView style={{ flex: 1, paddingTop: insets.top }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <View style={{ flexDirection: 'row', alignItems: 'center', padding: space.md, borderBottomWidth: 1, borderBottomColor: c.border }}>
        <Button title="‹ Back" variant="ghost" onPress={onBack} style={{ minHeight: 36 }} />
        <Pressable onPress={() => setInfo(true)} style={{ flex: 1, marginLeft: space.sm }}>
          <Text style={[type.heading, { color: c.text }]}>🔒 {g.invite.name}</Text>
          <Text style={[type.caption, { color: c.textFaint }]}>{g.invite.members.length} members · end-to-end encrypted</Text>
        </Pressable>
      </View>
      <FlatList inverted data={[...msgs].reverse()} keyExtractor={(m) => m.id} contentContainerStyle={{ padding: space.lg }}
        renderItem={({ item }) => (
          <View style={{ alignSelf: item.mine ? 'flex-end' : 'flex-start', maxWidth: '82%', marginBottom: space.sm, backgroundColor: item.mine ? c.accent : c.elevated,
            borderRadius: radius.lg, padding: space.md }}>
            {!item.mine ? <Text style={[type.caption, { color: c.textFaint }]}>{nameOf(item.from)}</Text> : null}
            <Text style={[type.body, { color: item.mine ? c.accentText : c.text }]}>{item.text ?? '🔒 Sent before you joined, or with a key you no longer hold'}</Text>
            <Photos keys={item.images.map((i) => i.blob)} load={(i) => social.encryptedImage(item.images[i])} />
            <Text style={[type.caption, { color: item.mine ? c.accentText : c.textFaint, opacity: 0.7 }]}>{ago(item.at)}</Text>
          </View>
        )} />
      <Composer placeholder="Encrypted message" onSend={async (t, photos) => {
        try { await social.sendToGroup(g, t, photos); await load(); } catch (e) { Alert.alert('Not sent', errText(e)); throw e; }
      }} />
      <Sheet visible={info} onClose={() => setInfo(false)} title={g.invite.name}>
        {g.invite.members.map((m) => (
          <View key={m} style={{ flexDirection: 'row', alignItems: 'center', paddingVertical: 6 }}>
            <Text style={[type.body, { color: c.text, flex: 1 }]}>{m === social.me ? 'You' : nameOf(social.author(m))}{m === g.creator ? ' · creator' : ''}</Text>
            {g.creator === social.me && m !== social.me ? (
              <Button title="Remove" variant="ghost" onPress={() => Alert.alert('Remove from the group?', 'Everyone else gets a new key. They can still read what was sent before.', [
                { text: 'Cancel', style: 'cancel' },
                { text: 'Remove', style: 'destructive', onPress: async () => { try { setG(await social.removeFromGroup(g, [m])); } catch (e) { Alert.alert('Not removed', errText(e)); } } },
              ])} />
            ) : null}
          </View>
        ))}
      </Sheet>
    </KeyboardAvoidingView>
  );
}

// ---------------------------------------------------------------- Discover

const INTENTS: { value: Discover['intent']; label: string }[] = [
  { value: 'friends', label: 'Friends' }, { value: 'dating', label: 'Dating' }, { value: 'networking', label: 'Networking' },
];

export function DiscoverView({ social, onMessage }: { social: SocialClient; onMessage: (k: string) => void }) {
  const c = useTheme();
  const app = useApp();
  const [intent, setIntent] = useState<Discover['intent']>('friends');
  const [cards, setCards] = useState<DiscoverCard[] | null>(null);
  const [matches, setMatches] = useState<Author[]>([]);
  const [photo, setPhoto] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      await social.syncInbox();
      setCards(await social.discover(intent));
      setMatches(await social.matches());
      setErr(null);
    } catch (e) { setErr(errText(e)); }
  }, [social, intent]);
  useEffect(() => { void load(); }, [load]);
  const top = cards?.[0];
  useEffect(() => {
    setPhoto(null);
    if (top?.card.photo) void social.image(top.card.photo).then((b) => setPhoto(dataUri(b))).catch(() => setPhoto(null));
  }, [top?.author.pubkey, social]); // eslint-disable-line react-hooks/exhaustive-deps
  const next = () => setCards((cs) => (cs ? cs.slice(1) : cs));
  return (
    <ScrollView contentContainerStyle={{ padding: space.lg }}>
      <Segmented options={INTENTS} value={intent} onChange={setIntent} />
      {err ? <ErrorBanner message={err} onRetry={load} /> : null}
      {matches.length ? (
        <View style={{ marginTop: space.md }}>
          <Text style={[type.caption, { color: c.textFaint, marginBottom: 4 }]}>MATCHES</Text>
          <ScrollView horizontal contentContainerStyle={{ gap: space.md }}>
            {matches.map((m) => (
              <Pressable key={m.pubkey} onPress={() => onMessage(m.pubkey)} style={{ alignItems: 'center', width: 64 }} accessibilityLabel={`Message ${nameOf(m)}`}>
                <Avatar author={m} size={52} ring />
                <Text style={[type.caption, { color: c.text }]} numberOfLines={1}>{nameOf(m)}</Text>
              </Pressable>
            ))}
          </ScrollView>
        </View>
      ) : null}
      <View style={{ marginTop: space.lg }}>
        {cards === null ? <Text style={[type.small, { color: c.textMuted }]}>Loading…</Text> : !top ? (
          <EmptyState title="No more cards" body="Only people who opted in appear here. Check back later, or try another intent." />
        ) : (
          <Card>
            {photo ? <Image source={{ uri: photo }} style={{ width: '100%', aspectRatio: 1, borderRadius: radius.md, marginBottom: space.md }} /> : (
              <View style={{ alignItems: 'center', marginBottom: space.md }}><Avatar author={top.author} size={96} /></View>
            )}
            <Text style={[type.title, { color: c.text }]}>{nameOf(top.author)}</Text>
            <Text style={[type.caption, { color: c.textFaint }]}>{top.card.area ? `${top.card.area} · ` : ''}key {fingerprint(top.author.pubkey)}</Text>
            {top.card.bio ? <Text style={[type.body, { color: c.text, marginTop: space.sm }]}>{top.card.bio}</Text> : null}
            {top.card.interests?.length ? <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: space.sm }}>
              {top.card.interests.map((t) => <Badge key={t} label={t} />)}
            </View> : null}
            <View style={{ flexDirection: 'row', gap: space.md, marginTop: space.lg }}>
              <Button title="✕ Pass" variant="secondary" style={{ flex: 1 }} onPress={() => { social.pass(top.author.pubkey); next(); }} />
              <Button title="♥ Like" style={{ flex: 1 }} onPress={async () => {
                const who = top;
                next();
                try {
                  if (await social.likePerson(who.author.pubkey)) { app.toast(`It's a match with ${nameOf(who.author)}!`); setMatches(await social.matches()); }
                } catch (e) { Alert.alert('Not sent', errText(e)); }
              }} />
            </View>
          </Card>
        )}
      </View>
      <Text style={[type.caption, { color: c.textFaint, marginTop: space.md }]}>
        A like is an encrypted message only the two of you can read; a match appears when you both like each other. Relays see that you messaged someone, not that it was a like.
      </Text>
      <Button title="Edit my Discover card" variant="ghost" style={{ marginTop: space.md }} onPress={() => setEditing(true)} />
      <EditCard visible={editing} onClose={() => setEditing(false)} social={social} onSaved={() => { setEditing(false); void load(); }} />
    </ScrollView>
  );
}

function EditCard({ visible, onClose, social, onSaved }: { visible: boolean; onClose: () => void; social: SocialClient; onSaved: () => void }) {
  const c = useTheme();
  const [intent, setIntent] = useState<Discover['intent']>('friends');
  const [bio, setBio] = useState('');
  const [interests, setInterests] = useState('');
  const [area, setArea] = useState('');
  const [photo, setPhoto] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!visible) return;
    void social.loadProfiles([social.me], true).then(() => {
      const d = social.author(social.me).profile?.discover;
      if (d) { setIntent(d.intent); setBio(d.bio ?? ''); setInterests((d.interests ?? []).join(', ')); setArea(d.area ?? ''); setPhoto(d.photo); }
    });
  }, [visible, social]);
  const save = async (card: Discover | null) => {
    setBusy(true);
    try { await social.setDiscover(card); onSaved(); } catch (e) { Alert.alert('Not saved', errText(e)); } finally { setBusy(false); }
  };
  return (
    <Sheet visible={visible} onClose={onClose} title="My Discover card">
      <Text style={[type.small, { color: c.textMuted, marginBottom: space.md }]}>
        Your card is part of your public profile: anyone using any relay can see it. Don't include anything you wouldn't put on a public page. An area like a city is enough; exact locations are never asked for.
      </Text>
      <Segmented options={INTENTS} value={intent} onChange={setIntent} />
      <Field label="About you" value={bio} onChangeText={setBio} maxLength={500} multiline />
      <Field label="Interests (comma separated)" value={interests} onChangeText={setInterests} />
      <Field label="Area (optional, e.g. a city)" value={area} onChangeText={setArea} maxLength={60} />
      <Button title={photo ? 'Change photo' : 'Add a photo'} variant="secondary" style={{ marginBottom: space.md }} onPress={async () => {
        try {
          const p = await pickPhotos(1);
          if (p[0]) { setBusy(true); setPhoto(await social.uploadPhoto(p[0].bytes)); }
        } catch (e) { Alert.alert('Photo', errText(e)); } finally { setBusy(false); }
      }} />
      <Button title="Save card" loading={busy} onPress={() => save({ intent, bio, interests: interests.split(',').map((s) => s.trim()).filter(Boolean), area, photo })} />
      <Button title="Remove me from Discover" variant="ghost" style={{ marginTop: space.sm }} onPress={() => save(null)} />
    </Sheet>
  );
}

// ---------------------------------------------------------------- relays

export function RelaySettings({ visible, onClose, social, relays, setRelays }: {
  visible: boolean; onClose: () => void; social: SocialClient; relays: string[]; setRelays: (r: string[]) => Promise<void>;
}) {
  const c = useTheme();
  const app = useApp();
  const [infos, setInfos] = useState<Record<string, RelayInfo | 'down'>>({});
  const [url, setUrl] = useState('');
  useEffect(() => {
    if (!visible) return;
    for (const u of social.pool.urls) void social.pool.info(u).then((i) => setInfos((x) => ({ ...x, [u]: i })), () => setInfos((x) => ({ ...x, [u]: 'down' })));
  }, [visible, social, relays]);
  return (
    <Sheet visible={visible} onClose={onClose} title="Relays">
      <Text style={[type.small, { color: c.textMuted, marginBottom: space.md }]}>
        Your posts go to every relay below and the app merges what they return, so no single relay is needed. Anyone can run a relay (see docs/community.md).
      </Text>
      {social.pool.urls.map((u) => {
        const i = infos[u];
        const coordinator = app.api.coordinators.includes(u);
        return (
          <View key={u} style={{ paddingVertical: space.sm, borderBottomWidth: 1, borderBottomColor: c.border }}>
            <View style={{ flexDirection: 'row', alignItems: 'center' }}>
              <Text style={[type.body, { color: c.text, flex: 1 }]} numberOfLines={1}>{u.replace(/^https?:\/\//, '')}</Text>
              {coordinator ? <Badge label="COORDINATOR" /> : <Button title="Remove" variant="ghost" onPress={() => setRelays(relays.filter((r) => r !== u))} />}
            </View>
            <Text style={[type.caption, { color: i === 'down' ? c.danger : c.textFaint }]}>
              {i === undefined ? 'Checking…' : i === 'down' ? 'Not reachable' : `${i.name} · ${i.peers.length} peers · proof of work ${i.pow_bits} bits · ${i.follows_network_moderation ? 'follows network moderation' : 'own moderation'}`}
            </Text>
          </View>
        );
      })}
      <Field label="Add a relay (https address)" value={url} onChangeText={setUrl} autoCapitalize="none" autoCorrect={false} keyboardType="url" />
      <Button title="Add relay" disabled={!url.trim()} onPress={async () => {
        const n = normaliseRelayUrl(url);
        if (!n) { Alert.alert('Relay', 'Use an https:// address.'); return; }
        try {
          const i = await social.pool.info(n);
          if (!relays.includes(n)) await setRelays([...relays, n]);
          setUrl('');
          app.toast(`Added ${i.name || n}`);
        } catch (e) { Alert.alert('Not added', `That address didn't answer as a relay: ${errText(e)}`); }
      }} />
    </Sheet>
  );
}
