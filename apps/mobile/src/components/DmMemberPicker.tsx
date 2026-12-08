import { memo, useCallback, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert, Pressable, Text, TextInput, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import type { BubaiClient, Channel, Participant } from '@bubai/chat-client';
import { useBuzzTheme } from '../theme/ThemeProvider';
import { BuzzAvatar } from './BuzzAvatar';
import { useToast } from './CopyFeedback';

type Props = { client: BubaiClient; channel: Channel; participants: Participant[]; onOpen: (channel: Channel) => void };

const DmMemberRow = memo(function DmMemberRow({
  memberKey,
  person,
  checked,
  disabled,
  onToggle,
}: {
  memberKey: string;
  person: Participant;
  checked: boolean;
  disabled: boolean;
  onToggle: (key: string) => void;
}) {
  const { colors } = useBuzzTheme();
  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityLabel={person.name}
      accessibilityState={{ checked, disabled }}
      disabled={disabled}
      onPress={() => onToggle(memberKey)}
      style={{ flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 52 }}
    >
      <BuzzAvatar
        name={person.name}
        size={34}
        uri={person.avatarUrl}
        isAgent={person.role === 'agent'}
      />
      <Text style={{ flex: 1, color: colors.onSurface }}>{person.name}</Text>
      <Ionicons
        size={23}
        name={checked ? 'checkmark-circle' : 'ellipse-outline'}
        color={checked ? colors.primary : colors.onSurfaceVariant}
      />
    </Pressable>
  );
});

export const DmMemberPicker = memo(function DmMemberPicker({ client, channel, participants, onOpen }: Props) {
  const { t } = useTranslation();
  const { colors } = useBuzzTheme();
  const toast = useToast();
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const members = useMemo(() => new Set(channel.dmKey?.split('|')), [channel.dmKey]);
  const selectedSet = useMemo(() => new Set(selected), [selected]);
  const toggleMember = useCallback((key: string) => {
    setSelected((current) =>
      current.includes(key) ? current.filter((id) => id !== key) : [...current, key],
    );
  }, []);
  const candidates = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    const list: Array<{ key: string; person: Participant }> = [];
    for (let i = 0; i < participants.length; i += 1) {
      const person = participants[i];
      const key = (person.role === 'human' ? 'u:' : 'a:') + person.id;
      if (person.archived || members.has(key)) continue;
      if (normalized && !person.name.toLowerCase().includes(normalized)) continue;
      list.push({ key, person });
    }
    return list;
  }, [members, participants, query]);
  async function submit(history: 'ask' | 'include' | 'start-new' = 'ask') {
    if (running.current || !selected.length) return;
    running.current = true;
    setBusy(true);
    try {
      const result = await client.addDmMembers(channel.id, selected, history);
      if (result.historyChoiceRequired) {
        Alert.alert(
          t('chat:dm.addMembersHistoryTitle', 'Let new members see previous messages?'),
          t(
            'chat:dm.addMembersHistoryMessage',
            'Including history shares existing messages. Starting a new DM keeps the original conversation.',
          ),
          [
            { text: t('common:actions.cancel'), style: 'cancel' },
            { text: t('chat:dm.startNew', 'Start new DM'), onPress: () => void submit('start-new') },
            { text: t('chat:dm.includeHistory', 'Include history'), onPress: () => void submit('include') },
          ],
        );
      } else {
        onOpen(result.channel);
      }
    } catch (error) {
      toast(
        t('chat:dm.addMembersFailed', {
          defaultValue: 'Failed to add members: {error}',
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    } finally {
      running.current = false;
      setBusy(false);
    }
  }
  const searchPlaceholder = t('chat:dm.searchMembersPlaceholder', 'Search members');
  return <View style={{ gap: 16 }}>
    <TextInput value={query} onChangeText={setQuery} placeholder={searchPlaceholder} accessibilityLabel={searchPlaceholder}
      placeholderTextColor={colors.onSurfaceVariant} style={{ backgroundColor: colors.surface, color: colors.onSurface, padding: 12, borderRadius: 10 }} />
    {candidates.length ? (
      candidates.map(({ key, person }) => (
        <DmMemberRow
          key={key}
          memberKey={key}
          person={person}
          checked={selectedSet.has(key)}
          disabled={busy}
          onToggle={toggleMember}
        />
      ))
    ) : (
      <Text style={{ color: colors.onSurfaceVariant }}>
        {t('chat:dm.noMembersToAdd', 'No members available to add')}
      </Text>
    )}
    <Pressable accessibilityRole="button" accessibilityLabel={t('chat:dm.confirmAddMembers', 'Confirm adding members')} disabled={busy || !selected.length}
      onPress={() => void submit()} style={{ opacity: busy || !selected.length ? 0.45 : 1, padding: 14, backgroundColor: colors.primary, borderRadius: 12 }}>
      <Text style={{ color: colors.onPrimary, fontWeight: '600', textAlign: 'center' }}>
        {selected.length
          ? t('chat:dm.addMembersCount', {
              defaultValue: 'Add {count} members',
              count: selected.length,
            })
          : t('chat:dm.addMembers', 'Add members')}
      </Text>
    </Pressable>
  </View>;
});
