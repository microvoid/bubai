#!/usr/bin/env node
// Model boundary for the Todo UI E2E. Only record fields consumed by BubAI.
// In replay, the only filesystem effects are restoring the captured Todo file.
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createInterface } = require('node:readline');

const env = process.env;
const record = env.BUBAI_TEST_GROK_MODE === 'record';
assert.ok(record || env.BUBAI_TEST_GROK_MODE === 'replay', 'Expected record or replay mode');
const tapePath = env.BUBAI_TEST_GROK_TAPE;
const statePath = path.join(env.BUBAI_TEST_GROK_STATE, 'cursor.json');
const args = process.argv.slice(2);
const binary = env.BUBAI_TEST_GROK_BINARY;
const get = (file, fallback) => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : fallback;
const save = (file, value) => {
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
};
const tape = get(tapePath, null);
if (args.length === 1 && args[0] === '--version') {
  console.log(record ? execFileSync(binary, args, { encoding: 'utf8' }).trim() : tape.grokVersion);
  process.exit(0);
}
const streaming = args.includes('-p') && args.includes('streaming-messages-json');
if (!streaming) {
  assert.deepEqual(args, ['--sandbox', 'workspace', '--permission-mode', 'acceptEdits', 'agent', '--no-leader', 'stdio']);
} else {
  assert.equal(args[args.indexOf('--output-format') + 1], 'streaming-messages-json');
  assert.ok(args.includes('--no-plan'));
  assert.equal(args[args.indexOf('--sandbox') + 1], 'workspace');
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'acceptEdits');
  assert.equal(args.at(-1), '-p');
}
if (record) assert.ok(path.isAbsolute(binary) && fs.realpathSync(binary) !== fs.realpathSync(__filename));
else assert.equal(tape?.format, 1, 'Missing Grok Todo recording');
fs.mkdirSync(path.dirname(statePath), { recursive: true, mode: 0o700 });
const state = get(statePath, { completed: 0, sessions: {}, locations: {} });
const turnNumber = state.completed;
if (record) assert.equal(tape?.turns.length || 0, turnNumber, 'Record into a fresh temporary tape');

const cwd = fs.realpathSync(process.cwd());
const fileName = 'todo/index.html';
const workspaceFile = path.join(cwd, fileName);
const inputs = JSON.parse(env.BUBAI_INPUT_FILES || '[]');
const output = env.BUBAI_OUTPUT_DIR;
const digest = value => createHash('sha256').update(value).digest('hex');
const descriptors = inputs.map(file => ({ name: path.basename(file), sha256: digest(fs.readFileSync(file)) }));

function registerPath(value, placeholder) {
  if (!value) return;
  for (const alias of [value, fs.realpathSync(value)]) {
    state.locations[alias] = placeholder;
    if (alias.startsWith('/private/')) state.locations[alias.slice('/private'.length)] = placeholder;
  }
}
registerPath(cwd, '{{workspace}}');
if (output) registerPath(path.dirname(output), '{{turn-' + (turnNumber + 1) + '}}');
for (const [index, input] of inputs.entries()) {
  const dir = path.dirname(input);
  if (!state.locations[fs.realpathSync(dir)]) registerPath(dir, '{{inputs-' + (turnNumber + 1) + '-' + index + '}}');
}
const paths = Object.entries(state.locations).sort(([a], [b]) => b.length - a.length);
function clean(text) {
  for (const [value, token] of paths) text = text.split(value).join(token);
  return text;
}
function expand(text) {
  for (const [value, token] of paths) text = text.split(token).join(value);
  return text;
}
const mapStrings = (value, map) => {
  if (typeof value === 'string') return map(value);
  if (Array.isArray(value)) return value.map(item => mapStrings(item, map));
  if (value && typeof value === 'object') return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [k, mapStrings(v, map)]));
  return value;
};
function readProject() {
  if (!fs.existsSync(workspaceFile)) return null;
  assert.equal(fs.realpathSync(workspaceFile), workspaceFile, 'Unexpected project file symlink');
  const stat = fs.statSync(workspaceFile);
  assert.ok(stat.isFile() && stat.size <= 128 * 1024, 'Expected a small Todo HTML file');
  return fs.readFileSync(workspaceFile, 'utf8');
}
const before = readProject();
const parent = packet => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...packet }) + '\n');
const loads = new Map();
const tools = new Map();
const asks = new Map();
let child, active, awaiting, pos = 0;
const turn = record ? { events: [] } : tape.turns[turnNumber];
assert.ok(turn, 'Unexpected extra Grok turn');
const localId = id => {
  if (!tools.has(id)) tools.set(id, 'tool-' + (tools.size + 1));
  return tools.get(id);
};
function publicTool(tool, withInput) {
  const result = { toolCallId: localId(tool.toolCallId) };
  for (const key of ['kind', 'title', 'status']) if (tool[key] != null) result[key] = tool[key];
  const name = tool._meta?.['x.ai/tool']?.name;
  if (name) result._meta = { 'x.ai/tool': { name } };
  if (withInput) result.rawInput = tool.rawInput;
  return mapStrings(result, clean);
}
function finishRecord(reason) {
  turn.stopReason = reason;
  const after = readProject();
  if (before !== after) turn.project = after;
  state.completed++;
  const snapshot = tape || {
    format: 1, grokVersion: execFileSync(binary, ['--version'], { encoding: 'utf8' }).trim(), turns: [],
  };
  snapshot.turns.push(turn);
  const serialized = JSON.stringify(snapshot);
  assert.ok(!/\/(?:Users|home|tmp|private\/tmp|var\/folders|private\/var\/folders)\/[\w.-]/.test(serialized),
    'Recording contains an unnormalized machine path');
  for (const key of ['XAI_API_KEY', 'GROK_API_KEY', 'OPENAI_API_KEY', 'GITHUB_TOKEN']) {
    assert.ok(!env[key] || env[key].length < 8 || !serialized.includes(env[key]),
      'Recording contains a credential');
  }
  save(tapePath, snapshot);
  save(statePath, state);
}

// The local bridge and Grok choose RPC IDs independently. Keep permission IDs
// stable on disk and translate back to the request ID in the current process.
function capture(packet) {
  if (packet.method) {
    if (!active) return; // Includes replay of old thoughts/history during session/load.
    if (packet.method === 'session/update') {
      const update = packet.params.update;
      if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
        const last = turn.events.at(-1);
        // Chunks may divide an absolute path: normalize after merging them.
        if (last?.text !== undefined) last.text += update.content.text;
        else turn.events.push({ text: update.content.text });
      } else if (['tool_call', 'tool_call_update'].includes(update.sessionUpdate)) {
        turn.events.push({ update: { sessionUpdate: update.sessionUpdate, ...publicTool(update, false) } });
      }
    } else if (packet.method === 'session/request_permission') {
      const key = 'ask-' + (asks.size + 1);
      asks.set(packet.id, key);
      turn.events.push({ ask: key, tool: publicTool(packet.params.toolCall, true),
        options: packet.params.options.map(({ kind, optionId, name }) => ({ kind, optionId, name })) });
    }
    return;
  }
  const method = loads.get(packet.id);
  if (method === 'session/new' && packet.result?.sessionId) {
    const key = 'session-' + (Object.keys(state.sessions).length + 1);
    state.sessions[packet.result.sessionId] = key;
    turn.session = key;
  } else if (method === 'session/prompt' && packet.result) {
    for (const e of turn.events) if (e.text !== undefined) e.text = clean(e.text);
    finishRecord(packet.result.stopReason);
  }
}
function ingest(packet) {
  if (packet.method) loads.set(packet.id, packet.method);
  if (packet.method === 'session/new' || packet.method === 'session/load') {
    assert.equal(fs.realpathSync(packet.params.cwd), cwd);
    assert.equal(packet.params._meta?.yoloMode, false);
    assert.equal(packet.params._meta?.autoMode, false);
    const mode = packet.method.slice('session/'.length);
    if (record) {
      turn.open = mode;
      if (mode === 'load') {
        turn.session = state.sessions[packet.params.sessionId];
        assert.ok(turn.session, 'Loaded a session not created by this traversal');
      }
    } else {
      assert.equal(mode, turn.open);
      if (mode === 'load') assert.equal(packet.params.sessionId, turn.session, 'Wrong conversation resumed');
    }
  } else if (packet.method === 'session/prompt') {
    const prompt = mapStrings(packet.params.prompt, clean);
    const previousProject = before === null ? null : digest(before);
    if (record) {
      Object.assign(turn, { prompt, inputs: descriptors, previousProject });
      assert.equal(state.sessions[packet.params.sessionId], turn.session);
    } else {
      assert.deepEqual(prompt, turn.prompt, 'UI prompt or attachment path differs from recording');
      assert.deepEqual(descriptors, turn.inputs, 'Uploaded attachment bytes differ from recording');
      assert.equal(previousProject, turn.previousProject, 'Workspace differs before this turn');
      assert.equal(packet.params.sessionId, turn.session);
    }
    active = true;
  } else if (record && !packet.method && asks.has(packet.id)) {
    turn.events.push({ answer: asks.get(packet.id), outcome: packet.result?.outcome });
  }
}
function pump(promptId) {
  while (pos < turn.events.length) {
    const event = mapStrings(turn.events[pos++], expand);
    if (event.answer) {
      awaiting = { promptId, id: event.answer, outcome: event.outcome };
      return;
    }
    if (event.ask) {
      parent({ method: 'session/request_permission', id: event.ask, params: {
        sessionId: turn.session, toolCall: event.tool, options: event.options,
      } });
    } else {
      const update = event.update || { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: event.text } };
      parent({ method: 'session/update', params: { sessionId: turn.session, update } });
    }
  }
  if ('project' in turn) {
    fs.mkdirSync(path.dirname(workspaceFile), { recursive: true });
    assert.equal(fs.realpathSync(path.dirname(workspaceFile)), path.dirname(workspaceFile));
    if (turn.project === null) fs.unlinkSync(workspaceFile);
    else fs.writeFileSync(workspaceFile, turn.project);
  }
  state.completed++;
  save(statePath, state);
  parent({ id: promptId, result: { stopReason: turn.stopReason } });
}
function replay(packet) {
  if (packet.method === 'initialize') {
    assert.equal(packet.params.protocolVersion, 1);
    parent({ id: packet.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  } else if (packet.method === 'session/new' || packet.method === 'session/load') {
    parent({ id: packet.id, result: { sessionId: turn.session } });
  } else if (packet.method === 'session/prompt') {
    pump(packet.id);
  } else {
    assert.ok(awaiting && !packet.method, 'Unexpected bridge message during replay');
    assert.equal(packet.id, awaiting.id);
    assert.deepEqual(packet.result?.outcome, awaiting.outcome, 'Permission decision differs from recording');
    const { promptId } = awaiting;
    awaiting = undefined;
    pump(promptId);
  }
}
if (streaming && !record) {
  const resumeIndex = args.indexOf('--resume');
  if (turn.open === 'load') {
    assert.ok(resumeIndex >= 0, 'Expected --resume when resuming conversation');
    assert.equal(args[resumeIndex + 1], turn.session, 'Wrong conversation resumed');
  } else {
    assert.equal(resumeIndex, -1, 'Did not expect --resume for a new conversation');
  }
  const stdinPrompt = fs.readFileSync(0, 'utf8');
  assert.ok(stdinPrompt.trim().length > 0, 'Expected non-empty prompt on stdin');
  const previousProject = before === null ? null : digest(before);
  assert.deepEqual(descriptors, turn.inputs, 'Uploaded attachment bytes differ from recording');
  assert.equal(previousProject, turn.previousProject, 'Workspace differs before this turn');
  const emit = (value) => process.stdout.write(JSON.stringify(value) + '\n');
  emit({ type: 'system', session_id: turn.session });
  const textParts = [];
  const startedTools = new Set();
  for (const rawEvent of turn.events) {
    const event = mapStrings(rawEvent, expand);
    if (event.text !== undefined) {
      textParts.push(event.text);
    } else if (event.update?.sessionUpdate === 'tool_call') {
      startedTools.add(event.update.toolCallId);
      emit({
        type: 'assistant',
        message: {
          content: [{
            type: 'tool_use',
            id: event.update.toolCallId,
            name: event.update._meta?.['x.ai/tool']?.name || event.update.title || 'tool',
          }],
        },
      });
    } else if (event.update?.sessionUpdate === 'tool_call_update' && event.update.status === 'completed') {
      if (startedTools.has(event.update.toolCallId)) {
        emit({
          type: 'user',
          message: { content: [{ type: 'tool_result', tool_use_id: event.update.toolCallId }] },
        });
      }
    }
  }
  if ('project' in turn) {
    fs.mkdirSync(path.dirname(workspaceFile), { recursive: true });
    assert.equal(fs.realpathSync(path.dirname(workspaceFile)), path.dirname(workspaceFile));
    if (turn.project === null) fs.unlinkSync(workspaceFile);
    else fs.writeFileSync(workspaceFile, turn.project);
  }
  state.completed++;
  save(statePath, state);
  emit({ type: 'result', subtype: 'success', result: textParts.join('\n\n'), session_id: turn.session });
  process.exit(0);
}
if (record) {
  const childEnv = { ...env };
  for (const key of Object.keys(childEnv)) if (key.startsWith('BUBAI_TEST_GROK_')) delete childEnv[key];
  child = spawn(binary, args, { env: childEnv, stdio: ['pipe', 'pipe', 'inherit'] });
  child.on('error', err => { throw err; });
  child.on('exit', code => { process.exitCode = code ?? 1; });
  child.stdin.on('error', err => { if (err.code !== 'EPIPE') throw err; });
  createInterface({ input: child.stdout }).on('line', line => {
    const frame = JSON.parse(line);
    capture(frame);
    parent(frame);
  });
}
createInterface({ input: process.stdin }).on('line', line => {
  const frame = JSON.parse(line);
  ingest(frame);
  if (record) child.stdin.write(line + '\n');
  else replay(frame);
}).on('close', () => { child?.stdin.end(); });
