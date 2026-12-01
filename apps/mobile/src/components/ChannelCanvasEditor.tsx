import { useEffect, useRef, useState } from 'react';
import { Alert, Pressable, Text, TextInput, View } from 'react-native';
import type { BubaiClient, ChannelCanvas } from '@buzz-botmux/chat-client';
import { useBuzzTheme } from '../theme/ThemeProvider';
import { useToast } from './CopyFeedback';

export function ChannelCanvasEditor({ client, channelId, userId }: { client: BubaiClient; channelId: string; userId: string }) {
  const { colors } = useBuzzTheme();
  const toast = useToast();
  const [canvas, setCanvas] = useState<ChannelCanvas>();
  const [draft, setDraft] = useState<string | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [reload, setReload] = useState(0);
  const [saving, setSaving] = useState(false);
  const sending = useRef(false);
  useEffect(() => {
    let current = true;
    setCanvas(undefined);
    setDraft(null);
    setLoadError(false);
    client.getChannelCanvas(channelId, userId).then(result => {
      if (current) setCanvas(result);
    }).catch(() => { if (current) setLoadError(true); });
    return () => { current = false; };
  }, [client, channelId, userId, reload]);

  async function save(content: string) {
    if (sending.current || !canvas?.editable) return;
    sending.current = true;
    setSaving(true);
    try {
      setCanvas(await client.saveChannelCanvas(channelId, userId, content.trim(), canvas.revision));
      setDraft(null);
    } catch (err) {
      toast(`画布保存失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      sending.current = false;
      setSaving(false);
    }
  }

  function action(label: string, onPress: () => void, destructive = false, disabled = false) {
    return <Pressable accessibilityRole="button" disabled={disabled} onPress={onPress} style={{ paddingVertical: 10, opacity: disabled ? 0.5 : 1 }}>
      <Text style={{ color: destructive ? colors.error : colors.primary, fontWeight: '600' }}>{label}</Text>
    </Pressable>;
  }

  if (!canvas) return loadError
    ? action('重试加载画布', () => setReload(n => n + 1))
    : <Text style={{ color: colors.onSurfaceVariant }}>正在加载画布…</Text>;

  return <View style={{ padding: 16, gap: 4, borderRadius: 14, backgroundColor: colors.surfaceContainerHigh }}>
    {draft === null ? <>
      {canvas.content.length > 0 && <Text numberOfLines={4} style={{ color: colors.onSurface }}>{canvas.content}</Text>}
      {canvas.editable && action(canvas.content ? '编辑画布' : '添加画布', () => setDraft(canvas.content), false, saving)}
      {!canvas.editable && !canvas.content && <Text style={{ color: colors.onSurfaceVariant }}>暂无画布</Text>}
      {canvas.editable && !!canvas.content && action('移除画布', () => Alert.alert('移除频道画布？', undefined, [
        { text: '取消', style: 'cancel' }, { text: '移除', style: 'destructive', onPress: () => void save('') },
      ]), true, saving)}
    </> : <>
      <TextInput multiline autoFocus accessibilityLabel="Markdown 画布" placeholder="用 Markdown 编写画布内容…"
        placeholderTextColor={colors.onSurfaceVariant} value={draft} onChangeText={setDraft} editable={!saving}
        style={{ minHeight: 120, textAlignVertical: 'top', color: colors.onSurface }} />
      <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
        {action('取消编辑', () => setDraft(null), false, saving)}
        {action('保存画布', () => void save(draft), false, saving || draft.trim() === canvas.content)}
      </View>
    </>}
  </View>;
}
