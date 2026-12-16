import * as Haptics from 'expo-haptics';
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  AccessibilityInfo, Clipboard, Easing, Platform, StyleSheet, Text, View,
  useWindowDimensions,
} from 'react-native';
import Animated, {
  cancelAnimation,
  interpolate,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import { FullWindowOverlay } from 'react-native-screens';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Svg, { Path } from 'react-native-svg';
import {
  islandFrame,
  toastContour,
  toastSurface,
  type IslandFrame,
} from '../services/islandGeometry';
import { BUZZ_REANIMATED_EASING, useReduceMotion } from '../theme/motion';
import { useBuzzTheme } from '../theme/ThemeProvider';

export type ToastTone = 'info' | 'success' | 'error';

interface ToastNotice {
  id: number;
  message: string;
  tone: ToastTone;
}

interface ToastSnapshot {
  notice: ToastNotice | null;
  modalHostCount: number;
}

const enter = Easing.bezier(0.2, 1.1, 0.4, 1);

const ERROR_TONE_RE =
  /\b(?:fail(?:ed|ure)?|unable|cannot|can't|error)\b|\u5931\u8d25|\u65e0\u6cd5|\u672a\u80fd/i;

function inferToastTone(message: string, tone?: ToastTone): ToastTone {
  if (tone) return tone;
  return ERROR_TONE_RE.test(message) ? 'error' : 'info';
}

class ToastStore {
  private snapshot: ToastSnapshot = { notice: null, modalHostCount: 0 };
  private serial = 0;
  private listeners = new Set<() => void>();

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = () => this.snapshot;

  private emit() {
    for (const listener of this.listeners) {
      listener();
    }
  }

  show = (message: string, tone?: ToastTone) => {
    const resolvedTone = inferToastTone(message, tone);
    this.snapshot = {
      ...this.snapshot,
      notice: { id: ++this.serial, message, tone: resolvedTone },
    };
    this.emit();
    AccessibilityInfo.announceForAccessibility(message);
    if (resolvedTone === 'error') {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error).catch(() => {});
    } else if (resolvedTone === 'success') {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
    } else {
      void Haptics.selectionAsync().catch(() => {});
    }
  };

  dismiss = (id?: number) => {
    if (!this.snapshot.notice) return;
    if (id !== undefined && this.snapshot.notice.id !== id) return;
    this.snapshot = { ...this.snapshot, notice: null };
    this.emit();
  };

  registerModalHost = () => {
    this.snapshot = {
      ...this.snapshot,
      modalHostCount: this.snapshot.modalHostCount + 1,
    };
    this.emit();
    return () => {
      this.snapshot = {
        ...this.snapshot,
        modalHostCount: Math.max(0, this.snapshot.modalHostCount - 1),
      };
      this.emit();
    };
  };
}

const EMPTY_SNAPSHOT: ToastSnapshot = { notice: null, modalHostCount: 0 };
const noopSubscribe = () => () => {};
const getEmptySnapshot = () => EMPTY_SNAPSHOT;

const CopyContext = createContext<((value: string, message: string) => void) | null>(null);
const ToastContext = createContext<((message: string, tone?: ToastTone) => void) | null>(null);
const ToastStoreContext = createContext<ToastStore | null>(null);

export function useCopyFeedback() {
  const copy = useContext(CopyContext);
  if (!copy) throw new Error('CopyFeedbackProvider is missing');
  return copy;
}

export function useToast() {
  const toast = useContext(ToastContext);
  if (!toast) throw new Error('CopyFeedbackProvider is missing');
  return toast;
}

function useScreenReaderEnabled(): boolean {
  const [screenReader, setScreenReader] = useState(false);
  useEffect(() => {
    let active = true;
    const reader = AccessibilityInfo.addEventListener('screenReaderChanged', setScreenReader);
    void AccessibilityInfo.isScreenReaderEnabled().then((value) => {
      if (active) setScreenReader(value);
    });
    return () => {
      active = false;
      reader.remove();
    };
  }, []);
  return screenReader;
}

const RootToastRenderer = React.memo(function RootToastRenderer({ store }: { store: ToastStore }) {
  const { notice, modalHostCount } = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const reduceMotion = useReduceMotion();
  const screenReader = useScreenReaderEnabled();
  const noticeId = notice?.id;

  const handleDismiss = useCallback(() => {
    store.dismiss(noticeId);
  }, [noticeId, store]);

  const showAtRoot = Platform.OS !== 'android' || modalHostCount === 0;
  if (!showAtRoot || !notice) return null;

  const feedback = (
    <CopyToast
      key={notice.id}
      message={notice.message}
      reduceMotion={reduceMotion}
      screenReader={screenReader}
      dismiss={handleDismiss}
    />
  );

  return Platform.OS === 'ios' && !screenReader ? (
    <FullWindowOverlay>{feedback}</FullWindowOverlay>
  ) : (
    feedback
  );
});

/**
 * Renders the active toast inside an Android native Modal window so it is not
 * occluded behind the modal's separate Window layer. No-op on iOS (which uses FullWindowOverlay).
 */
export const ToastModalHost = React.memo(function ToastModalHost() {
  const store = useContext(ToastStoreContext);
  const isAndroid = Platform.OS === 'android' && store !== null;

  const { notice } = useSyncExternalStore(
    isAndroid ? store.subscribe : noopSubscribe,
    isAndroid ? store.getSnapshot : getEmptySnapshot,
  );
  const reduceMotion = useReduceMotion();
  const screenReader = useScreenReaderEnabled();
  const noticeId = notice?.id;

  const handleDismiss = useCallback(() => {
    store?.dismiss(noticeId);
  }, [noticeId, store]);

  useEffect(() => {
    if (!isAndroid || !store) return;
    return store.registerModalHost();
  }, [isAndroid, store]);

  if (!isAndroid || !notice) return null;

  return (
    <CopyToast
      key={notice.id}
      message={notice.message}
      reduceMotion={reduceMotion}
      screenReader={screenReader}
      dismiss={handleDismiss}
    />
  );
});

export function CopyFeedbackProvider({ children }: { children: React.ReactNode }) {
  const storeRef = useRef<ToastStore | null>(null);
  if (!storeRef.current) {
    storeRef.current = new ToastStore();
  }
  const store = storeRef.current;

  const showToast = useCallback(
    (message: string, tone?: ToastTone) => {
      store.show(message, tone);
    },
    [store],
  );

  const copy = useCallback(
    (value: string, message: string) => {
      Clipboard.setString(value);
      store.show(message, 'success');
    },
    [store],
  );

  return (
    <ToastStoreContext.Provider value={store}>
      <ToastContext.Provider value={showToast}>
        <CopyContext.Provider value={copy}>
          {children}
          <RootToastRenderer store={store} />
        </CopyContext.Provider>
      </ToastContext.Provider>
    </ToastStoreContext.Provider>
  );
}

function StandardToast({
  message,
  reduceMotion,
  screenReader,
  dismiss,
}: {
  message: string;
  reduceMotion: boolean;
  screenReader: boolean;
  dismiss: () => void;
}) {
  const { top } = useSafeAreaInsets();
  const { colors } = useBuzzTheme();
  const progress = useSharedValue(reduceMotion ? 1 : 0);
  const dismissRef = useRef(dismiss);
  dismissRef.current = dismiss;

  useEffect(() => {
    const hold = screenReader ? 6000 : 3000;
    let holdTimer: ReturnType<typeof setTimeout> | null = null;
    let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
    let dismissed = false;

    const finishDismiss = () => {
      if (dismissed) return;
      dismissed = true;
      dismissRef.current();
    };

    cancelAnimation(progress);
    if (reduceMotion) {
      progress.value = 1;
      holdTimer = setTimeout(finishDismiss, hold);
    } else {
      progress.value = 0;
      progress.value = withTiming(1, {
        duration: 240,
        easing: BUZZ_REANIMATED_EASING.sheetEnter,
      });
      holdTimer = setTimeout(() => {
        progress.value = withTiming(
          0,
          {
            duration: 200,
            easing: BUZZ_REANIMATED_EASING.sheetExit,
          },
          (finished) => {
            if (finished) {
              runOnJS(finishDismiss)();
            }
          },
        );
        fallbackTimer = setTimeout(finishDismiss, 290);
      }, 240 + hold);
    }

    return () => {
      cancelAnimation(progress);
      if (holdTimer) clearTimeout(holdTimer);
      if (fallbackTimer) clearTimeout(fallbackTimer);
    };
  }, [progress, reduceMotion, screenReader]);

  const animatedStyle = useAnimatedStyle(() => ({
    opacity: progress.value,
    transform: [
      { translateY: interpolate(progress.value, [0, 1], [-18, 0]) },
      { scale: interpolate(progress.value, [0, 1], [0.96, 1]) },
    ],
  }));

  return (
    <View pointerEvents="none" style={StyleSheet.absoluteFill} accessible={false}>
      <Animated.View
        testID="copy-toast-standard"
        style={[styles.line, { top: top + 8 }, animatedStyle]}
      >
        <View
          testID="copy-toast"
          accessibilityLiveRegion="polite"
          style={[
            styles.standardPill,
            { backgroundColor: colors.inverseSurface },
          ]}
        >
          <Text style={[styles.text, { color: colors.onInverseSurface }]}>
            {message}
          </Text>
        </View>
      </Animated.View>
    </View>
  );
}

function IslandMorphToast({
  frame,
  message,
  screenReader,
  dismiss,
}: {
  frame: IslandFrame;
  message: string;
  screenReader: boolean;
  dismiss: () => void;
}) {
  const { width } = useWindowDimensions();
  const { top } = useSafeAreaInsets();
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [motion, setMotion] = useState({ value: 0, exiting: false });
  const ready = size.width > 0 && size.height > 0;
  useEffect(() => {
    if (!ready) return;
    let tick = 0;
    let timer: ReturnType<typeof setTimeout>;
    const hold = screenReader ? 6000 : 3000;
    function animate(exiting: boolean) {
      const start = performance.now();
      const duration = (exiting ? 240 : 280) / 0.75;
      function step() {
        const elapsed = Math.min(1, (performance.now() - start) / duration);
        setMotion({ value: exiting ? 1 - elapsed : elapsed, exiting });
        if (elapsed < 1) tick = requestAnimationFrame(step);
        else if (exiting) dismiss();
        else timer = setTimeout(() => animate(true), hold);
      }
      step();
    }
    animate(false);
    return () => { cancelAnimationFrame(tick); clearTimeout(timer); };
  }, [ready, screenReader, dismiss]);

  const { value, exiting } = motion;
  const travel = exiting ? 1 - (1 - value) ** 2 : enter(value);
  const reveal = exiting ? value ** 3 : 1 - (1 - value) ** 3;
  const targetTop = top + 8;
  const surface = toastSurface(frame, size.width, size.height, targetTop, travel, reveal);
  const toastTop = surface.toast.centerY - size.height / 2;
  const textOpacity = exiting ? value * value : Math.max(0, Math.min(1, (value - 0.25) / 0.55));
  const drawing = surface.blend > 0.001;
  return (
    <View pointerEvents="none" style={StyleSheet.absoluteFill} accessible={false}>
      {drawing && ready && (
        <Svg width={width} height={Math.ceil(targetTop + size.height + 24)} style={styles.canvas}>
          <Path d={toastContour(surface, width / 2)} fill="#000" />
        </Svg>
      )}
      <View style={[styles.line, { top: toastTop }]} testID="copy-toast-island">
        <View
          accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
          onLayout={({ nativeEvent: { layout } }) =>
            setSize(old => old.width === layout.width && old.height === layout.height ? old : { width: layout.width, height: layout.height })
          }
          style={[styles.content, { opacity: 0 }]}
        >
          <Text style={styles.text}>{message}</Text>
        </View>
        {ready && (
          <View
            testID="copy-toast"
            accessibilityLiveRegion="polite"
            style={[styles.clip, {
              width: Math.min(size.height, size.width) * (1 - reveal) + size.width * reveal,
              height: size.height,
              backgroundColor: drawing || value === 0 ? 'transparent' : '#000',
            }]}
          >
            <View style={[styles.content, { width: size.width, maxWidth: undefined }]}>
              <Text style={[styles.text, { opacity: textOpacity }]}>{message}</Text>
            </View>
          </View>
        )}
      </View>
    </View>
  );
}

function CopyToast({ message, reduceMotion, screenReader, dismiss }: {
  message: string; reduceMotion: boolean; screenReader: boolean; dismiss: () => void;
}) {
  const { width, height } = useWindowDimensions();
  const { top } = useSafeAreaInsets();
  const frame = reduceMotion
    ? null
    : islandFrame({ width, height, topInset: top, iosPhone: Platform.OS === 'ios' && !Platform.isPad });
  if (frame !== null) {
    return (
      <IslandMorphToast
        frame={frame}
        message={message}
        screenReader={screenReader}
        dismiss={dismiss}
      />
    );
  }
  return (
    <StandardToast
      message={message}
      reduceMotion={reduceMotion}
      screenReader={screenReader}
      dismiss={dismiss}
    />
  );
}

const styles = StyleSheet.create({
  canvas: { position: 'absolute', left: 0, top: 0 },
  line: { position: 'absolute', left: 16, right: 16, alignItems: 'center' },
  content: { paddingHorizontal: 16, paddingVertical: 12, maxWidth: '100%' },
  standardPill: {
    paddingHorizontal: 16,
    paddingVertical: 12,
    maxWidth: '100%',
    borderRadius: 999,
  },
  clip: { position: 'absolute', alignItems: 'center', borderRadius: 999, overflow: 'hidden' },
  text: { fontSize: 14, lineHeight: 20, fontWeight: '600', textAlign: 'center', color: '#fff' },
});
