// Collective AI design tokens. Dark-first; light theme mirrors the same roles.
import { createContext, useContext } from 'react';

export interface Palette {
  bg: string; // app background
  surface: string; // cards, sheets
  elevated: string; // inputs, popovers
  border: string;
  text: string;
  textMuted: string;
  textFaint: string;
  accent: string;
  accentText: string; // text on accent
  accentSoft: string; // tinted backgrounds
  violet: string;
  success: string;
  warning: string;
  danger: string;
  userBubble: string;
  codeBg: string;
}

export const dark: Palette = {
  bg: '#090B10',
  surface: '#10141D',
  elevated: '#171D29',
  border: '#232B3A',
  text: '#F5F7FA',
  textMuted: '#A2ADBC',
  textFaint: '#6B7686',
  accent: '#7C9CFF',
  accentText: '#0A0F1F',
  accentSoft: 'rgba(124,156,255,0.12)',
  violet: '#A58BFA',
  success: '#32C48D',
  warning: '#F4B860',
  danger: '#F16B75',
  userBubble: '#1B2232',
  codeBg: '#0D1118',
};

export const light: Palette = {
  bg: '#FAFBFC',
  surface: '#FFFFFF',
  elevated: '#F1F3F7',
  border: '#E3E7EE',
  text: '#0E1320',
  textMuted: '#556070',
  textFaint: '#8A94A3',
  accent: '#3F63E0',
  accentText: '#FFFFFF',
  accentSoft: 'rgba(63,99,224,0.09)',
  violet: '#7656E8',
  success: '#148A5E',
  warning: '#B26B00',
  danger: '#D0384A',
  userBubble: '#EEF1F7',
  codeBg: '#F3F5F9',
};

export const space = { xs: 4, sm: 8, md: 12, lg: 16, xl: 24, xxl: 32 } as const;
export const radius = { sm: 8, md: 12, lg: 16, pill: 999 } as const;
export const type = {
  title: { fontSize: 22, fontWeight: '600' as const, letterSpacing: -0.3 },
  heading: { fontSize: 17, fontWeight: '600' as const, letterSpacing: -0.2 },
  body: { fontSize: 16, lineHeight: 23 },
  small: { fontSize: 14, lineHeight: 20 },
  caption: { fontSize: 12, lineHeight: 16, letterSpacing: 0.2 },
  mono: { fontFamily: 'Menlo', fontSize: 13, lineHeight: 19 },
};

export const ThemeContext = createContext<Palette>(dark);
export const useTheme = () => useContext(ThemeContext);
