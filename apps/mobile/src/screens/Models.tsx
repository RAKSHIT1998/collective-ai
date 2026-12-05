// Model library: only coordinator-listed models with signed manifests.
// Installed state is read from disk (verified marker + size check).
import React from 'react';
import { Alert, FlatList, Platform, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { Model } from '../core/api';
import { fitsInMemory } from '../core/routing';
import { gpuReadyQuant } from '../core/acceleration';
import { useApp } from '../state/AppState';
import { cancelDownload, notifyInstalledChanged, startDownload, useDownloads } from '../state/downloads';
import * as modelStore from '../native/modelStore';
import * as local from '../native/localLlm';
import { Badge, Button, Card, EmptyState, ErrorBanner, Progress, Skeleton } from '../ui/components';
import { space, type, useTheme } from '../ui/theme';

const gb = (b: number) => (b / 1e9).toFixed(b < 1e9 ? 2 : 1) + ' GB';

export function Models() {
  const c = useTheme();
  const insets = useSafeAreaInsets();
  const app = useApp();
  const dl = useDownloads();
  const free = modelStore.freeSpaceBytes();

  const renderItem = ({ item: m }: { item: Model }) => {
    const inst = modelStore.installed(m.id);
    const d = dl.get(m.id);
    const fits = fitsInMemory(m.required_ram_mb, app.device?.totalMemoryMb ?? null);
    const active = app.settings.activeModel === m.id;
    const approved = m.status === 'approved';
    const noSpace = free !== null && free < m.size_bytes * 1.05;
    return (
      <Card style={{ marginHorizontal: space.lg, marginBottom: space.md, borderColor: active ? c.accent : c.border }}>
        <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: space.sm }}>
          <View style={{ flex: 1 }}>
            <Text style={[type.heading, { color: c.text }]}>{m.name}</Text>
            <Text style={[type.small, { color: c.textMuted }]}>{m.publisher} · {(m.parameter_count / 1e9).toFixed(1)}B · {m.quantization} · {gb(m.size_bytes)}</Text>
          </View>
          {active ? <Badge label="ACTIVE" tone="accent" /> : null}
        </View>
        {m.description ? <Text style={[type.small, { color: c.textMuted, marginTop: space.sm }]}>{m.description}</Text> : null}
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: space.md }}>
          <Badge label={m.license} tone={m.commercial_use ? 'neutral' : 'warning'} />
          <Badge label={`Needs ~${(m.required_ram_mb / 1024).toFixed(1)} GB RAM`} tone={fits ? 'neutral' : 'danger'} />
          {m.online_workers > 0 ? <Badge label={`${m.online_workers} shared worker${m.online_workers === 1 ? '' : 's'}`} tone="violet" /> : <Badge label="No shared workers" />}
          {gpuReadyQuant(Platform.OS, m.quantization) ? <Badge label="Runs on phone GPU" tone="accent" /> : null}
          {inst ? <Badge label="Verified on device" tone="success" /> : null}
          {!approved ? <Badge label={m.status === 'pending' ? 'License review pending' : m.status} tone="warning" /> : null}
        </View>
        <View style={{ marginTop: space.md }}>
          {d && d.phase !== 'error' ? (
            <>
              <Progress value={d.fraction} />
              <View style={{ flexDirection: 'row', alignItems: 'center', marginTop: 6 }}>
                <Text style={[type.caption, { color: c.textMuted, flex: 1 }]}>
                  {d.phase === 'verifying' ? `Verifying SHA-256… ${Math.round(d.fraction * 100)}%` : `Downloading ${Math.round(d.fraction * 100)}% of ${gb(m.size_bytes)}`}
                </Text>
                {d.phase === 'downloading' ? <Button title="Cancel" variant="ghost" onPress={() => cancelDownload(m.id)} style={{ minHeight: 32 }} /> : null}
              </View>
            </>
          ) : (
            <>
              {d?.phase === 'error' ? <View style={{ marginBottom: space.sm }}><ErrorBanner message={d.error ?? 'Download failed'} /></View> : null}
              <View style={{ flexDirection: 'row', gap: space.sm }}>
                {inst ? (
                  <>
                    {!active ? <Button title="Use" onPress={() => app.update({ activeModel: m.id })} style={{ flex: 1 }} /> : null}
                    <Button title="Delete" variant="danger" style={{ flex: active ? 1 : undefined }} onPress={() => Alert.alert('Delete model?', `${m.name} (${gb(m.size_bytes)}) will be removed from this device.`, [
                      { text: 'Cancel', style: 'cancel' },
                      { text: 'Delete', style: 'destructive', onPress: async () => {
                        if (local.isLoaded(m.id)) await local.unload();
                        modelStore.remove(m.id);
                        notifyInstalledChanged();
                      } },
                    ])} />
                  </>
                ) : approved ? (
                  <>
                    <Button title={noSpace ? 'Not enough storage' : fits ? 'Download' : 'Too large for this device'} variant="secondary" style={{ flex: 1 }}
                      disabled={!fits || noSpace}
                      onPress={() => {
                        const go = () => startDownload(app.api, m, (ok) => { if (ok && !app.settings.activeModel) void app.update({ activeModel: m.id }); });
                        if (app.device?.network === 'cellular') {
                          Alert.alert('Use mobile data?', `This download is ${gb(m.size_bytes)}.`, [{ text: 'Cancel', style: 'cancel' }, { text: 'Download', onPress: go }]);
                        } else go();
                      }} />
                    {m.online_workers > 0 && !active ? <Button title="Use shared" variant="ghost" onPress={() => app.update({ activeModel: m.id })} /> : null}
                  </>
                ) : (
                  <Text style={[type.small, { color: c.textMuted }]}>Not yet available: its license is under review.</Text>
                )}
              </View>
            </>
          )}
        </View>
      </Card>
    );
  };

  return (
    <View style={{ flex: 1, backgroundColor: c.bg }}>
      <FlatList
        data={app.models}
        keyExtractor={(m) => m.id}
        renderItem={renderItem}
        extraData={[dl.version, app.settings.activeModel, app.device]}
        contentContainerStyle={{ paddingTop: insets.top + space.lg, paddingBottom: space.xxl }}
        ListHeaderComponent={
          <View style={{ paddingHorizontal: space.lg, marginBottom: space.lg }}>
            <Text style={[type.title, { color: c.text }]}>Models</Text>
            <Text style={[type.small, { color: c.textMuted, marginTop: 4 }]}>
              Every download is checked against a manifest signed by the coordinator and a SHA-256 checksum.
              {app.device?.totalMemoryMb ? ` This device has ${(app.device.totalMemoryMb / 1024).toFixed(1)} GB RAM.` : ''}
              {free !== null ? ` ${gb(free)} free.` : ''}
            </Text>
            {app.modelsError ? <View style={{ marginTop: space.md }}><ErrorBanner message={app.modelsError} onRetry={app.refresh} /></View> : null}
          </View>
        }
        ListEmptyComponent={app.modelsError ? <EmptyState title="Can’t load models" body="Installed models still work offline." /> : (
          <View style={{ paddingHorizontal: space.lg, gap: space.md }}>
            <Skeleton height={120} /><Skeleton height={120} />
          </View>
        )}
      />
    </View>
  );
}
