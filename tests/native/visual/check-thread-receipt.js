const url = OPEN_SERVER + '/api/channels/' + output.discussion + '/threads/' + output.root;
const response = http.get(url);
if (response.status !== 200) throw Error('Failed to load the held reply from the server');
const received = JSON.parse(response.body).replies.filter(reply => reply.content === output.pendingReply);
if (received.length !== Number(EXPECTED)) throw Error('Expected ' + EXPECTED + ' replies on the server, got ' + received.length);
