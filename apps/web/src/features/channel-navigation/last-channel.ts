// IDs are navigation hints. The server must confirm visibility before loading the conversation.
function prefix(userId: string) {
  return 'bubai.lastChannel.' + encodeURIComponent(userId) + ':';
}

export function lastChannelId(userId: string, workspaceId: string) {
  try {
    return localStorage.getItem(prefix(userId) + encodeURIComponent(workspaceId)) || '';
  } catch {
    return '';
  }
}

export function rememberChannel(userId: string, workspaceId: string, channelId: string) {
  try {
    const key = prefix(userId) + encodeURIComponent(workspaceId);
    if (channelId) localStorage.setItem(key, channelId);
    else localStorage.removeItem(key);
  } catch { /* Navigation still works when storage is unavailable. */ }
}

export function forgetLastChannels(userId: string) {
  try {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith(prefix(userId))) localStorage.removeItem(key);
    }
  } catch { /* Storage may be disabled. */ }
}
