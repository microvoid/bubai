import { useRef, useState } from 'react';
import { Alert, Pressable, Text, TextInput, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import type { BubaiClient, Channel, Participant } from '@buzz-botmux/chat-client';
import { useBuzzTheme } from '../theme/ThemeProvider';
import { BuzzAvatar } from './BuzzAvatar';
import { useToast } from './CopyFeedback';

type Props = { client: BubaiClient; channel: Channel; participants: Participant[]; onOpen: (channel: Channel) => void };

export function DmMemberPicker({ client, channel, participants, onOpen }: Props) {
  const { colors } = useBuzzTheme();
  const toast = useToast();
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const members = new Set(channel.dmKey?.split('|'));
  async function submit(history: 'ask' | 'include' | 'start-new' = 'ask') {
    if (running.current || !selected.length) return;
    running.current = true;
    setBusy(true);
    try {
      const result = await client.addDmMembers(channel.id, selected, history);
      if (result.historyChoiceRequired) {
        Alert.alert('让新成员查看之前的消息吗？', '包含历史会分享已有消息。新建私聊会保留原会话。', [
          { text: '取消', style: 'cancel' },
          { text: '新建私聊', onPress: () => void submit('start-new') },
          { text: '包含历史', onPress: () => void submit('include') },
        ]);
      } else {
        onOpen(result.channel);
      }
    } catch (error) {
      toast(`添加成员失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      running.current = false;
      setBusy(false);
    }
  }
  const rows = participants.flatMap(person => {
    const key = (person.role === 'human' ? 'u:' : 'a:') + person.id;
    if (person.archived || members.has(key) || !person.name.toLowerCase().includes(query.trim().toLowerCase())) return [];
    const checked = selected.includes(key);
    return [<Pressable key={key} accessibilityRole="checkbox" accessibilityLabel={person.name}
      accessibilityState={{ checked, disabled: busy }} disabled={busy}
      onPress={() => setSelected(current => current.includes(key) ? current.filter(id => id !== key) : [...current, key])}
      style={{ flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 52 }}>
      <BuzzAvatar name={person.name} size={34} uri={person.avatarUrl} isAgent={person.role === 'agent'} />
      <Text style={{ flex: 1, color: colors.onSurface }}>{person.name}</Text>
      <Ionicons size={23} name={checked ? 'checkmark-circle' : 'ellipse-outline'} color={checked ? colors.primary : colors.onSurfaceVariant} />
    </Pressable>];
  });
  return <View style={{ gap: 16 }}>
    <TextInput value={query} onChangeText={setQuery} placeholder="搜索成员" accessibilityLabel="搜索成员"
      placeholderTextColor={colors.onSurfaceVariant} style={{ backgroundColor: colors.surface, color: colors.onSurface, padding: 12, borderRadius: 10 }} />
    {rows.length ? rows : <Text style={{ color: colors.onSurfaceVariant }}>没有可添加的成员</Text>}
    <Pressable accessibilityRole="button" accessibilityLabel="确认添加成员" disabled={busy || !selected.length}
      onPress={() => void submit()} style={{ opacity: busy || !selected.length ? 0.45 : 1, padding: 14, backgroundColor: colors.primary, borderRadius: 12 }}>
      <Text style={{ color: colors.onPrimary, fontWeight: '600', textAlign: 'center' }}>添加{selected.length ? ' ' + selected.length + ' 位成员' : '成员'}</Text>
    </Pressable>
  </View>;
}
