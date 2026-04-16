const vscode = acquireVsCodeApi();
const layout = document.querySelector('.layout');
const messages = document.getElementById('messages');
const sessionList = document.getElementById('sessionList');
const contextBar = document.getElementById('contextBar');
const attachmentBar = document.getElementById('attachmentBar');
const prompt = document.getElementById('prompt');
const addEditorAttachment = document.getElementById('addEditorAttachment');
const addOpenFilesAttachment = document.getElementById('addOpenFilesAttachment');
const toggleSidebar = document.getElementById('toggleSidebar');
const model = document.getElementById('model');
const sessionCount = document.getElementById('sessionCount');
const currentModel = document.getElementById('currentModel');
const runStatus = document.getElementById('runStatus');
const send = document.getElementById('send');
const stop = document.getElementById('stop');
const newSession = document.getElementById('newSession');
const renameSession = document.getElementById('renameSession');
const deleteSession = document.getElementById('deleteSession');

const persistedState = vscode.getState();

let appState = {
  sessions: [],
  activeSessionId: '',
  messages: [],
  model: '',
  editorContext: null,
  attachments: [],
  running: false,
  sidebarCollapsed: true,
  draft: '',
};

let shouldStickToBottom = true;
let lastRenderSignature = '';

function scrollMessagesToBottom(force) {
  if (!messages) {
    return;
  }
  const nearBottom = messages.scrollHeight - messages.scrollTop - messages.clientHeight < 80;
  if (!force && !appState.running && !shouldStickToBottom && !nearBottom) {
    return;
  }

  const scroll = () => {
    messages.scrollTop = messages.scrollHeight;
    const lastCard = messages.lastElementChild;
    if (lastCard) {
      lastCard.scrollIntoView({ block: 'end' });
    }
  };

  requestAnimationFrame(() => {
    scroll();
    requestAnimationFrame(scroll);
  });
}


if (persistedState && typeof persistedState.sidebarCollapsed === 'boolean') {
  appState.sidebarCollapsed = persistedState.sidebarCollapsed;
} else {
  appState.sidebarCollapsed = true;
  vscode.setState({
    ...(persistedState || {}),
    sidebarCollapsed: true,
    draft: typeof appState.draft === 'string' ? appState.draft : '',
  });
}
if (persistedState && typeof persistedState.draft === 'string') {
  appState.draft = persistedState.draft;
}

try {
  localStorage.removeItem('vscode-webview-state');
} catch {
  // ignore storage access issues
}

function persistViewState() {
  const draft = prompt.value;
  appState.draft = draft;
  vscode.setState({
    sidebarCollapsed: appState.sidebarCollapsed,
    draft,
  });
  vscode.postMessage({
    type: 'saveDraft',
    sessionId: appState.activeSessionId,
    draft,
  });
}

function setSidebarCollapsed(collapsed) {
  appState.sidebarCollapsed = !!collapsed;
  if (layout) {
    layout.classList.toggle('sidebar-collapsed', appState.sidebarCollapsed);
  }
  if (toggleSidebar) {
    toggleSidebar.textContent = appState.sidebarCollapsed ? 'Show Chats' : 'Hide Chats';
  }
  persistViewState();
}

function setRunning(running) {
  send.disabled = running;
  stop.disabled = !running;
}

function render() {
  setSidebarCollapsed(appState.sidebarCollapsed !== false);
  renderSessions();
  renderMessages();
  renderContextBar();
  renderAttachments();
  model.value = appState.model || '';
  sessionCount.textContent = String(appState.sessions.length || 0);
  currentModel.textContent = appState.model || 'default';
  runStatus.textContent = appState.running ? 'running' : 'idle';
}

function applyDraftToPrompt(force) {
  if (!force && prompt.value) {
    return;
  }
  prompt.value = appState.draft || '';
}

function renderSessions() {
  sessionList.innerHTML = '';
  for (const session of appState.sessions) {
    const el = document.createElement('button');
    el.className = 'session-item' + (session.id === appState.activeSessionId ? ' active' : '');

    const title = document.createElement('div');
    title.className = 'session-title';
    title.textContent = session.title || 'Chat';
    el.appendChild(title);

    const meta = document.createElement('div');
    meta.className = 'session-meta';
    meta.textContent = formatRelativeTime(session.updatedAt);
    el.appendChild(meta);

    el.addEventListener('click', () => {
      vscode.postMessage({ type: 'switchSession', sessionId: session.id });
    });
    sessionList.appendChild(el);
  }
}

function renderAttachments() {
  attachmentBar.innerHTML = '';
  for (const item of appState.attachments || []) {
    const chip = document.createElement('div');
    chip.className = 'attachment-chip';

    const label = document.createElement('span');
    label.textContent = item.label || 'Attachment';
    chip.appendChild(label);

    const remove = document.createElement('button');
    remove.textContent = '×';
    remove.title = 'Remove attachment';
    remove.addEventListener('click', () => {
      vscode.postMessage({ type: 'removeAttachment', id: item.id });
    });
    chip.appendChild(remove);

    attachmentBar.appendChild(chip);
  }
}

function renderContextBar() {
  contextBar.innerHTML = '';
  const ctx = appState.editorContext;
  if (!ctx) {
    return;
  }
  addChip('Editor');
  addChip(ctx.kind === 'selected text' ? 'Selection' : 'Current file');
  if (ctx.path) {
    addChip(ctx.path.split('\\').join('/').split('/').slice(-2).join('/'));
  }
  if (ctx.language) {
    addChip(ctx.language);
  }
}

function addChip(text) {
  const el = document.createElement('div');
  el.className = 'chip';
  el.textContent = text;
  contextBar.appendChild(el);
}

function summarizeToolLabel(toolName, text) {
  const name = String(toolName || 'tool');
  const value = String(text || '').trim();

  if (!value) {
    return name;
  }

  if (name === 'read_file') {
    return 'read_file · ' + summarizePathFromText(value);
  }
  if (name === 'edit_file') {
    return 'edit_file · ' + summarizePathFromText(value);
  }
  if (name === 'write_file') {
    return 'write_file · ' + summarizePathFromText(value);
  }
  if (name === 'list_files') {
    return 'list_files · ' + truncate(value.replace(/\s+/g, ' '), 60);
  }
  if (name === 'bash') {
    return 'bash · ' + truncate(value.replace(/\s+/g, ' '), 60);
  }

  return name + ' · ' + truncate(value.replace(/\s+/g, ' '), 60);
}

function summarizePathFromText(text) {
  const value = String(text || '');
  const pathMatch = value.match(/([A-Za-z]:\\[^\s"']+|\/[^\s"']+|[A-Za-z0-9_.\/-]+\.[A-Za-z0-9_]+)/);
  if (!pathMatch) {
    return truncate(value.replace(/\s+/g, ' '), 60);
  }
  return shortPath(pathMatch[1]);
}

function truncate(text, max) {
  const value = String(text || '');
  if (value.length <= max) {
    return value;
  }
  return value.slice(0, max - 3) + '...';
}

function formatDuration(milliseconds) {
  const totalSeconds = Math.max(0, Math.floor(Number(milliseconds || 0) / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes <= 0) {
    return seconds + 's';
  }
  return minutes + 'm ' + seconds + 's';
}

function renderRunSummary(summary) {
  if (!summary) {
    return null;
  }

  const totalTokens = Number(summary.totalTokens || 0);
  const lines = [];
  lines.push(
    formatDuration(summary.durationMs) +
      ' · ' + Number(summary.turnCount || 0) + ' turns · ' +
      Number(summary.llmCallCount || 0) + ' llm calls · ' +
      Number(summary.toolCallCount || 0) + ' tool calls · ' +
      totalTokens + ' tokens'
  );

  if (summary.contextUsage) {
    lines.push('context ' + summary.contextUsage);
  }

  lines.push(
    'tokens ' + Number(summary.inputTokens || 0) +
      ' input · ' + Number(summary.outputTokens || 0) + ' output'
  );

  if (Array.isArray(summary.tools) && summary.tools.length) {
    lines.push(
      'tools ' + summary.tools.map((tool) => tool.name + '×' + tool.calls).join(' · ')
    );
  }

  return lines.join('\n');
}

function renderMessages() {
  const wasNearBottom = messages.scrollHeight - messages.scrollTop - messages.clientHeight < 80;
  const signature = JSON.stringify(
    (appState.messages || []).map((item) => ({
      id: item.id,
      textLength: String(item.text || '').length,
      status: item.status || '',
      timelineLength: Array.isArray(item.timeline) ? item.timeline.length : 0,
    }))
  );
  const changed = signature !== lastRenderSignature;
  lastRenderSignature = signature;
  messages.innerHTML = '';
  for (const message of appState.messages) {
    const card = document.createElement('div');
    card.className = 'card ' + message.role;

    const header = document.createElement('div');
    header.className = 'card-header';
    header.innerHTML = '<span>' + (message.role === 'user' ? 'You' : 'Evot') + '</span>';
    card.appendChild(header);

    const body = document.createElement('div');
    body.className = 'card-body';
    body.textContent = message.text || '';
    card.appendChild(body);

    if (Array.isArray(message.chips) && message.chips.length) {
      const chips = document.createElement('div');
      chips.className = 'chips';
      for (const chip of message.chips) {
        const chipEl = document.createElement('div');
        chipEl.className = 'chip';
        chipEl.textContent = chip;
        chips.appendChild(chipEl);
      }
      card.appendChild(chips);
    }

    if (message.status) {
      const status = document.createElement('div');
      status.className = 'status';
      status.textContent = message.status;
      card.appendChild(status);
    }

    if (Array.isArray(message.timeline) && message.timeline.length) {
      const timeline = document.createElement('div');
      timeline.className = 'timeline';
      for (const item of message.timeline) {
        const line = document.createElement('div');
        line.className = 'timeline-item';
        line.textContent = item.text || '';
        timeline.appendChild(line);
      }
      card.appendChild(timeline);
    }

    if (message.runSummary) {
      const summary = document.createElement('div');
      summary.className = 'run-summary';

      const title = document.createElement('div');
      title.className = 'run-summary-title';
      title.textContent = 'This Run Summary';
      summary.appendChild(title);

      const pre = document.createElement('pre');
      pre.textContent = renderRunSummary(message.runSummary) || '';
      summary.appendChild(pre);

      card.appendChild(summary);
    }

    if (message.patch) {
      const patch = document.createElement('div');
      patch.className = 'patch';
      const patchTitle = document.createElement('div');
      patchTitle.className = 'run-summary-title';
      patchTitle.textContent = message.patchMeta && message.patchMeta.applied ? 'Changes applied' : 'Changes ready';
      patch.appendChild(patchTitle);
      const row = document.createElement('div');
      row.className = 'row';
      row.style.marginTop = '4px';
      const reviewBtn = document.createElement('button');
      reviewBtn.textContent = 'Review Changes';
      reviewBtn.addEventListener('click', () => {
        vscode.postMessage({ type: 'applyPatch', patch: message.patch, messageId: message.id, openOnly: true });
      });
      row.appendChild(reviewBtn);
      if (message.patchMeta && message.patchMeta.applied) {
        const rollbackBtn = document.createElement('button');
        rollbackBtn.textContent = 'Rollback';
        rollbackBtn.className = 'secondary';
        rollbackBtn.addEventListener('click', () => {
          vscode.postMessage({ type: 'rollbackPatch', messageId: message.id });
        });
        row.appendChild(rollbackBtn);
      } else {
        const applyBtn = document.createElement('button');
        applyBtn.textContent = 'Apply';
        applyBtn.className = 'secondary';
        applyBtn.addEventListener('click', () => {
          vscode.postMessage({ type: 'applyPatch', patch: message.patch, messageId: message.id });
        });
        row.appendChild(applyBtn);
      }
      patch.appendChild(row);
      card.appendChild(patch);
    }

    messages.appendChild(card);
  }

  const shouldAutoScroll = appState.running || shouldStickToBottom || wasNearBottom;
  if (changed && shouldAutoScroll) {
    scrollMessagesToBottom(false);
  }
}

messages.addEventListener('scroll', () => {
  shouldStickToBottom = messages.scrollHeight - messages.scrollTop - messages.clientHeight < 80;
});

toggleSidebar.addEventListener('click', () => {
  setSidebarCollapsed(!appState.sidebarCollapsed);
});

send.addEventListener('click', () => {
  const text = prompt.value.trim();
  if (!text) {
    return;
  }
  vscode.postMessage({ type: 'sendPrompt', text });
  prompt.value = '';
  appState.draft = '';
  persistViewState();
});

addEditorAttachment.addEventListener('click', () => {
  vscode.postMessage({ type: 'addAttachment', kind: 'editor' });
});

addOpenFilesAttachment.addEventListener('click', () => {
  vscode.postMessage({ type: 'addAttachment', kind: 'open_files' });
});

stop.addEventListener('click', () => {
  vscode.postMessage({ type: 'stopPrompt' });
});

newSession.addEventListener('click', () => {
  vscode.postMessage({ type: 'newSession' });
});

renameSession.addEventListener('click', () => {
  const current = appState.sessions.find((item) => item.id === appState.activeSessionId);
  const value = window.prompt('Rename session', current ? current.title : '');
  if (value) {
    vscode.postMessage({ type: 'renameSession', sessionId: appState.activeSessionId, title: value });
  }
});

deleteSession.addEventListener('click', () => {
  vscode.postMessage({ type: 'deleteSession', sessionId: appState.activeSessionId });
});

model.addEventListener('change', () => {
  vscode.postMessage({ type: 'setModel', model: model.value });
});

function formatRelativeTime(value) {
  const diff = Math.max(0, Date.now() - Number(value || 0));
  const minute = 60 * 1000;
  const hour = 60 * minute;
  const day = 24 * hour;
  if (diff < minute) {
    return 'just now';
  }
  if (diff < hour) {
    return Math.floor(diff / minute) + 'm ago';
  }
  if (diff < day) {
    return Math.floor(diff / hour) + 'h ago';
  }
  return Math.floor(diff / day) + 'd ago';
}

prompt.addEventListener('input', () => {
  appState.draft = prompt.value;
  persistViewState();
});

prompt.addEventListener('keydown', (event) => {
  if (event.isComposing) {
    return;
  }
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    send.click();
  }
});

window.addEventListener('message', (event) => {
  const message = event.data;
  if (message.type === 'state') {
    const nextState = message.state || {};
    const sessionChanged = nextState.activeSessionId && nextState.activeSessionId !== appState.activeSessionId;
    appState = {
      ...appState,
      ...nextState,
      draft: typeof nextState.draft === 'string'
        ? nextState.draft
        : appState.draft,
    };
    render();
    if (sessionChanged) {
      shouldStickToBottom = true;
      scrollMessagesToBottom(true);
      applyDraftToPrompt(true);
    }
    if (!prompt.value && appState.draft) {
      applyDraftToPrompt(true);
    }
  }
  if (message.type === 'running') {
    appState.running = !!message.value;
    setRunning(appState.running);
    runStatus.textContent = appState.running ? 'running' : 'idle';
  }
  if (message.type === 'contextInfo') {
    appState.editorContext = message.context || null;
    renderContextBar();
  }
});

window.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') {
    persistViewState();
    return;
  }
  vscode.postMessage({ type: 'requestEditorContext' });
  vscode.postMessage({ type: 'webviewReady' });
});

window.addEventListener('pagehide', () => {
  persistViewState();
});

setRunning(false);
setSidebarCollapsed(true);
applyDraftToPrompt(true);
vscode.postMessage({ type: 'webviewReady' });
vscode.postMessage({ type: 'requestEditorContext' });
