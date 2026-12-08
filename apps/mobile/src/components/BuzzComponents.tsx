import { Ionicons } from "@expo/vector-icons";
import { buzzGrid, buzzRadii, buzzTypography } from '@bubai/design-tokens';
import React, { memo } from 'react';
import { TextInput, type TextInputProps, type ButtonProps, Pressable, StyleSheet, Text, View, type ViewStyle } from 'react-native';
import { useBuzzTheme } from '../theme/ThemeProvider';

export const BuzzButton = memo(function BuzzButton({title, onPress, color, disabled, ...props}: ButtonProps) {
  const { colors } = useBuzzTheme();
  return <Pressable {...props} accessibilityRole="button" accessibilityLabel={props.accessibilityLabel ?? title}
    accessibilityState={{disabled}} disabled={disabled} onPress={onPress}
    style={({pressed}) => ({minHeight: 44, justifyContent: 'center', alignItems: 'center',
      borderRadius: buzzRadii.sm, paddingHorizontal: 12, backgroundColor: colors.surfaceContainerHigh, opacity: disabled ? 0.45 : pressed ? 0.75 : 1})}>
    <Text style={[buzzTypography.label, {color: color || colors.primary}]}>{title}</Text>
  </Pressable>;
});

export const BuzzInput = memo(function BuzzInput({style, ...props}: TextInputProps) {
  const { colors } = useBuzzTheme();
  return <TextInput placeholderTextColor={colors.onSurfaceVariant} {...props}
    style={[buzzTypography.body, {minHeight: 44, paddingHorizontal: 12, borderRadius: buzzRadii.sm,
      borderColor: colors.outline, borderWidth: StyleSheet.hairlineWidth, color: colors.onSurface, backgroundColor: colors.surfaceContainerLow}, style]}/>;
});

export const BuzzBadge = memo(function BuzzBadge({
  label,
  tone = 'neutral',
}: {
  label: string;
  tone?: 'neutral' | 'success' | 'warning' | 'danger';
}) {
  const { colors } = useBuzzTheme();
  const bg =
    tone === 'success'
      ? `${colors.success}22`
      : tone === 'warning'
        ? `${colors.warning}26`
        : tone === 'danger'
          ? colors.errorContainer
          : colors.surfaceContainerHigh;
  const fg =
    tone === 'success'
      ? colors.success
      : tone === 'warning'
        ? colors.warning
        : tone === 'danger'
          ? colors.error
          : colors.onSurfaceVariant;

  return (
    <View style={[styles.badge, { backgroundColor: bg }]}>
      <Text style={[buzzTypography.micro, { color: fg }]} numberOfLines={1}>
        {label}
      </Text>
    </View>
  );
});

export const BuzzCountBadge = memo(function BuzzCountBadge({ count }: { count: number }) {
  const { accent } = useBuzzTheme();
  if (count <= 0) return null;
  return (
    <View style={[styles.countBadge, { backgroundColor: accent.fill }]}>
      <Text style={[buzzTypography.micro, { color: accent.foreground }]}>
        {count > 99 ? '99+' : count}
      </Text>
    </View>
  );
});

export const BuzzSectionGroup = memo(function BuzzSectionGroup({
  title,
  collapsible = false,
  children,
  style,
}: {
  title?: string;
  collapsible?: boolean;
  children: React.ReactNode;
  style?: ViewStyle;
}) {
  const { colors } = useBuzzTheme();
  const [expanded, setExpanded] = React.useState(true);
  return (
    <View style={[styles.sectionWrap, style]}>
      {title && (collapsible ? <Pressable accessibilityRole="button" accessibilityState={{expanded}} onPress={() => setExpanded(!expanded)} style={{flexDirection:'row', alignItems:'center', minHeight:36, gap:6}}>
          <Text style={[buzzTypography.author,{color:colors.onSurfaceVariant}]}>{title}</Text><Ionicons name={expanded ? "chevron-down" : "chevron-forward"} size={14} color={colors.onSurfaceVariant} />
        </Pressable> : (
        <Text style={[buzzTypography.caption, styles.sectionTitle, { color: colors.onSurfaceVariant }]}>
          {title}
        </Text>
      ))}
      {expanded && <View
        style={[
          styles.sectionCard,
          {
            backgroundColor: colors.surfaceContainerLow,
            borderColor: colors.outline,
          },
        ]}
      >
        {children}
      </View>}
    </View>
  );
});

const styles = StyleSheet.create({
  badge: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: buzzRadii.pill,
    alignSelf: 'flex-start',
  },
  countBadge: {
    minWidth: 22,
    height: 22,
    paddingHorizontal: 6,
    borderRadius: 11,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sectionWrap: {
    gap: 6,
  },
  sectionTitle: {
    paddingHorizontal: buzzGrid.xxs,
    textTransform: 'uppercase',
    letterSpacing: 0.5,
  },
  sectionCard: {
    borderRadius: buzzRadii.card,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
});
