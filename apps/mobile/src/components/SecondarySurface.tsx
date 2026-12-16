import {
  buzzGrid,
  buzzRadii,
  buzzTypography,
} from '@bubai/design-tokens';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import React, {
  Fragment,
  isValidElement,
  memo,
  useCallback,
  useMemo,
  type ReactElement,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';
import {
  Pressable,
  StyleSheet,
  Text,
  View,
  type AccessibilityRole,
  type AccessibilityState,
  type PressableStateCallbackType,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { useBuzzTheme } from '@/theme/ThemeProvider';

export interface SecondaryTokens {
  pageBg: string;
  cardBg: string;
  rowPressedBg: string;
  sheetBg: string;
  sheetCardBg: string;
  segmentTrackBg: string;
  segmentActiveBg: string;
  inputBg: string;
  cardBorder: string;
  divider: string;
  inkPrimary: string;
  inkSecondary: string;
  primaryFill: string;
  primaryInk: string;
  dangerInk: string;
  dangerBg: string;
  statusOnline: string;
}

export function useSecondaryTokens(): SecondaryTokens {
  const { colors, mode } = useBuzzTheme();
  return useMemo<SecondaryTokens>(() => {
    const isDark = mode === 'dark';
    return {
      pageBg: colors.surface,
      cardBg: isDark ? colors.surfaceContainerLow : colors.surfaceContainerLowest,
      rowPressedBg: isDark ? colors.surfaceContainer : colors.surfaceContainerLow,
      sheetBg: isDark ? colors.surfaceContainerLow : colors.surface,
      sheetCardBg: isDark ? colors.surfaceContainer : colors.surfaceContainerLowest,
      segmentTrackBg: colors.surfaceContainerLow,
      segmentActiveBg: isDark ? colors.surfaceContainerHigh : colors.surfaceContainerLowest,
      inputBg: isDark ? colors.surfaceContainer : colors.surfaceContainerLow,
      cardBorder: colors.outlineVariant,
      divider: colors.outlineVariant,
      inkPrimary: colors.onSurface,
      inkSecondary: colors.onSurfaceVariant,
      primaryFill: colors.primary,
      primaryInk: colors.onPrimary,
      dangerInk: colors.error,
      dangerBg: colors.errorContainer,
      statusOnline: colors.success,
    };
  }, [colors, mode]);
}

const SEGMENT_HIT_SLOP = { top: 7, bottom: 7, left: 0, right: 0 } as const;
const SECTION_HEADER_HIT_SLOP = { top: 8, bottom: 8, left: 4, right: 4 } as const;

export interface SecondaryHeaderProps {
  variant?: 'back' | 'close';
  title?: string;
  subtitle?: string | null;
  titleSlot?: ReactNode;
  onLeftPress?: () => void;
  onBack?: () => void;
  leftTestID?: string;
  leftLabel?: string;
  rightAction?: ReactNode;
  actionIcon?: keyof typeof Ionicons.glyphMap;
  actionText?: string;
  actionLabel?: string;
  onAction?: () => void;
  actionTestID?: string;
  actionDisabled?: boolean;
  showBorder?: boolean;
  style?: StyleProp<ViewStyle>;
}

export const SecondaryHeader = memo(function SecondaryHeader({
  variant = 'back',
  title,
  subtitle,
  titleSlot,
  onLeftPress,
  onBack,
  leftTestID = 'workspace-back',
  leftLabel,
  rightAction,
  actionIcon,
  actionText,
  actionLabel,
  onAction,
  actionTestID,
  actionDisabled = false,
  showBorder = false,
  style,
}: SecondaryHeaderProps) {
  const { t } = useTranslation();
  const tokens = useSecondaryTokens();
  const handleLeft = onLeftPress ?? onBack;
  const resolvedLeftLabel =
    leftLabel ?? (variant === 'close' ? t('common:actions.close') : t('common:actions.back'));

  const dynamicStyles = useMemo(
    () => ({
      borderBottom: showBorder
        ? {
            borderBottomWidth: StyleSheet.hairlineWidth,
            borderBottomColor: tokens.divider,
          }
        : null,
      pressedCircle: { backgroundColor: tokens.rowPressedBg },
      titleColor: { color: tokens.inkPrimary },
      subtitleColor: { color: tokens.inkSecondary },
      actionTextColor: {
        color: actionDisabled ? tokens.inkSecondary : tokens.primaryFill,
      },
    }),
    [
      actionDisabled,
      showBorder,
      tokens.divider,
      tokens.inkPrimary,
      tokens.inkSecondary,
      tokens.primaryFill,
      tokens.rowPressedBg,
    ],
  );

  const renderLeftIcon = useCallback(
    ({ pressed }: PressableStateCallbackType) => (
      <View style={[styles.iconCircle, pressed && dynamicStyles.pressedCircle]}>
        <Ionicons
          name={variant === 'close' ? 'close' : 'chevron-back'}
          size={22}
          color={tokens.inkPrimary}
        />
      </View>
    ),
    [dynamicStyles.pressedCircle, tokens.inkPrimary, variant],
  );

  const renderRightIcon = useCallback(
    ({ pressed }: PressableStateCallbackType) => (
      <View
        style={[
          styles.iconCircle,
          pressed && !actionDisabled && dynamicStyles.pressedCircle,
        ]}
      >
        {actionIcon && (
          <Ionicons
            name={actionIcon}
            size={21}
            color={actionDisabled ? tokens.inkSecondary : tokens.inkPrimary}
          />
        )}
      </View>
    ),
    [
      actionDisabled,
      actionIcon,
      dynamicStyles.pressedCircle,
      tokens.inkPrimary,
      tokens.inkSecondary,
    ],
  );

  const renderRightText = useCallback(
    ({ pressed }: PressableStateCallbackType) => (
      <View
        style={[
          styles.textActionInner,
          pressed && !actionDisabled && dynamicStyles.pressedCircle,
        ]}
      >
        <Text
          style={[
            buzzTypography.titleSmall,
            dynamicStyles.actionTextColor,
            actionDisabled && styles.disabled,
          ]}
          numberOfLines={1}
        >
          {actionText ?? actionLabel}
        </Text>
      </View>
    ),
    [
      actionDisabled,
      actionLabel,
      actionText,
      dynamicStyles.actionTextColor,
      dynamicStyles.pressedCircle,
    ],
  );

  const hasRightShortcut = Boolean(onAction && (actionIcon || actionText || actionLabel));

  return (
    <View style={[styles.header, dynamicStyles.borderBottom, style]}>
      {handleLeft ? (
        <Pressable
          testID={leftTestID}
          accessibilityRole="button"
          accessibilityLabel={resolvedLeftLabel}
          onPress={handleLeft}
          style={styles.iconHitTarget}
        >
          {renderLeftIcon}
        </Pressable>
      ) : (
        <View style={styles.headerLeftSpacer} />
      )}

      <View style={styles.headerCenter}>
        {titleSlot ?? (
          <>
            {Boolean(title) && (
              <Text
                accessibilityRole="header"
                numberOfLines={1}
                style={[buzzTypography.channelTitle, dynamicStyles.titleColor]}
              >
                {title}
              </Text>
            )}
            {Boolean(subtitle) && (
              <Text
                numberOfLines={1}
                style={[buzzTypography.caption, dynamicStyles.subtitleColor]}
              >
                {subtitle}
              </Text>
            )}
          </>
        )}
      </View>

      {rightAction ??
        (hasRightShortcut ? (
          actionIcon ? (
            <Pressable
              testID={actionTestID}
              accessibilityRole="button"
              accessibilityLabel={actionLabel ?? actionText ?? t('common:actions.moreActions', 'More actions')}
              accessibilityState={{ disabled: actionDisabled }}
              disabled={actionDisabled}
              onPress={onAction}
              style={[styles.iconHitTarget, actionDisabled && styles.disabled]}
            >
              {renderRightIcon}
            </Pressable>
          ) : (
            <Pressable
              testID={actionTestID}
              accessibilityRole="button"
              accessibilityLabel={actionLabel ?? actionText}
              accessibilityState={{ disabled: actionDisabled }}
              disabled={actionDisabled}
              onPress={onAction}
              style={styles.textActionHitTarget}
            >
              {renderRightText}
            </Pressable>
          )
        ) : (
          <View style={styles.headerRightSpacer} />
        ))}
    </View>
  );
});

export interface SecondaryDividerProps {
  inset?: number;
}

export const SecondaryDivider = memo(function SecondaryDivider({
  inset = buzzGrid.xs,
}: SecondaryDividerProps) {
  const tokens = useSecondaryTokens();
  const dynamicStyle = useMemo(
    () => ({
      backgroundColor: tokens.divider,
      marginLeft: inset,
    }),
    [inset, tokens.divider],
  );
  return <View style={[styles.divider, dynamicStyle]} />;
});

function flattenRenderableChildren(nodes: ReactNode): ReactElement[] {
  const items: ReactElement[] = [];
  React.Children.forEach(nodes, (child) => {
    if (child === null || child === undefined || typeof child === 'boolean') {
      return;
    }
    if (isValidElement<{ children?: ReactNode }>(child)) {
      if (child.type === Fragment) {
        items.push(...flattenRenderableChildren(child.props.children));
      } else {
        items.push(child);
      }
    }
  });
  return items;
}

export interface SecondarySectionProps {
  title?: string;
  headerRight?: ReactNode;
  headerTestID?: string;
  headerAccessibilityLabel?: string;
  onHeaderPress?: () => void;
  inSheet?: boolean;
  dividerInset?: number;
  showDividers?: boolean;
  style?: StyleProp<ViewStyle>;
  cardStyle?: StyleProp<ViewStyle>;
  testID?: string;
  children: ReactNode;
}

export const SecondarySection = memo(function SecondarySection({
  title,
  headerRight,
  headerTestID,
  headerAccessibilityLabel,
  onHeaderPress,
  inSheet = false,
  dividerInset = buzzGrid.xs,
  showDividers = true,
  style,
  cardStyle,
  testID,
  children,
}: SecondarySectionProps) {
  const tokens = useSecondaryTokens();
  const items = flattenRenderableChildren(children);

  const dynamicStyles = useMemo(
    () => ({
      labelColor: { color: tokens.inkSecondary },
      card: {
        backgroundColor: inSheet ? tokens.sheetCardBg : tokens.cardBg,
        borderColor: tokens.cardBorder,
      },
    }),
    [inSheet, tokens.cardBg, tokens.cardBorder, tokens.inkSecondary, tokens.sheetCardBg],
  );

  const headerRowStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      styles.sectionHeaderRow,
      styles.sectionHeaderPressable,
      pressed && styles.pressedFade,
    ],
    [],
  );

  if (items.length === 0 && !title && !headerRight) {
    return null;
  }

  return (
    <View testID={testID} style={style}>
      {(Boolean(title) || Boolean(headerRight)) &&
        (onHeaderPress ? (
          <Pressable
            testID={headerTestID}
            accessibilityRole="button"
            accessibilityLabel={headerAccessibilityLabel ?? title}
            onPress={onHeaderPress}
            hitSlop={SECTION_HEADER_HIT_SLOP}
            style={headerRowStyle}
          >
            {Boolean(title) && (
              <Text
                numberOfLines={1}
                style={[buzzTypography.sectionLabel, styles.sectionTitle, dynamicStyles.labelColor]}
              >
                {title}
              </Text>
            )}
            <View style={styles.sectionHeaderRight}>
              {headerRight}
              <Ionicons
                name="chevron-forward"
                size={14}
                color={tokens.inkSecondary}
                style={styles.chevron}
              />
            </View>
          </Pressable>
        ) : (
          <View testID={headerTestID} style={styles.sectionHeaderRow}>
            {Boolean(title) && (
              <Text
                numberOfLines={1}
                style={[buzzTypography.sectionLabel, styles.sectionTitle, dynamicStyles.labelColor]}
              >
                {title}
              </Text>
            )}
            {Boolean(headerRight) && (
              <View style={styles.sectionHeaderRight}>{headerRight}</View>
            )}
          </View>
        ))}

      {items.length > 0 && (
        <View style={[styles.card, dynamicStyles.card, cardStyle]}>
          {items.map((child, index) => {
            const prev = index > 0 ? items[index - 1] : null;
            const needsDivider =
              showDividers &&
              index > 0 &&
              child.type !== SecondaryDivider &&
              prev?.type !== SecondaryDivider;
            const itemKey = child.key ?? `sec-item-${index}`;
            return (
              <Fragment key={itemKey}>
                {needsDivider && <SecondaryDivider inset={dividerInset} />}
                {child}
              </Fragment>
            );
          })}
        </View>
      )}
    </View>
  );
});

export interface SecondaryRowProps {
  title: string;
  subtitle?: string | null;
  subtitleLines?: number;
  titleWeight?: 'medium' | 'semibold';
  titleTone?: 'primary' | 'secondary';
  value?: string | null;
  valueTabular?: boolean;
  icon?: keyof typeof Ionicons.glyphMap;
  iconColor?: string;
  leading?: ReactNode;
  trailing?: ReactNode;
  trailingIcon?: keyof typeof Ionicons.glyphMap;
  trailingIconColor?: string;
  showChevron?: boolean;
  destructive?: boolean;
  disabled?: boolean;
  selected?: boolean;
  tall?: boolean;
  onPress?: () => void;
  onLongPress?: () => void;
  testID?: string;
  accessibilityLabel?: string;
  accessibilityHint?: string;
  accessibilityRole?: AccessibilityRole;
  accessibilityState?: AccessibilityState;
  style?: StyleProp<ViewStyle>;
}

export const SecondaryRow = memo(function SecondaryRow({
  title,
  subtitle,
  subtitleLines = 1,
  titleWeight = 'medium',
  titleTone = 'primary',
  value,
  valueTabular = false,
  icon,
  iconColor,
  leading,
  trailing,
  trailingIcon,
  trailingIconColor,
  showChevron,
  destructive = false,
  disabled = false,
  selected,
  tall,
  onPress,
  onLongPress,
  testID,
  accessibilityLabel,
  accessibilityHint,
  accessibilityRole,
  accessibilityState,
  style,
}: SecondaryRowProps) {
  const tokens = useSecondaryTokens();
  const isInteractive = Boolean(onPress || onLongPress);
  const isTall = tall ?? (Boolean(subtitle) || Boolean(leading));
  const shouldShowChevron =
    showChevron !== undefined
      ? showChevron
      : isInteractive && !trailingIcon;

  const resolvedTitleColor = destructive
    ? tokens.dangerInk
    : titleTone === 'secondary'
      ? tokens.inkSecondary
      : tokens.inkPrimary;
  const resolvedIconColor = destructive
    ? tokens.dangerInk
    : (iconColor ?? tokens.inkSecondary);
  const resolvedTrailingIconColor = trailingIconColor ?? tokens.inkSecondary;

  const dynamicStyles = useMemo(
    () => ({
      pressed: { backgroundColor: tokens.rowPressedBg },
      title: { color: resolvedTitleColor },
      subtitle: { color: tokens.inkSecondary },
      value: { color: tokens.inkSecondary },
    }),
    [resolvedTitleColor, tokens.inkSecondary, tokens.rowPressedBg],
  );

  const mergedAccessibilityState = useMemo<AccessibilityState | undefined>(() => {
    if (
      accessibilityState === undefined &&
      !disabled &&
      selected === undefined
    ) {
      return undefined;
    }
    return {
      ...accessibilityState,
      ...(disabled ? { disabled: true } : {}),
      ...(selected !== undefined ? { selected } : {}),
    };
  }, [accessibilityState, disabled, selected]);

  const rowPressableStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      styles.row,
      isTall && styles.rowTall,
      pressed && !disabled && dynamicStyles.pressed,
      disabled && styles.disabled,
      style,
    ],
    [disabled, dynamicStyles.pressed, isTall, style],
  );

  const content = (
    <>
      {leading ??
        (icon ? (
          <Ionicons
            name={icon}
            size={18}
            color={resolvedIconColor}
            style={styles.rowLeadingIcon}
          />
        ) : null)}

      <View style={styles.rowTextWrap}>
        <Text
          numberOfLines={1}
          style={[
            titleWeight === 'semibold'
              ? buzzTypography.titleSmall
              : styles.rowTitleMedium,
            dynamicStyles.title,
          ]}
        >
          {title}
        </Text>
        {Boolean(subtitle) && (
          <Text
            numberOfLines={subtitleLines}
            style={[buzzTypography.bodySmall, dynamicStyles.subtitle]}
          >
            {subtitle}
          </Text>
        )}
      </View>

      {Boolean(value) && (
        <Text
          numberOfLines={1}
          style={[
            buzzTypography.bodySmall,
            styles.rowValue,
            valueTabular && styles.tabularNums,
            dynamicStyles.value,
          ]}
        >
          {value}
        </Text>
      )}

      {trailing}

      {trailingIcon ? (
        <Ionicons
          name={trailingIcon}
          size={18}
          color={resolvedTrailingIconColor}
        />
      ) : shouldShowChevron ? (
        <Ionicons
          name="chevron-forward"
          size={16}
          color={tokens.inkSecondary}
          style={styles.chevron}
        />
      ) : null}
    </>
  );

  if (!isInteractive) {
    return (
      <View
        testID={testID}
        accessibilityLabel={accessibilityLabel}
        style={[styles.row, isTall && styles.rowTall, disabled && styles.disabled, style]}
      >
        {content}
      </View>
    );
  }

  return (
    <Pressable
      testID={testID}
      accessibilityRole={accessibilityRole ?? 'button'}
      accessibilityLabel={accessibilityLabel}
      accessibilityHint={accessibilityHint}
      accessibilityState={mergedAccessibilityState}
      disabled={disabled}
      onPress={onPress}
      onLongPress={onLongPress}
      style={rowPressableStyle}
    >
      {content}
    </Pressable>
  );
});

export interface SecondarySegmentOption<T extends string = string> {
  id: T;
  label: string;
  count?: number;
  testID?: string;
  accessibilityLabel?: string;
}

export interface SecondarySegmentedBarProps<T extends string = string> {
  variant: 'segmented' | 'underline';
  options: readonly SecondarySegmentOption<T>[];
  value: T;
  onChange: (next: T) => void;
  disabled?: boolean;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

interface SegmentItemProps<T extends string> {
  option: SecondarySegmentOption<T>;
  selected: boolean;
  variant: 'segmented' | 'underline';
  disabled: boolean;
  onSelect: (id: T) => void;
  tokens: SecondaryTokens;
}

function SegmentItemInner<T extends string>({
  option,
  selected,
  variant,
  disabled,
  onSelect,
  tokens,
}: SegmentItemProps<T>) {
  const handlePress = useCallback(() => {
    if (disabled) return;
    if (!selected) {
      void Haptics.selectionAsync().catch(() => {});
    }
    onSelect(option.id);
  }, [disabled, onSelect, option.id, selected]);

  const dynamicStyles = useMemo(
    () => ({
      activeSegment: {
        backgroundColor: tokens.segmentActiveBg,
        borderColor: tokens.cardBorder,
      },
      pressedBg: { backgroundColor: tokens.rowPressedBg },
      labelColor: {
        color: selected ? tokens.inkPrimary : tokens.inkSecondary,
      },
      countColor: { color: tokens.inkSecondary },
      underlineBar: { backgroundColor: tokens.primaryFill },
    }),
    [
      selected,
      tokens.cardBorder,
      tokens.inkPrimary,
      tokens.inkSecondary,
      tokens.primaryFill,
      tokens.rowPressedBg,
      tokens.segmentActiveBg,
    ],
  );

  const accessibilityState = useMemo<AccessibilityState>(
    () => ({ selected, disabled }),
    [disabled, selected],
  );

  const segmentedPressableStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      styles.segmentItem,
      selected && styles.segmentItemActive,
      selected && dynamicStyles.activeSegment,
      !selected && pressed && !disabled && styles.pressedFade,
    ],
    [disabled, dynamicStyles.activeSegment, selected],
  );

  const underlinePressableStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      styles.underlineItem,
      pressed && !disabled && dynamicStyles.pressedBg,
    ],
    [disabled, dynamicStyles.pressedBg],
  );

  if (variant === 'segmented') {
    return (
      <Pressable
        testID={option.testID}
        accessibilityRole="button"
        accessibilityLabel={option.accessibilityLabel}
        accessibilityState={accessibilityState}
        disabled={disabled}
        hitSlop={SEGMENT_HIT_SLOP}
        onPress={handlePress}
        style={segmentedPressableStyle}
      >
        <Text
          numberOfLines={1}
          style={[
            selected ? styles.segmentLabelActive : styles.segmentLabelIdle,
            dynamicStyles.labelColor,
          ]}
        >
          {option.label}
        </Text>
        {option.count !== undefined && (
          <Text style={[buzzTypography.micro, dynamicStyles.countColor]}>
            {option.count}
          </Text>
        )}
      </Pressable>
    );
  }

  return (
    <Pressable
      testID={option.testID}
      accessibilityRole="tab"
      accessibilityLabel={option.accessibilityLabel}
      accessibilityState={accessibilityState}
      disabled={disabled}
      onPress={handlePress}
      style={underlinePressableStyle}
    >
      <Text
        numberOfLines={1}
        style={[
          selected ? styles.underlineLabelActive : styles.underlineLabelIdle,
          dynamicStyles.labelColor,
        ]}
      >
        {option.label}
      </Text>
      {option.count !== undefined && (
        <Text style={[buzzTypography.micro, dynamicStyles.countColor]}>
          {option.count}
        </Text>
      )}
      {selected && <View style={[styles.underlineIndicator, dynamicStyles.underlineBar]} />}
    </Pressable>
  );
}

const SegmentItem = memo(SegmentItemInner) as typeof SegmentItemInner;

function SecondarySegmentedBarInner<T extends string>({
  variant,
  options,
  value,
  onChange,
  disabled = false,
  style,
  testID,
}: SecondarySegmentedBarProps<T>) {
  const tokens = useSecondaryTokens();

  const dynamicStyles = useMemo(
    () => ({
      track: { backgroundColor: tokens.segmentTrackBg },
      underlineTrack: { borderBottomColor: tokens.divider },
    }),
    [tokens.divider, tokens.segmentTrackBg],
  );

  if (variant === 'segmented') {
    return (
      <View
        testID={testID}
        style={[styles.segmentOuter, disabled && styles.disabled, style]}
      >
        <View style={[styles.segmentTrack, dynamicStyles.track]}>
          {options.map((option) => (
            <SegmentItem
              key={option.id}
              option={option}
              selected={option.id === value}
              variant="segmented"
              disabled={disabled}
              onSelect={onChange}
              tokens={tokens}
            />
          ))}
        </View>
      </View>
    );
  }

  return (
    <View
      testID={testID}
      accessibilityRole="tablist"
      style={[
        styles.underlineTrack,
        dynamicStyles.underlineTrack,
        disabled && styles.disabled,
        style,
      ]}
    >
      {options.map((option) => (
        <SegmentItem
          key={option.id}
          option={option}
          selected={option.id === value}
          variant="underline"
          disabled={disabled}
          onSelect={onChange}
          tokens={tokens}
        />
      ))}
    </View>
  );
}

export const SecondarySegmentedBar = memo(
  SecondarySegmentedBarInner,
) as typeof SecondarySegmentedBarInner;

export interface SecondaryEmptyStateProps {
  icon: keyof typeof Ionicons.glyphMap;
  title: string;
  description?: string;
  actionLabel?: string;
  onAction?: () => void;
  actionVariant?: 'primary' | 'secondary';
  actionTestID?: string;
  actionDisabled?: boolean;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

export const SecondaryEmptyState = memo(function SecondaryEmptyState({
  icon,
  title,
  description,
  actionLabel,
  onAction,
  actionVariant = 'primary',
  actionTestID,
  actionDisabled = false,
  style,
  testID,
}: SecondaryEmptyStateProps) {
  const tokens = useSecondaryTokens();

  const dynamicStyles = useMemo(
    () => ({
      iconBg: { backgroundColor: tokens.rowPressedBg },
      titleColor: { color: tokens.inkPrimary },
      descColor: { color: tokens.inkSecondary },
      actionBtn:
        actionVariant === 'primary'
          ? { backgroundColor: tokens.primaryFill }
          : {
              backgroundColor: tokens.cardBg,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: tokens.cardBorder,
            },
      actionText: {
        color: actionVariant === 'primary' ? tokens.primaryInk : tokens.inkPrimary,
      },
    }),
    [
      actionVariant,
      tokens.cardBg,
      tokens.cardBorder,
      tokens.inkPrimary,
      tokens.inkSecondary,
      tokens.primaryFill,
      tokens.primaryInk,
      tokens.rowPressedBg,
    ],
  );

  const actionPressableStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      styles.emptyAction,
      dynamicStyles.actionBtn,
      actionDisabled && styles.disabled,
      pressed && !actionDisabled && styles.pressedFade,
    ],
    [actionDisabled, dynamicStyles.actionBtn],
  );

  return (
    <View testID={testID} style={[styles.emptyRoot, style]}>
      <View style={[styles.emptyIconCircle, dynamicStyles.iconBg]}>
        <Ionicons name={icon} size={20} color={tokens.inkSecondary} />
      </View>
      <Text style={[buzzTypography.titleSmall, styles.emptyText, dynamicStyles.titleColor]}>
        {title}
      </Text>
      {Boolean(description) && (
        <Text
          style={[
            buzzTypography.bodySmall,
            styles.emptyText,
            styles.emptyDescription,
            dynamicStyles.descColor,
          ]}
        >
          {description}
        </Text>
      )}
      {Boolean(actionLabel && onAction) && (
        <Pressable
          testID={actionTestID}
          accessibilityRole="button"
          accessibilityLabel={actionLabel}
          accessibilityState={{ disabled: actionDisabled }}
          disabled={actionDisabled}
          onPress={onAction}
          style={actionPressableStyle}
        >
          <Text style={[buzzTypography.label, dynamicStyles.actionText]}>
            {actionLabel}
          </Text>
        </Pressable>
      )}
    </View>
  );
});

export interface SecondarySheetHeaderProps {
  title?: string;
  statusBadge?: ReactNode;
  onBack?: () => void;
  backLabel?: string;
  onClose?: () => void;
  closeTestID?: string;
  closeLabel?: string;
  rightAction?: ReactNode;
  actionIcon?: keyof typeof Ionicons.glyphMap;
  actionText?: string;
  actionLabel?: string;
  actionTestID?: string;
  actionDisabled?: boolean;
  onAction?: () => void;
  showBorder?: boolean;
  style?: StyleProp<ViewStyle>;
}

export const SecondarySheetHeader = memo(function SecondarySheetHeader({
  title,
  statusBadge,
  onBack,
  backLabel,
  onClose,
  closeTestID = 'sheet-close',
  closeLabel,
  rightAction,
  actionIcon,
  actionText,
  actionLabel,
  actionTestID,
  actionDisabled = false,
  onAction,
  showBorder = true,
  style,
}: SecondarySheetHeaderProps) {
  const { t } = useTranslation();
  const tokens = useSecondaryTokens();
  const resolvedBackLabel = backLabel ?? t('common:actions.back');
  const resolvedCloseLabel = closeLabel ?? t('common:actions.close');

  const dynamicStyles = useMemo(
    () => ({
      border: showBorder
        ? {
            borderBottomWidth: StyleSheet.hairlineWidth,
            borderBottomColor: tokens.divider,
          }
        : null,
      titleColor: { color: tokens.inkPrimary },
      pressedCircle: { backgroundColor: tokens.rowPressedBg },
      actionTextColor: {
        color: actionDisabled ? tokens.inkSecondary : tokens.primaryFill,
      },
    }),
    [
      actionDisabled,
      showBorder,
      tokens.divider,
      tokens.inkPrimary,
      tokens.inkSecondary,
      tokens.primaryFill,
      tokens.rowPressedBg,
    ],
  );

  const renderBackIcon = useCallback(
    ({ pressed }: PressableStateCallbackType) => (
      <View style={[styles.iconCircle, pressed && dynamicStyles.pressedCircle]}>
        <Ionicons name="chevron-back" size={20} color={tokens.inkPrimary} />
      </View>
    ),
    [dynamicStyles.pressedCircle, tokens.inkPrimary],
  );

  const renderCloseIcon = useCallback(
    ({ pressed }: PressableStateCallbackType) => (
      <View style={[styles.iconCircle, pressed && dynamicStyles.pressedCircle]}>
        <Ionicons name="close" size={20} color={tokens.inkSecondary} />
      </View>
    ),
    [dynamicStyles.pressedCircle, tokens.inkSecondary],
  );

  const renderActionIcon = useCallback(
    ({ pressed }: PressableStateCallbackType) => (
      <View
        style={[
          styles.iconCircle,
          pressed && !actionDisabled && dynamicStyles.pressedCircle,
        ]}
      >
        {actionIcon && (
          <Ionicons
            name={actionIcon}
            size={21}
            color={actionDisabled ? tokens.inkSecondary : tokens.primaryFill}
          />
        )}
      </View>
    ),
    [
      actionDisabled,
      actionIcon,
      dynamicStyles.pressedCircle,
      tokens.inkSecondary,
      tokens.primaryFill,
    ],
  );

  const renderActionText = useCallback(
    ({ pressed }: PressableStateCallbackType) => (
      <View
        style={[
          styles.textActionInner,
          pressed && !actionDisabled && dynamicStyles.pressedCircle,
        ]}
      >
        <Text
          numberOfLines={1}
          style={[
            buzzTypography.titleSmall,
            dynamicStyles.actionTextColor,
            actionDisabled && styles.disabled,
          ]}
        >
          {actionText ?? actionLabel}
        </Text>
      </View>
    ),
    [
      actionDisabled,
      actionLabel,
      actionText,
      dynamicStyles.actionTextColor,
      dynamicStyles.pressedCircle,
    ],
  );

  const hasRightShortcut = Boolean(onAction && (actionIcon || actionText || actionLabel));

  return (
    <View style={[styles.sheetHeader, dynamicStyles.border, style]}>
      <View style={styles.sheetHeaderLeft}>
        {onBack && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={resolvedBackLabel}
            onPress={onBack}
            style={styles.sheetBackHitTarget}
          >
            {renderBackIcon}
          </Pressable>
        )}
        {Boolean(title) && (
          <Text
            accessibilityRole="header"
            numberOfLines={1}
            style={[buzzTypography.channelTitle, styles.sheetHeaderTitle, dynamicStyles.titleColor]}
          >
            {title}
          </Text>
        )}
        {statusBadge}
      </View>

      {rightAction ??
        (hasRightShortcut ? (
          actionIcon ? (
            <Pressable
              testID={actionTestID}
              accessibilityRole="button"
              accessibilityLabel={actionLabel ?? actionText}
              accessibilityState={{ disabled: actionDisabled }}
              disabled={actionDisabled}
              onPress={onAction}
              style={[styles.sheetRightIconHitTarget, actionDisabled && styles.disabled]}
            >
              {renderActionIcon}
            </Pressable>
          ) : (
            <Pressable
              testID={actionTestID}
              accessibilityRole="button"
              accessibilityLabel={actionLabel ?? actionText}
              accessibilityState={{ disabled: actionDisabled }}
              disabled={actionDisabled}
              onPress={onAction}
              style={styles.sheetRightTextHitTarget}
            >
              {renderActionText}
            </Pressable>
          )
        ) : onClose ? (
          <Pressable
            testID={closeTestID}
            accessibilityRole="button"
            accessibilityLabel={resolvedCloseLabel}
            onPress={onClose}
            style={styles.sheetRightIconHitTarget}
          >
            {renderCloseIcon}
          </Pressable>
        ) : null)}
    </View>
  );
});

const styles = StyleSheet.create({
  header: {
    minHeight: 52,
    paddingHorizontal: buzzGrid.xxs,
    paddingVertical: 4,
    flexDirection: 'row',
    alignItems: 'center',
  },
  headerLeftSpacer: {
    width: buzzGrid.xxs,
  },
  headerRightSpacer: {
    width: buzzGrid.xxs,
  },
  headerCenter: {
    flex: 1,
    justifyContent: 'center',
    paddingHorizontal: buzzGrid.half,
  },
  iconHitTarget: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  iconCircle: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  textActionHitTarget: {
    minWidth: 44,
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  textActionInner: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: buzzRadii.xs,
    alignItems: 'center',
    justifyContent: 'center',
  },
  divider: {
    height: StyleSheet.hairlineWidth,
  },
  sectionHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: buzzGrid.half,
    marginBottom: 6,
  },
  sectionHeaderPressable: {
    minHeight: 28,
  },
  sectionTitle: {
    flexShrink: 1,
    fontVariant: ['tabular-nums'],
  },
  sectionHeaderRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  card: {
    borderRadius: buzzRadii.md,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  row: {
    minHeight: 48,
    paddingHorizontal: buzzGrid.xs,
    paddingVertical: 11,
    flexDirection: 'row',
    alignItems: 'center',
    gap: buzzGrid.twelve,
  },
  rowTall: {
    minHeight: 56,
  },
  rowLeadingIcon: {
    width: 20,
    textAlign: 'center',
  },
  rowTextWrap: {
    flex: 1,
    gap: 2,
  },
  rowTitleMedium: {
    fontSize: buzzTypography.body.fontSize,
    lineHeight: buzzTypography.body.lineHeight,
    fontWeight: '500',
  },
  rowValue: {
    flexShrink: 1,
    maxWidth: '46%',
    textAlign: 'right',
  },
  tabularNums: {
    fontVariant: ['tabular-nums'],
  },
  chevron: {
    opacity: 0.5,
  },
  disabled: {
    opacity: 0.45,
  },
  pressedFade: {
    opacity: 0.72,
  },
  segmentOuter: {
    minHeight: 44,
    justifyContent: 'center',
  },
  segmentTrack: {
    minHeight: 36,
    padding: 3,
    borderRadius: buzzRadii.sm,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
  },
  segmentItem: {
    flex: 1,
    minHeight: 30,
    paddingVertical: 4,
    borderRadius: buzzRadii.xs,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
    paddingHorizontal: 6,
  },
  segmentItemActive: {
    borderWidth: StyleSheet.hairlineWidth,
  },
  segmentLabelActive: {
    fontSize: buzzTypography.label.fontSize,
    lineHeight: buzzTypography.label.lineHeight,
    fontWeight: '600',
  },
  segmentLabelIdle: {
    fontSize: buzzTypography.label.fontSize,
    lineHeight: buzzTypography.label.lineHeight,
    fontWeight: '500',
  },
  underlineTrack: {
    flexDirection: 'row',
    alignItems: 'stretch',
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  underlineItem: {
    flex: 1,
    minHeight: 44,
    paddingHorizontal: buzzGrid.xxs,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
  },
  underlineLabelActive: {
    fontSize: buzzTypography.filter.fontSize,
    lineHeight: buzzTypography.filter.lineHeight,
    fontWeight: '600',
  },
  underlineLabelIdle: {
    fontSize: buzzTypography.filter.fontSize,
    lineHeight: buzzTypography.filter.lineHeight,
    fontWeight: '500',
  },
  underlineIndicator: {
    position: 'absolute',
    bottom: 0,
    left: 12,
    right: 12,
    height: 2,
    borderRadius: 1,
  },
  emptyRoot: {
    paddingVertical: buzzGrid.xl,
    paddingHorizontal: buzzGrid.sm,
    alignItems: 'center',
    gap: buzzGrid.xxs,
  },
  emptyIconCircle: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: buzzGrid.half,
  },
  emptyText: {
    textAlign: 'center',
  },
  emptyDescription: {
    maxWidth: 280,
  },
  emptyAction: {
    minHeight: 44,
    paddingHorizontal: 20,
    borderRadius: buzzRadii.sm,
    marginTop: buzzGrid.xxs,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sheetHeader: {
    minHeight: 44,
    paddingHorizontal: buzzGrid.xs,
    paddingVertical: 4,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: buzzGrid.xxs,
  },
  sheetHeaderLeft: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: buzzGrid.xxs,
  },
  sheetHeaderTitle: {
    flexShrink: 1,
  },
  sheetBackHitTarget: {
    width: 44,
    height: 44,
    marginLeft: -12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sheetRightIconHitTarget: {
    width: 44,
    height: 44,
    marginRight: -10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sheetRightTextHitTarget: {
    minWidth: 44,
    minHeight: 44,
    marginRight: -8,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
