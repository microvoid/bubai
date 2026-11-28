const attempt = output.creationRun ? '?attempt=' + encodeURIComponent(output.creationRun) : '';
const result = http.get(CONTROL_URL + '/core/' + OBSERVATION + attempt);
if (result.status !== 200) throw new Error('Native observation ' + OBSERVATION + ' failed (' + result.status + '): ' + result.body);
output.coreObservation = JSON.parse(result.body);
