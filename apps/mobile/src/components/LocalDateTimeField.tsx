import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { StyleSheet, Text, TextInput, View } from 'react-native';
import type { WebView as WebViewType } from 'react-native-webview';
import { useBuzzTheme } from '@/theme/ThemeProvider';

function localValue(date: Date) {
  const two = (n: number) => String(n).padStart(2, '0');
  return date.getFullYear() + '-' + two(date.getMonth() + 1) + '-' + two(date.getDate()) + 'T' + two(date.getHours()) + ':' + two(date.getMinutes());
}

export function LocalDateTimeField({ label, initial, onChange }: {
  label: string; initial: number; onChange: (time: number | null) => void;
}) {
  const { t } = useTranslation();
  const { colors, mode } = useBuzzTheme();
  const dateTimeLabel = t('common:time.selectDateTime', 'Select date and time');
  const bounds = useMemo(() => {
    const now = new Date(), end = new Date(now);
    end.setFullYear(now.getFullYear() + 2);
    return { min: localValue(now), max: localValue(end), initial: localValue(new Date(initial)) };
  }, [initial]);
  const [value, setValue] = useState(bounds.initial);
  const [ready, setReady] = useState(false);
  const [typing, setTyping] = useState(false);
  const WebView = useMemo(() => {
    try { return require('react-native-webview').WebView as typeof WebViewType; } catch { return null; }
  }, []);
  const html = useMemo(() => ({ html: `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
    <meta name="color-scheme" content="${mode}"><body style="margin:0;background:${colors.surface};color:${colors.onSurface};font:16px -apple-system, sans-serif">
    <input aria-label="${dateTimeLabel.replace(/"/g, '&quot;')}" type="datetime-local" value="${bounds.initial}" min="${bounds.min}" max="${bounds.max}"
    style="display:block;margin-top:8px;padding:8px;font:inherit" oninput="window.ReactNativeWebView.postMessage(this.value)"><script>window.ReactNativeWebView.postMessage('ready')</script></body>` }), [bounds, colors, dateTimeLabel, mode]);
  const change = (next: string) => {
    setValue(next);
    const date = new Date(next);
    const valid = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(next) && localValue(date) === next && next <= bounds.max;
    onChange(valid ? date.getTime() : null);
  };
  return <>
    <Text style={{ color: colors.onSurfaceVariant, paddingVertical: 6 }}>{label}</Text>
    <View style={{ height: 58 }}>
      {WebView && !typing && <WebView source={html} originWhitelist={['*']} scrollEnabled={false}
        onShouldStartLoadWithRequest={request => request.url === 'about:blank' || request.url.startsWith('file://')}
        onMessage={event => event.nativeEvent.data === 'ready' ? setReady(true) : change(event.nativeEvent.data)}
        style={{ backgroundColor: colors.surface }} />}
      {(!ready || typing) && <TextInput accessibilityLabel={dateTimeLabel} onFocus={() => setTyping(true)}
        placeholder="YYYY-MM-DD HH:mm" value={value.replace('T', ' ')} onChangeText={text => change(text.replace(' ', 'T'))}
        style={[StyleSheet.absoluteFill, { color: colors.onSurface, backgroundColor: colors.surface, paddingVertical: 8 }]} />}
    </View>
  </>;
}
