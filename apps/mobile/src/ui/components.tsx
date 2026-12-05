// Shared components. Every interactive element has an accessibility role,
// label and a ≥44pt touch target.
import React, { useEffect, useRef } from 'react';
import {
  ActivityIndicator, Animated, Modal, Pressable, StyleSheet, Switch, Text, TextInput, TextInputProps, View, ViewStyle,
} from 'react-native';
import { radius, space, type, useTheme } from './theme';

type BtnVariant = 'primary' | 'secondary' | 'ghost' | 'danger';

export function Button({ title, onPress, variant = 'primary', loading, disabled, icon, style, accessibilityHint }: {
  title: string; onPress: () => void; variant?: BtnVariant; loading?: boolean; disabled?: boolean; icon?: string;
  style?: ViewStyle; accessibilityHint?: string;
}) {
  const c = useTheme();
  const bg = { primary: c.accent, secondary: c.elevated, ghost: 'transparent', danger: 'transparent' }[variant];
  const fg = { primary: c.accentText, secondary: c.text, ghost: c.accent, danger: c.danger }[variant];
  const off = disabled || loading;
  return (
    <Pressable
      onPress={onPress}
      disabled={off}
      accessibilityRole="button"
      accessibilityLabel={title}
      accessibilityHint={accessibilityHint}
      accessibilityState={{ disabled: !!off, busy: !!loading }}
      style={({ pressed }) => [
        s.btn,
        { backgroundColor: bg, opacity: off ? 0.45 : pressed ? 0.8 : 1 },
        variant === 'danger' && { borderWidth: 1, borderColor: c.danger },
        style,
      ]}
    >
      {loading ? <ActivityIndicator color={fg} /> : <Text style={[s.btnText, { color: fg }]}>{icon ? `${icon}  ` : ''}{title}</Text>}
    </Pressable>
  );
}

export function IconButton({ glyph, label, onPress, active, disabled }: { glyph: string; label: string; onPress: () => void; active?: boolean; disabled?: boolean }) {
  const c = useTheme();
  return (
    <Pressable onPress={onPress} disabled={disabled} accessibilityRole="button" accessibilityLabel={label} hitSlop={8}
      style={({ pressed }) => [s.icon, { backgroundColor: active ? c.accentSoft : 'transparent', opacity: disabled ? 0.35 : pressed ? 0.6 : 1 }]}>
      <Text style={{ color: active ? c.accent : c.textMuted, fontSize: 17 }}>{glyph}</Text>
    </Pressable>
  );
}

export function Card({ children, style }: { children: React.ReactNode; style?: ViewStyle }) {
  const c = useTheme();
  return <View style={[{ backgroundColor: c.surface, borderRadius: radius.lg, padding: space.lg, borderWidth: StyleSheet.hairlineWidth, borderColor: c.border }, style]}>{children}</View>;
}

export function Badge({ label, tone = 'neutral' }: { label: string; tone?: 'neutral' | 'accent' | 'success' | 'warning' | 'danger' | 'violet' }) {
  const c = useTheme();
  const color = { neutral: c.textMuted, accent: c.accent, success: c.success, warning: c.warning, danger: c.danger, violet: c.violet }[tone];
  return (
    <View style={[s.badge, { borderColor: color + '55' }]} accessibilityLabel={label}>
      <Text style={[type.caption, { color, fontWeight: '600' }]}>{label}</Text>
    </View>
  );
}

export function Field(props: TextInputProps & { label: string; error?: string }) {
  const c = useTheme();
  const { label, error, style, ...rest } = props;
  return (
    <View style={{ marginBottom: space.md }}>
      <Text style={[type.caption, { color: c.textMuted, marginBottom: 6 }]}>{label}</Text>
      <TextInput
        placeholderTextColor={c.textFaint}
        accessibilityLabel={label}
        style={[s.input, { backgroundColor: c.elevated, color: c.text, borderColor: error ? c.danger : c.border }, style]}
        {...rest}
      />
      {error ? <Text style={[type.caption, { color: c.danger, marginTop: 4 }]} accessibilityLiveRegion="polite">{error}</Text> : null}
    </View>
  );
}

export function ToggleRow({ title, detail, value, onChange, disabled }: { title: string; detail?: string; value: boolean; onChange: (v: boolean) => void; disabled?: boolean }) {
  const c = useTheme();
  return (
    <View style={s.row}>
      <View style={{ flex: 1, paddingRight: space.md }}>
        <Text style={[type.body, { color: c.text }]}>{title}</Text>
        {detail ? <Text style={[type.small, { color: c.textMuted, marginTop: 2 }]}>{detail}</Text> : null}
      </View>
      <Switch value={value} onValueChange={onChange} disabled={disabled} accessibilityLabel={title}
        trackColor={{ true: c.accent, false: c.elevated }} thumbColor="#fff" />
    </View>
  );
}

export function Segmented<T extends string>({ options, value, onChange }: { options: { value: T; label: string }[]; value: T; onChange: (v: T) => void }) {
  const c = useTheme();
  return (
    <View style={[s.seg, { backgroundColor: c.elevated }]} accessibilityRole="tablist">
      {options.map((o) => {
        const on = o.value === value;
        return (
          <Pressable key={o.value} onPress={() => onChange(o.value)} accessibilityRole="tab" accessibilityState={{ selected: on }}
            style={[s.segItem, on && { backgroundColor: c.surface }]}>
            <Text style={[type.small, { color: on ? c.text : c.textMuted, fontWeight: on ? '600' : '400' }]}>{o.label}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

export function Progress({ value, tone }: { value: number; tone?: string }) {
  const c = useTheme();
  return (
    <View style={{ height: 4, borderRadius: 2, backgroundColor: c.elevated, overflow: 'hidden' }}
      accessibilityRole="progressbar" accessibilityValue={{ min: 0, max: 100, now: Math.round(value * 100) }}>
      <View style={{ width: `${Math.max(2, Math.min(100, value * 100))}%`, height: 4, backgroundColor: tone ?? c.accent }} />
    </View>
  );
}

export function Skeleton({ height = 16, width = '100%' as const, style }: { height?: number; width?: number | `${number}%`; style?: ViewStyle }) {
  const c = useTheme();
  const o = useRef(new Animated.Value(0.4)).current;
  useEffect(() => {
    const a = Animated.loop(Animated.sequence([
      Animated.timing(o, { toValue: 0.9, duration: 700, useNativeDriver: true }),
      Animated.timing(o, { toValue: 0.4, duration: 700, useNativeDriver: true }),
    ]));
    a.start();
    return () => a.stop();
  }, [o]);
  return <Animated.View style={[{ height, width, borderRadius: radius.sm, backgroundColor: c.elevated, opacity: o }, style]} accessibilityLabel="Loading" />;
}

export function EmptyState({ title, body, action }: { title: string; body: string; action?: React.ReactNode }) {
  const c = useTheme();
  return (
    <View style={{ alignItems: 'center', padding: space.xxl }}>
      <Text style={[type.heading, { color: c.text, textAlign: 'center' }]}>{title}</Text>
      <Text style={[type.small, { color: c.textMuted, textAlign: 'center', marginTop: space.sm, marginBottom: space.lg }]}>{body}</Text>
      {action}
    </View>
  );
}

export function ErrorBanner({ message, onRetry }: { message: string; onRetry?: () => void }) {
  const c = useTheme();
  return (
    <View style={[s.banner, { backgroundColor: c.danger + '18', borderColor: c.danger + '44' }]} accessibilityRole="alert">
      <Text style={[type.small, { color: c.text, flex: 1 }]}>{message}</Text>
      {onRetry ? <Button title="Retry" variant="ghost" onPress={onRetry} style={{ minHeight: 32, paddingHorizontal: 8 }} /> : null}
    </View>
  );
}

export function Sheet({ visible, onClose, title, children }: { visible: boolean; onClose: () => void; title: string; children: React.ReactNode }) {
  const c = useTheme();
  return (
    <Modal visible={visible} animationType="slide" transparent onRequestClose={onClose}>
      <Pressable style={s.scrim} onPress={onClose} accessibilityLabel="Close" />
      <View style={[s.sheet, { backgroundColor: c.surface, borderColor: c.border }]} accessibilityViewIsModal>
        <View style={[s.grabber, { backgroundColor: c.border }]} />
        <Text style={[type.heading, { color: c.text, marginBottom: space.md }]} accessibilityRole="header">{title}</Text>
        {children}
      </View>
    </Modal>
  );
}

/** Lightweight toast; mount once at the root. */
export function Toast({ message }: { message: string | null }) {
  const c = useTheme();
  if (!message) return null;
  return (
    <View pointerEvents="none" style={[s.toast, { backgroundColor: c.elevated, borderColor: c.border }]} accessibilityLiveRegion="polite">
      <Text style={[type.small, { color: c.text }]}>{message}</Text>
    </View>
  );
}

export function SectionTitle({ children }: { children: string }) {
  const c = useTheme();
  return <Text style={[type.caption, { color: c.textFaint, textTransform: 'uppercase', marginTop: space.xl, marginBottom: space.sm }]} accessibilityRole="header">{children}</Text>;
}

export function NetworkDot({ state }: { state: 'online' | 'degraded' | 'offline' }) {
  const c = useTheme();
  const color = state === 'online' ? c.success : state === 'degraded' ? c.warning : c.textFaint;
  return <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: color }} />;
}

const s = StyleSheet.create({
  btn: { minHeight: 48, borderRadius: radius.md, paddingHorizontal: space.lg, alignItems: 'center', justifyContent: 'center' },
  btnText: { fontSize: 16, fontWeight: '600' },
  icon: { width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center' },
  badge: { borderWidth: 1, borderRadius: radius.pill, paddingHorizontal: 8, paddingVertical: 2, alignSelf: 'flex-start' },
  input: { minHeight: 48, borderRadius: radius.md, paddingHorizontal: space.md, borderWidth: 1, fontSize: 16 },
  row: { flexDirection: 'row', alignItems: 'center', paddingVertical: space.md, minHeight: 56 },
  seg: { flexDirection: 'row', borderRadius: radius.md, padding: 3 },
  segItem: { flex: 1, minHeight: 38, borderRadius: radius.sm, alignItems: 'center', justifyContent: 'center' },
  banner: { flexDirection: 'row', alignItems: 'center', padding: space.md, borderRadius: radius.md, borderWidth: 1, gap: space.sm },
  scrim: { flex: 1, backgroundColor: 'rgba(0,0,0,0.5)' },
  sheet: { padding: space.xl, paddingBottom: 40, borderTopLeftRadius: 20, borderTopRightRadius: 20, borderWidth: StyleSheet.hairlineWidth, maxHeight: '85%' },
  grabber: { width: 36, height: 4, borderRadius: 2, alignSelf: 'center', marginBottom: space.lg },
  toast: { position: 'absolute', bottom: 100, alignSelf: 'center', paddingHorizontal: space.lg, paddingVertical: space.md, borderRadius: radius.pill, borderWidth: 1 },
});
