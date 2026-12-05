// Root: providers, theme, onboarding gate and a simple tab navigator.
// (A state-based navigator keeps dependencies minimal; screens keep their
// state while hidden so a streaming answer is never interrupted by a tab switch.)
import React, { useState } from 'react';
import { Pressable, Text, useColorScheme, View } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider, useSafeAreaInsets } from 'react-native-safe-area-context';
import { AppProvider, useApp } from './src/state/AppState';
import { ThemeContext, dark, light, space, type } from './src/ui/theme';
import { Toast } from './src/ui/components';
import { Onboarding } from './src/screens/Onboarding';
import { Chat } from './src/screens/Chat';
import { Models } from './src/screens/Models';
import { Privacy } from './src/screens/Privacy';
import { Contribute } from './src/screens/Contribute';
import { Profile } from './src/screens/Profile';
import { Community } from './src/screens/Community';

type Tab = 'chat' | 'community' | 'models' | 'privacy' | 'contribute' | 'profile';
const TABS: { key: Tab; label: string; glyph: string }[] = [
  { key: 'chat', label: 'Chat', glyph: '◐' },
  { key: 'community', label: 'Community', glyph: '◎' },
  { key: 'models', label: 'Models', glyph: '▦' },
  { key: 'privacy', label: 'Privacy', glyph: '◈' },
  { key: 'contribute', label: 'Contribute', glyph: '⬡' },
  { key: 'profile', label: 'Profile', glyph: '○' },
];

function Shell() {
  const app = useApp();
  const scheme = useColorScheme();
  const palette = app.settings.theme === 'light' || (app.settings.theme === 'system' && scheme === 'light') ? light : dark;
  const [tab, setTab] = useState<Tab>('chat');
  const insets = useSafeAreaInsets();

  if (!app.ready) return <View style={{ flex: 1, backgroundColor: palette.bg }} />;

  return (
    <ThemeContext.Provider value={palette}>
      <StatusBar style={palette === dark ? 'light' : 'dark'} />
      {!app.settings.onboarded ? <Onboarding /> : (
        <View style={{ flex: 1, backgroundColor: palette.bg }}>
          {TABS.map((t) => (
            <View key={t.key} style={{ flex: 1, display: tab === t.key ? 'flex' : 'none' }}>
              {t.key === 'chat' ? <Chat openModels={() => setTab('models')} />
                : t.key === 'community' ? <Community />
                : t.key === 'models' ? <Models />
                : t.key === 'privacy' ? <Privacy />
                : t.key === 'contribute' ? <Contribute />
                : <Profile />}
            </View>
          ))}
          <View accessibilityRole="tablist" style={{ flexDirection: 'row', borderTopWidth: 1, borderTopColor: palette.border, backgroundColor: palette.surface, paddingBottom: insets.bottom }}>
            {TABS.map((t) => {
              const on = tab === t.key;
              return (
                <Pressable key={t.key} onPress={() => setTab(t.key)} accessibilityRole="tab" accessibilityState={{ selected: on }} accessibilityLabel={t.label}
                  style={{ flex: 1, alignItems: 'center', paddingVertical: space.sm, minHeight: 52 }}>
                  <Text style={{ fontSize: 18, color: on ? palette.accent : palette.textFaint }}>{t.glyph}</Text>
                  <Text style={[type.caption, { color: on ? palette.text : palette.textFaint, fontSize: 11 }]}>{t.label}</Text>
                </Pressable>
              );
            })}
          </View>
        </View>
      )}
      <Toast message={app.toastMessage} />
    </ThemeContext.Provider>
  );
}

export default function App() {
  return (
    <SafeAreaProvider>
      <AppProvider>
        <Shell />
      </AppProvider>
    </SafeAreaProvider>
  );
}
