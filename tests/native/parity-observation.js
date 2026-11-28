const stamp = OBSERVATION.startsWith('group') ? output.groupRun : output.creationRun;
const attempt = stamp ? '?attempt=' + encodeURIComponent(stamp) : '';
const result = http.get(CONTROL_URL + '/core/' + OBSERVATION + attempt);
if (result.status !== 200) throw new Error('Native observation ' + OBSERVATION + ' failed (' + result.status + '): ' + result.body);
output.coreObservation = JSON.parse(result.body);
