import type { MessageAttachment } from '@buzz-botmux/chat-client';
import { Ionicons } from '@expo/vector-icons';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Image, Keyboard, KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useBubai } from '@/store/BubaiProvider';
import { cached, saveSnapshot } from '@/store/localTimeline';
import { pickAttachments, removeStaged, stagedUri, uploadStaged } from '@/services/pickAttachments';
import type { StagedAttachment } from '@/store/reconcileTimeline';
import { useSolo } from '@/store/useSolo';
import { useBuzzTheme } from '@/theme/ThemeProvider';
import { BuzzComposer } from './BuzzComposer';
import { ToastModalHost } from './CopyFeedback';

type Draft = {
  text: string;
  workspaceId?: string;
  agentId?: string;
  requestId?: string;
  staged?: StagedAttachment[];
  uploaded?: MessageAttachment[];
};
type Choice = { id: string; name: string };

export function SoloCreation({ kind, close, openChat, seed }: {
  seed?: { id: string; text: string };
  kind: 'workspace' | 'solo';
  close: () => void;
  openChat: (id: string) => void;
}) {
  const { client, authToken, activeOrgId, serverUrl, currentUserId, participants } = useBubai();
  const { colors } = useBuzzTheme();
  const queryClient = useQueryClient();
  const directory = useSolo();
  const workspaces = directory.data?.workspaces ?? [];
  const agents = directory.data?.agents ?? [];
  const draftKey = JSON.stringify(['solo-creation', kind, serverUrl, currentUserId, activeOrgId, ...(seed ? [seed.id] : [])]);
  const [draft, setDraft] = useState<Draft>(() => cached<Draft>(draftKey) || { text: seed?.text ?? '' });
  const [picker, setPicker] = useState<'agent' | 'workspace' | null>(null);
  const [failure, setFailure] = useState('');
  const [saving, setSaving] = useState(false);
  const busy = useRef(false);
  const mounted = useRef(true);
  const upload = useRef<AbortController | null>(null);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; upload.current?.abort(); };
  }, []);
  const personal = kind === 'solo';
  const agentId = draft.agentId ?? (agents.length === 1 ? agents[0].id : undefined);
  const agent = agents.find(option => option.id === agentId);
  const workspace = workspaces.find(option => option.id === draft.workspaceId);
  const locked = saving || Boolean(draft.requestId);
  function edit(changes: Partial<Draft>) {
    const next = { ...draft, ...changes };
    saveSnapshot(draftKey, next);
    setDraft(next);
    setFailure('');
  }
  function choose(which: 'agent' | 'workspace') {
    Keyboard.dismiss();
    setPicker(which);
  }
  async function addAttachments() {
    if (busy.current || locked) return;
    busy.current = true;
    setSaving(true);
    let picked: StagedAttachment[] = [];
    try {
      picked = await pickAttachments();
      if (!mounted.current || !picked.length) return;
      const staged = [...(draft.staged || []), ...picked];
      if (staged.length > 16) throw new Error('每条消息最多可添加 16 个附件。');
      edit({ staged });
      picked = [];
    } catch (error) {
      if (mounted.current) setFailure(error instanceof Error ? error.message : String(error));
    } finally {
      busy.current = false;
      if (mounted.current) setSaving(false);
      void removeStaged(picked).catch(() => {});
    }
  }
  function discard() {
    const staged = draft.staged;
    edit({ text: '', requestId: undefined, staged: undefined, uploaded: undefined });
    void removeStaged(staged).catch(() => {});
  }
  async function submit() {
    const staged = draft.staged || [];
    if (busy.current || !client || !authToken || !activeOrgId || (!draft.text.trim() && !(personal && staged.length))) return;
    if (personal && !agentId) { choose('agent'); return; }
    busy.current = true;
    setSaving(true);
    setFailure('');
    const requestId = draft.requestId ?? globalThis.expo.uuidv4();
    const controller = new AbortController();
    upload.current = controller;
    try {
      let pending = { ...draft, requestId, agentId };
      saveSnapshot(draftKey, pending);
      setDraft(pending);
      const scope = { id: requestId, organizationId: activeOrgId };
      if (personal) {
        // Save each server-issued descriptor before the final send. A lost creation receipt
        // can then replay the same chat ID with exactly the same attachment IDs.
        const uploaded = [...(pending.uploaded || [])];
        for (const file of staged.slice(uploaded.length)) {
          const attachment = await uploadStaged(client, file, { soloDraftId: requestId, organizationId: activeOrgId }, controller.signal);
          if (!mounted.current) return;
          uploaded.push(attachment);
          pending = { ...pending, uploaded: [...uploaded] };
          saveSnapshot(draftKey, pending);
          setDraft(pending);
        }
        if (!mounted.current) return;
        const { channel } = await client.createSoloChat({
          ...scope, workspaceId: draft.workspaceId || null, agentId: agentId!, content: draft.text.trim(),
          ...(uploaded.length ? { attachments: uploaded } : {}),
        });
        if (!mounted.current) return;
        saveSnapshot(draftKey, null);
        void removeStaged(staged).catch(() => {});
        openChat(channel.id);
      } else {
        const { workspace: created } = await client.createSoloWorkspace({ ...scope, name: draft.text.trim() });
        if (!mounted.current) return;
        saveSnapshot(draftKey, null);
        const queryKey = ['solo', serverUrl, currentUserId, activeOrgId];
        queryClient.setQueryData<typeof directory.data>(queryKey, old =>
          old && { ...old, workspaces: [...old.workspaces.filter(item => item.id !== created.id), created] });
        void queryClient.invalidateQueries({ queryKey });
        if (mounted.current) close();
      }
    } catch (error) {
      if (mounted.current) setFailure(error instanceof Error ? error.message : String(error));
    } finally {
      upload.current = null;
      busy.current = false;
      if (mounted.current) setSaving(false);
    }
  }
  const [modalShown, setModalShown] = useState(Platform.OS !== 'ios');
  const goBack = () => { if (!busy.current) { if (picker) setPicker(null); else close(); } };
  const pickerChoices: Choice[] = picker === 'agent' ? agents : [{ id: '', name: '个人' }, ...workspaces];
  const title = picker === 'agent' ? '选择智能体' : picker ? '选择工作区' : personal ? '新聊天' : '新建工作区';
  const available = Boolean(authToken && activeOrgId);
  return (
    <Modal visible animationType="slide" presentationStyle={personal ? 'fullScreen' : 'pageSheet'} onShow={() => setModalShown(true)} onRequestClose={goBack}>
      <SafeAreaView style={{ flex: 1, backgroundColor: colors.surface }}>
        <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
          <View style={styles.header}>
            <Pressable testID="solo-back" accessibilityRole="button" accessibilityLabel="返回" disabled={saving} onPress={goBack} style={styles.icon}>
              <Ionicons name={personal || picker ? 'chevron-back' : 'close'} size={22} color={colors.onSurface} />
            </Pressable>
            <Text accessibilityRole="header" style={[styles.title, { color: colors.onSurface }]}>{title}</Text>
            {!picker && personal && available && <>
              <Pressable testID="solo-workspace-picker" accessibilityRole="button" accessibilityLabel={'选择工作区，' + (workspace?.name || '个人')}
                disabled={locked} onPress={() => choose('workspace')} style={styles.icon}>
                <Ionicons name="folder-outline" size={22} color={colors.onSurface} />
              </Pressable>
              <Pressable testID="solo-agent-picker" accessibilityRole="button" accessibilityLabel={'选择智能体，' + (agent?.name || '未选择')}
                disabled={locked} onPress={() => choose('agent')} style={styles.icon}>
                <Ionicons name="person-circle-outline" size={26} color={colors.onSurface} />
              </Pressable>
            </>}
            {!personal && available && !draft.requestId && <Pressable testID="solo-workspace-create" accessibilityRole="button"
              disabled={!draft.text.trim() || saving} onPress={() => void submit()} style={styles.icon}>
              <Text style={{ color: colors.onSurface, opacity: draft.text.trim() ? 1 : 0.4 }}>创建</Text>
            </Pressable>}
          </View>
          {!available ? <Text style={[styles.note, { color: colors.onSurfaceVariant }]}>登录社区后可使用个人聊天和工作区。</Text> :
            picker ? <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.body}>
              {directory.isFetching && <ActivityIndicator />}
              {pickerChoices.map(option => <Pressable testID={'solo-option-' + (option.id || 'personal')} key={option.id}
                accessibilityRole="radio" accessibilityLabel={option.name} accessibilityState={{ checked: option.id === (picker === 'agent' ? agentId : draft.workspaceId || '') }}
                style={styles.option} onPress={() => {
                  edit(picker === 'agent' ? { agentId: option.id } : { workspaceId: option.id });
                  setPicker(null);
                }}>
                <Text style={[styles.optionName, { color: colors.onSurface }]}>{option.name}</Text>
                {option.id === (picker === 'agent' ? agentId : draft.workspaceId || '') &&
                  <Ionicons name="checkmark" size={20} color={colors.onSurface} />}
              </Pressable>)}
              {!directory.isLoading && !directory.error && !pickerChoices.length && <Text style={{ color: colors.onSurfaceVariant }}>当前社区没有你名下的智能体。</Text>}
              {directory.error && <Pressable accessibilityRole="button" onPress={() => void directory.refetch()}>
                <Text style={{ color: colors.error }}>加载失败，点此重试</Text>
              </Pressable>}
            </ScrollView> : <>
              {personal ? <>
                <View style={styles.center}>
                  <Text style={{ color: colors.onSurfaceVariant }}>{draft.requestId ? draft.text : '你想一起做点什么？'}</Text>
                </View>
                {!!draft.staged?.length && <ScrollView style={{ maxHeight: 160, flexGrow: 0 }} keyboardShouldPersistTaps="handled">
                  {draft.staged.map(file => <View key={file.id} style={styles.file}>
                    {file.mimeType.startsWith('image/') ? <Image source={{ uri: stagedUri(file.id) }}
                      style={{ width: 32, height: 32, borderRadius: 4 }} /> : <Ionicons name="attach" size={18} color={colors.onSurfaceVariant} />}
                    <Text numberOfLines={1} style={{ flex: 1, color: colors.onSurface }}>{file.name}</Text>
                    {!locked && <Pressable accessibilityRole="button" accessibilityLabel={'移除附件 ' + file.name}
                      style={styles.icon} onPress={() => {
                        edit({ staged: draft.staged?.filter(item => item.id !== file.id) });
                        void removeStaged([file]).catch(() => {});
                      }}>
                      <Ionicons name="close-circle" size={18} color={colors.onSurfaceVariant} />
                    </Pressable>}
                  </View>)}
                </ScrollView>}
                {!draft.requestId && <BuzzComposer autoFocus={Boolean(seed) && modalShown} value={draft.text} onChangeText={text => edit({ text })}
                  onSend={() => void submit()} disabled={saving} onPickAttachment={() => void addAttachments()}
                  uploading={saving} hasAttachments={Boolean(draft.staged?.length)}
                  placeholder={agent ? '发消息给 ' + agent.name : '选择智能体并发送消息'}
                  currentUserId={currentUserId} participants={participants.filter(p => p.id === currentUserId || p.id === agentId)} messages={[]} />}
              </> : <View style={styles.body}>
                <Text style={{ color: colors.onSurfaceVariant }}>工作区名称</Text>
                <TextInput testID="solo-workspace-name" accessibilityLabel="工作区名称" maxLength={120} autoFocus editable={!locked}
                  placeholder="名称" placeholderTextColor={colors.onSurfaceVariant} value={draft.text} onChangeText={text => edit({ text })}
                  returnKeyType="done" onSubmitEditing={() => void submit()} style={[styles.input, { color: colors.onSurface, backgroundColor: colors.surfaceContainerHigh }]} />
              </View>}
              {failure !== '' && <Text accessibilityLiveRegion="polite" style={[styles.note, { color: colors.error }]}>{failure}</Text>}
              {draft.requestId && (saving ? <ActivityIndicator style={styles.note} /> : <View style={styles.retry}>
                <Pressable testID="solo-retry" accessibilityRole="button" style={styles.icon} onPress={() => void submit()}>
                  <Text style={{ color: colors.onSurface }}>重试</Text>
                </Pressable>
                <Pressable accessibilityRole="button" style={styles.icon} onPress={discard}>
                  <Text style={{ color: colors.onSurfaceVariant }}>放弃此次请求</Text>
                </Pressable>
              </View>)}
            </>}
        </KeyboardAvoidingView>
        <ToastModalHost />
      </SafeAreaView>
    </Modal>
  );
}
const styles = StyleSheet.create({
  header: { minHeight: 54, flexDirection: 'row', alignItems: 'center', paddingHorizontal: 10 },
  title: { fontSize: 17, fontWeight: '600', textAlign: 'center', flex: 1 },
  icon: { minHeight: 44, minWidth: 44, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 5 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 20 },
  body: { padding: 18, gap: 8 },
  file: { paddingHorizontal: 16, minHeight: 40, flexDirection: 'row', alignItems: 'center', gap: 8 },
  option: { flexDirection: 'row', alignItems: 'center', minHeight: 48, paddingHorizontal: 8 },
  optionName: { flex: 1, fontSize: 16 },
  input: { minHeight: 46, fontSize: 16, borderRadius: 12, paddingHorizontal: 14 },
  note: { padding: 16, textAlign: 'center' },
  retry: { flexDirection: 'row', justifyContent: 'center', gap: 20, padding: 12 },
});
