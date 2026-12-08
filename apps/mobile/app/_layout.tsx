import { CopyFeedbackProvider, useToast } from '@/components/CopyFeedback';
import { I18nProvider } from '@/i18n';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { useFonts } from 'expo-font';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import * as Notifications from 'expo-notifications';
import { notificationDestination } from '@/services/notificationRoute';
import { initMobileTelemetry, trackMobileEvent } from '@/services/telemetry';
import { Stack, useRouter, useNavigationContainerRef } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { BubaiProvider, useBubaiActions, useBubaiAuth } from '@/store/BubaiProvider';
import { BuzzThemeProvider, useBuzzTheme } from '@/theme/ThemeProvider';

Notifications.setNotificationHandler({handleNotification: async () => ({
  shouldShowBanner: true, shouldShowList: true, shouldPlaySound: false, shouldSetBadge: false,
})});

initMobileTelemetry();

function resolvePushNotificationType(
  data: unknown,
  pathname: string,
): 'mention' | 'dm' | 'reminder' | 'thread' | 'channel' {
  if (data && typeof data === 'object') {
    const raw =
      (data as Record<string, unknown>).notificationType ??
      (data as Record<string, unknown>).type;
    if (raw === 'mention' || raw === 'dm' || raw === 'reminder') {
      return raw;
    }
  }
  return pathname === '/thread/[channelId]/[rootId]' ? 'thread' : 'channel';
}

function RootNavigator() {
  const { t } = useTranslation();
  const { mode, colors } = useBuzzTheme();
  const toast = useToast();
  const { hydrated, instance, authRequired, authToken, activeOrgId } = useBubaiAuth();
  const { switchOrganization } = useBubaiActions();
  const router = useRouter();
  const navigation = useNavigationContainerRef();
  const [ready, setReady] = useState(navigation.isReady());
  useEffect(() => {
    const markReady = () => setReady(navigation.isReady());
    const unsubscribe = navigation.addListener('ready', markReady);
    markReady();
    return unsubscribe;
  }, [navigation, hydrated]);
  const [response, setResponse] = useState<Notifications.NotificationResponse | null>(null);
  const handled = useRef<string | null>(null);
  const switching = useRef(false);
  const [switchAttempt, setSwitchAttempt] = useState(0);
  const latest = useRef(response);
  latest.current = response;
  useEffect(() => {
    let active = true;
    let received = false;
    const listener = Notifications.addNotificationResponseReceivedListener(next => {
      received = true;
      setResponse(next);
    });
    void Notifications.getLastNotificationResponseAsync().then(last => {
      if (active && !received) setResponse(last);
    }).catch(() => {});
    return () => { active = false; listener.remove(); };
  }, []);
  useEffect(() => {
    if (!response || !ready || !hydrated || !instance || (authRequired && !authToken) || switching.current) return;
    const request = response.notification.request;
    if (handled.current === request.identifier) return;

    const finish = () => {
      handled.current = request.identifier;
      void Notifications.clearLastNotificationResponseAsync().catch(() => {});
    };
    const destination = notificationDestination(request.content.data);
    if (!destination || response.actionIdentifier !== Notifications.DEFAULT_ACTION_IDENTIFIER) {
      finish();
      return;
    }
    if (destination.organizationId && destination.organizationId !== activeOrgId) {
      if (!authToken) {
        finish();
        toast(t('common:notifications.signInRequired', 'Cannot open notification: please sign in to that workspace first'));
        return;
      }
      switching.current = true;
      void switchOrganization(destination.organizationId).then(() => {
        // The old screen belongs to a different workspace. Back should return to the new home.
        if (latest.current === response && router.canDismiss()) router.dismissAll();
      }).catch(() => {
        if (latest.current !== response) return;
        finish();
        toast(t('common:notifications.switchOrgFailed', 'Unable to switch to the notification workspace. Check your network and permissions.'));
      }).finally(() => {
        switching.current = false;
        setSwitchAttempt(attempt => attempt + 1);
      });
      return;
    }
    finish();
    trackMobileEvent('push_notification_opened', {
      notification_type: resolvePushNotificationType(
        request.content.data,
        destination.route.pathname,
      ),
    });
    router.push(destination.route);
  }, [response, ready, hydrated, instance, authRequired, authToken, activeOrgId, switchOrganization, switchAttempt, router, toast, t]);
  const stackScreenOptions = useMemo(
    () => ({
      headerShown: false,
      contentStyle: { backgroundColor: colors.surface },
    }),
    [colors.surface],
  );
  if (!hydrated) return null;
  return (
    <>
      <StatusBar style={mode === 'dark' ? 'light' : 'dark'} />
      <Stack screenOptions={stackScreenOptions}>
        <Stack.Protected guard={Boolean(instance) && (!authRequired || Boolean(authToken))}>
        <Stack.Screen name="(tabs)" />
        <Stack.Screen
          name="settings"
          options={{ fullScreenGestureEnabled: true, gestureResponseDistance: { end: 50 } }}
        />
        <Stack.Screen name="channel/[id]" />
        <Stack.Screen name="channel/details/[id]" />
        <Stack.Screen name="thread/[channelId]/[rootId]" />
        <Stack.Screen name="agent/[id]" />
        <Stack.Screen name="agent/manage/[id]" />
        <Stack.Screen name="agent/activity/[id]" options={{ presentation: 'transparentModal', animation: 'none', contentStyle: { backgroundColor: 'transparent' } }} />
        <Stack.Screen name="search" />
        <Stack.Screen
          name="terminal/[sessionId]"
          options={{
            presentation: 'fullScreenModal',
            animation: 'slide_from_bottom',
          }}
        />
        </Stack.Protected>
        <Stack.Screen
          name="connect"
          options={{
            presentation: 'fullScreenModal',
            animation: 'slide_from_bottom',
          }}
        />
        <Stack.Screen name="invite/[id]" options={{ presentation: 'transparentModal', animation: 'none', contentStyle: { backgroundColor: 'transparent' } }} />
      </Stack>
    </>
  );
}

export default function RootLayout() {
  const [fontsReady,fontError]=useFonts({Inter:require("../assets/fonts/InterVariable.ttf")});
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            refetchOnWindowFocus: false,
          },
        },
      }),
  );

  if (!fontsReady && !fontError) return null;
  return (
    <GestureHandlerRootView style={{ flex: 1 }}><SafeAreaProvider>
      <I18nProvider>
        <QueryClientProvider client={queryClient}>
          <BuzzThemeProvider>
            <BubaiProvider>
              <CopyFeedbackProvider>
                <RootNavigator />
              </CopyFeedbackProvider>
            </BubaiProvider>
          </BuzzThemeProvider>
        </QueryClientProvider>
      </I18nProvider>
    </SafeAreaProvider></GestureHandlerRootView>
  );
}
