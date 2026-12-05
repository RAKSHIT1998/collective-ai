// Minimal, fast Markdown renderer for chat: fenced code blocks (with copy),
// headings, bullet/numbered lists, bold, italics and inline code. Unknown
// syntax degrades to plain text; nothing is executed or fetched.
import React, { memo } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { radius, space, type, useTheme } from './theme';
import { parseBlocks } from '../core/markdown';


function Inline({ text, color }: { text: string; color: string }) {
  const c = useTheme();
  const parts = text.split(/(`[^`]+`|\*\*[^*]+\*\*|\*[^*\s][^*]*\*)/g).filter(Boolean);
  return (
    <Text style={[type.body, { color }]} selectable>
      {parts.map((p, i) =>
        p.startsWith('`') ? <Text key={i} style={[type.mono, { backgroundColor: c.codeBg, color: c.text }]}>{p.slice(1, -1)}</Text>
        : p.startsWith('**') ? <Text key={i} style={{ fontWeight: '700' }}>{p.slice(2, -2)}</Text>
        : p.startsWith('*') && p.length > 2 ? <Text key={i} style={{ fontStyle: 'italic' }}>{p.slice(1, -1)}</Text>
        : p,
      )}
    </Text>
  );
}

export const Markdown = memo(function Markdown({ text, onCopied }: { text: string; onCopied?: () => void }) {
  const c = useTheme();
  return (
    <View style={{ gap: space.sm }}>
      {parseBlocks(text).map((b, i) => {
        switch (b.kind) {
          case 'code':
            return (
              <View key={i} style={{ backgroundColor: c.codeBg, borderRadius: radius.md, borderWidth: 1, borderColor: c.border }}>
                <View style={{ flexDirection: 'row', justifyContent: 'space-between', paddingHorizontal: space.md, paddingTop: space.sm }}>
                  <Text style={[type.caption, { color: c.textFaint }]}>{b.lang || 'code'}</Text>
                  <Pressable accessibilityRole="button" accessibilityLabel="Copy code" hitSlop={10}
                    onPress={async () => { await Clipboard.setStringAsync(b.text); onCopied?.(); }}>
                    <Text style={[type.caption, { color: c.accent }]}>Copy</Text>
                  </Pressable>
                </View>
                <ScrollView horizontal contentContainerStyle={{ padding: space.md }}>
                  <Text style={[type.mono, { color: c.text }]} selectable>{b.text}</Text>
                </ScrollView>
              </View>
            );
          case 'h':
            return <Text key={i} style={[b.level === 1 ? type.title : type.heading, { color: c.text }]} accessibilityRole="header">{b.text}</Text>;
          case 'li':
            return (
              <View key={i} style={{ flexDirection: 'row', paddingLeft: space.xs }}>
                <Text style={[type.body, { color: c.textMuted, width: 22 }]}>{b.marker}</Text>
                <View style={{ flex: 1 }}><Inline text={b.text} color={c.text} /></View>
              </View>
            );
          default:
            return <Inline key={i} text={b.text} color={c.text} />;
        }
      })}
    </View>
  );
});
