import { Ionicons } from '@expo/vector-icons';
import { useState } from 'react';
import { Keyboard, Pressable, Text, View } from 'react-native';
import { useBuzzTheme } from '@/theme/ThemeProvider';

export function CreationChoice<T extends string | number>({ id, label, options, value, select, disabled }: {
  id: string;
  label: string;
  options: readonly { value: T; label: string }[];
  value: T;
  select: (value: T) => void;
  disabled?: boolean;
}) {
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

export const channelDurations = [
  { value: 1800, label: '30 分钟' }, { value: 3600, label: '1 小时' }, { value: 21600, label: '6 小时' },
  { value: 43200, label: '12 小时' }, { value: 86400, label: '1 天' }, { value: 259200, label: '3 天' },
  { value: 604800, label: '7 天' }, { value: 1209600, label: '14 天' }, { value: 2592000, label: '30 天' },
];
