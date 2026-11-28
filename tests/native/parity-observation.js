const group = OBSERVATION.startsWith('group');
const stamp = group ? output.groupRun : output.creationRun;
const attempt = stamp ? '?attempt=' + encodeURIComponent(stamp) : '';
const history = group ? '&history=' + encodeURIComponent(output.groupMode) : '';
const result = http.get(CONTROL_URL + '/core/' + OBSERVATION + attempt + history);
if (result.status !== 200) throw new Error('Native observation ' + OBSERVATION + ' failed (' + result.status + '): ' + result.body);
output.coreObservation = JSON.parse(result.body);
