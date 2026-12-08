import { Ionicons } from '@expo/vector-icons';
import { memo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Keyboard, Pressable, Text, View } from 'react-native';
import { mobileI18n } from '@/i18n';
import { useBuzzTheme } from '@/theme/ThemeProvider';

function CreationChoiceInner<T extends string | number>({ id, label, options, value, select, disabled }: {
  id: string;
  label: string;
  options: readonly { value: T; label: string }[];
  value: T;
  select: (value: T) => void;
  disabled?: boolean;
}) {
  useTranslation();
  const { colors } = useBuzzTheme();
  const [expanded, setExpanded] = useState(false);
  return (
    <View>
      <Pressable testID={id} accessibilityRole="button" disabled={disabled}
        accessibilityState={{ expanded, disabled }} onPress={() => { Keyboard.dismiss(); setExpanded(!expanded); }}
        style={{ minHeight: 48, flexDirection: 'row', alignItems: 'center', gap: 6 }}>
        <Text style={{ flex: 1, color: colors.onSurface }}>{label}</Text>
        <Text style={{ color: colors.onSurfaceVariant }}>{options.find(option => option.value === value)?.label}</Text>
        <Ionicons name="chevron-expand" size={16} color={colors.onSurfaceVariant} />
      </Pressable>
      {expanded && options.map(option => (
        <Pressable key={option.value} testID={id + '-' + option.value} accessibilityRole="radio"
          accessibilityState={{ checked: option.value === value }} disabled={disabled}
          onPress={() => { select(option.value); setExpanded(false); }}
          style={{ minHeight: 44, paddingHorizontal: 12, flexDirection: 'row', alignItems: 'center' }}>
          <Text style={{ flex: 1, color: colors.onSurface }}>{option.label}</Text>
          {option.value === value && <Ionicons name="checkmark" size={18} color={colors.onSurface} />}
        </Pressable>
      ))}
    </View>
  );
}

export const CreationChoice = memo(CreationChoiceInner) as typeof CreationChoiceInner;

export const channelDurations: ReadonlyArray<{ value: number; label: string }> = [
  { value: 1800, get label() { return mobileI18n.t('chat:channel.duration.minutes30', '30 minutes'); } },
  { value: 3600, get label() { return mobileI18n.t('chat:channel.duration.hours1', '1 hour'); } },
  { value: 21600, get label() { return mobileI18n.t('chat:channel.duration.hours6', '6 hours'); } },
  { value: 43200, get label() { return mobileI18n.t('chat:channel.duration.hours12', '12 hours'); } },
  { value: 86400, get label() { return mobileI18n.t('chat:channel.duration.days1', '1 day'); } },
  { value: 259200, get label() { return mobileI18n.t('chat:channel.duration.days3', '3 days'); } },
  { value: 604800, get label() { return mobileI18n.t('chat:channel.duration.days7', '7 days'); } },
  { value: 1209600, get label() { return mobileI18n.t('chat:channel.duration.days14', '14 days'); } },
  { value: 2592000, get label() { return mobileI18n.t('chat:channel.duration.days30', '30 days'); } },
];
