// Start above the fold so sending with the keyboard open must reveal the new reply.
for (let i = 0; i < 12; i++) {
  const result = http.post(OPEN_SERVER + '/api/bot/messages', {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ botId: 'local-e2e', channelId: output.discussion,
      threadId: output.root, content: 'Previous discussion item ' + i }),
  });
  if (result.status >= 300) throw Error('Could not prepare the thread history');
}
