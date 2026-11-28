const headers = { 'Content-Type': 'application/json' };
if (STAGE === 'create') {
  const result = http.post(OPEN_SERVER + '/api/channels', {
    headers, body: JSON.stringify({ userId: 'u-owner', name: 'archive-race-' + Date.now() }),
  });
  if (result.status !== 201 && result.status !== 200) throw new Error('Could not create the rejection fixture');
  output.rejectionChannel = JSON.parse(result.body).channel.id;
} else {
  const archived = STAGE === 'archive';
  const path = OPEN_SERVER + '/api/channels/' + output.rejectionChannel;
  const change = http.request(path + '/archive', {
    method: 'PATCH', headers, body: JSON.stringify({ userId: 'u-owner', archived }),
  });
  if (change.status !== 200) throw new Error('Archive transition failed: ' + change.body);
  const list = http.get(path + '/messages?userId=u-owner');
  if (list.status !== 200 || JSON.parse(list.body).messages.length)
    throw new Error('A rejected message must not appear in the channel history');
}
