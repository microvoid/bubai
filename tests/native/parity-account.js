// All routes belong to the loopback-only Maestro controller, never the mobile app.
const result = http.post(CONTROL_URL + '/auth/' + ACTION, { body: '{}' });
if (result.status !== 200) throw new Error(ACTION + ' fixture assertion failed: ' + result.body);
output.account = JSON.parse(result.body);
