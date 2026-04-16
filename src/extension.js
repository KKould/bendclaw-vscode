const vscode = require('vscode');
const cp = require('child_process');
const fs = require('fs');
const path = require('path');

function activate(context) {
  const provider = new EvotViewProvider(context);

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider('evot.chatView', provider)
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('evot.focusChat', async () => {
      await vscode.commands.executeCommand('workbench.view.extension.evot');
    })
  );
}

class EvotViewProvider {
  constructor(context) {
    this.context = context;
    this.view = undefined;
    this.currentChild = undefined;
    this.currentAssistantMessage = undefined;
    this.sessionsPath = path.join(context.globalStorageUri.fsPath, 'sessions.json');
    this.state = {
      sessions: [],
      activeSessionId: '',
      attachments: [],
    };
    this.lastAppliedPatch = null;
    this.lastAppliedPatchMessageId = '';
    this.draftsBySession = {};
    this.loadState();
    if (!this.state.activeSessionId) {
      this.createSession('New Chat');
    }
  }

  resolveWebviewView(webviewView) {
    this.view = webviewView;
    const webview = webviewView.webview;
    webview.options = {
      retainContextWhenHidden: true,
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(this.context.extensionUri, 'media'),
      ],
    };

    webview.html = getHtml(webview, this.context.extensionUri);
    this.syncState();

    webviewView.onDidChangeVisibility(() => {
      this.syncState();
    });

    webview.onDidReceiveMessage(async (message) => {
      if (message.type === 'sendPrompt') {
        await this.runPrompt(message.text || '', message.options || {});
      }
      if (message.type === 'stopPrompt') {
        this.stopPrompt();
      }
      if (message.type === 'newSession') {
        this.createSession('New Chat');
        this.syncState();
      }
      if (message.type === 'switchSession') {
        this.switchSession(message.sessionId || '');
      }
      if (message.type === 'renameSession') {
        this.renameSession(message.sessionId || '', message.title || '');
      }
      if (message.type === 'deleteSession') {
        this.deleteSession(message.sessionId || '');
      }
      if (message.type === 'setModel') {
        await vscode.workspace.getConfiguration('evot').update(
          'model',
          String(message.model || ''),
          vscode.ConfigurationTarget.Global
        );
        this.syncState();
      }
      if (message.type === 'requestEditorContext') {
        this.postMessage({ type: 'contextInfo', context: this.getEditorContext() });
      }
      if (message.type === 'webviewReady') {
        this.syncState();
      }
      if (message.type === 'addAttachment') {
        this.addAttachment(message.kind || '');
      }
      if (message.type === 'removeAttachment') {
        this.removeAttachment(message.id || '');
      }
      if (message.type === 'saveDraft') {
        this.saveDraft(message.sessionId || '', message.draft || '');
        return;
      }
      if (message.type === 'applyPatch') {
        if (message.openOnly) {
          await this.openPatchDocument(String(message.patch || ''), 'Changes opened for review.');
        } else {
          await this.applyPatch(message.patch || '', message.messageId || '');
        }
      }
      if (message.type === 'rollbackPatch') {
        await this.revertLastPatch(message.messageId || '');
      }
    });
  }

  async runPrompt(text, options) {
    const prompt = String(text || '').trim();
    if (!prompt) {
      return;
    }

    const session = this.getActiveSession();
    if (!session) {
      return;
    }

    const workspaceFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const binaryPath = vscode.workspace.getConfiguration('evot').get('binaryPath', 'evot');
    const model = vscode.workspace.getConfiguration('evot').get('model', '');

    if (this.currentChild) {
      this.stopPrompt();
    }

    const attachments = normalizeAttachments(this.state.attachments, this.getEditorContext());
    const finalPrompt = await this.buildPrompt(prompt, attachments);
    const args = ['-p', finalPrompt, '--output-format', 'stream-json'];
    if (model) {
      args.push('--model', model);
    }

    this.appendMessage(session.id, {
      id: newId(),
      role: 'user',
      text: prompt,
      chips: attachments.map((item) => item.label),
      status: '',
      patch: '',
      runSummary: null,
      patchMeta: null,
      timeline: [],
    });

    this.currentAssistantMessage = {
      id: newId(),
      role: 'assistant',
      text: '',
      chips: [],
      status: 'Running…',
      patch: '',
      runSummary: null,
      patchMeta: null,
      timeline: [],
      llmCallCount: 0,
      toolCallCount: 0,
      lastLlmModel: '',
    };
    this.appendMessage(session.id, this.currentAssistantMessage);
    this.syncState();
    this.postMessage({ type: 'running', value: true });

    const child = cp.spawn(binaryPath, args, {
      cwd: workspaceFolder,
      env: process.env,
    });
    this.currentChild = child;

    let stdoutBuffer = '';

    child.stdout.on('data', (chunk) => {
      stdoutBuffer += chunk.toString();
      const lines = stdoutBuffer.split(/\r?\n/);
      stdoutBuffer = lines.pop() || '';
      for (const line of lines) {
        this.handleEventLine(line);
      }
    });

    child.stderr.on('data', (chunk) => {
      this.pushAssistantStatus(chunk.toString().trim());
    });

    child.on('error', (error) => {
      this.pushAssistantStatus(String(error.message || error));
    });

    child.on('close', () => {
      if (stdoutBuffer.trim()) {
        this.handleEventLine(stdoutBuffer.trim());
      }
      if (this.currentChild === child) {
        this.currentChild = undefined;
      }
      this.finishAssistantMessage();
      this.postMessage({ type: 'running', value: false });
      this.saveState();
      this.syncState();
    });
  }

  stopPrompt() {
    if (!this.currentChild) {
      return;
    }
    this.currentChild.kill();
    this.currentChild = undefined;
    this.pushAssistantStatus('Stopped');
    this.finishAssistantMessage();
    this.postMessage({ type: 'running', value: false });
    this.saveState();
    this.syncState();
  }

  async buildPrompt(prompt, attachments) {
    const parts = [prompt];

    for (const item of attachments) {
      if (item.type === 'editor') {
        parts.push('');
        parts.push('Context from active editor:');
        parts.push('File: ' + item.path);
        parts.push('Language: ' + item.language);
        parts.push('Content type: ' + item.kind);
        parts.push('```');
        parts.push(item.content);
        parts.push('```');
      }

      if (item.type === 'open_files') {
        for (const file of item.files) {
          parts.push('');
          parts.push('Open file: ' + file.path);
          parts.push('```');
          parts.push(file.text);
          parts.push('```');
        }
      }
    }

    return parts.join('\n');
  }

  getEditorContext() {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      return null;
    }

    const document = editor.document;
    const selection = editor.selection;
    const selectedText = selection && !selection.isEmpty ? document.getText(selection) : '';
    const content = selectedText || document.getText();

    return {
      path: document.uri.fsPath || document.fileName,
      language: document.languageId || '',
      kind: selectedText ? 'selected text' : 'full file',
      content,
    };
  }

  handleEventLine(line) {
    const trimmed = String(line || '').trim();
    if (!trimmed) {
      return;
    }

    let event;
    try {
      event = JSON.parse(trimmed);
    } catch {
      this.pushAssistantStatus(trimmed);
      return;
    }

    const payload = event.payload || {};
    switch (event.kind) {
      case 'assistant_delta': {
        if (payload.delta) {
          this.appendAssistantText(payload.delta);
        }
        break;
      }
      case 'assistant_completed': {
        const text = extractAssistantText(payload.content || []);
        if (text && this.currentAssistantMessage && !this.currentAssistantMessage.text) {
          this.appendAssistantText(text);
        }
        break;
      }
      case 'llm_call_started': {
        this.handleLlmCallStarted(payload);
        break;
      }
      case 'llm_call_completed': {
        this.handleLlmCallCompleted(payload);
        break;
      }
      case 'tool_started': {
        this.incrementAssistantCounter('toolCallCount');
        this.pushAssistantStatus(summarizeToolStatus(payload.tool_name, payload.args, payload.preview_command));
        this.addAssistantTimeline('tool', summarizeToolTimeline(payload.tool_name, payload.args, payload.preview_command));
        break;
      }
      case 'tool_progress': {
        if (payload.text) {
          this.pushAssistantStatus(summarizeToolLabel(payload.tool_name, payload.text));
        }
        break;
      }
      case 'tool_finished': {
        const toolName = payload.tool_name || 'unknown';
        this.pushAssistantStatus(summarizeToolFinishedStatus(toolName, payload.content, payload.is_error));
        this.addAssistantTimeline('done', summarizeToolFinishedTimeline(toolName, payload.content, payload.is_error));
        const diff = payload.details && typeof payload.details.diff === 'string'
          ? payload.details.diff
          : '';
        if (diff) {
          this.setAssistantPatch(diff);
        }
        break;
      }
      case 'run_finished': {
        this.setAssistantRunSummary(payload);
        break;
      }
      case 'error': {
        this.pushAssistantStatus(payload.message || 'Unknown error');
        break;
      }
      default:
        break;
    }
  }

  appendAssistantText(text) {
    if (!this.currentAssistantMessage) {
      return;
    }
    this.currentAssistantMessage.text += String(text || '');
    this.updateMessage(this.currentAssistantMessage);
  }

  pushAssistantStatus(text) {
    if (!this.currentAssistantMessage) {
      return;
    }
    if (!text) {
      return;
    }
    this.currentAssistantMessage.status = String(text);
    this.updateMessage(this.currentAssistantMessage);
  }

  setAssistantPatch(patch) {
    if (!this.currentAssistantMessage) {
      return;
    }
    this.currentAssistantMessage.patch = String(patch || '');
    this.currentAssistantMessage.status = 'Patch ready';
    this.updateMessage(this.currentAssistantMessage);
  }

  setAssistantRunSummary(payload) {
    if (!this.currentAssistantMessage || !payload) {
      return;
    }
    this.currentAssistantMessage.runSummary = {
      durationMs: Number(payload.duration_ms || 0),
      turnCount: Number(payload.turn_count || 0),
      inputTokens: Number(payload.usage && payload.usage.input || 0),
      outputTokens: Number(payload.usage && payload.usage.output || 0),
      totalTokens: Number(payload.usage && payload.usage.total || 0)
        || (Number(payload.usage && payload.usage.input || 0) + Number(payload.usage && payload.usage.output || 0)),
      llmCallCount: Number(this.currentAssistantMessage.llmCallCount || 0),
      toolCallCount: Number(this.currentAssistantMessage.toolCallCount || 0),
      tools: summarizeTools(this.currentAssistantMessage.timeline),
      contextUsage: null,
    };
    this.currentAssistantMessage.status = '';
    this.updateMessage(this.currentAssistantMessage);
  }

  addAssistantTimeline(kind, text) {
    if (!this.currentAssistantMessage) {
      return;
    }
    if (!Array.isArray(this.currentAssistantMessage.timeline)) {
      this.currentAssistantMessage.timeline = [];
    }
    this.currentAssistantMessage.timeline.push({ kind, text: String(text || '') });
    this.currentAssistantMessage.timeline = this.currentAssistantMessage.timeline.slice(-12);
    this.updateMessage(this.currentAssistantMessage);
  }

  updateLastAssistantTimeline(kind, text, predicate) {
    if (!this.currentAssistantMessage || !Array.isArray(this.currentAssistantMessage.timeline)) {
      return false;
    }
    const index = this.currentAssistantMessage.timeline.length - 1;
    const current = this.currentAssistantMessage.timeline[index];
    if (!current || current.kind !== kind) {
      return false;
    }
    if (predicate && !predicate(current)) {
      return false;
    }
    this.currentAssistantMessage.timeline[index] = {
      ...current,
      text: String(text || ''),
    };
    this.updateMessage(this.currentAssistantMessage);
    return true;
  }

  incrementAssistantCounter(key) {
    if (!this.currentAssistantMessage) {
      return;
    }
    const currentValue = Number(this.currentAssistantMessage[key] || 0);
    this.currentAssistantMessage[key] = currentValue + 1;
  }

  handleLlmCallStarted(payload) {
    if (!this.currentAssistantMessage) {
      return;
    }
    const model = String(payload.model || this.currentAssistantMessage.lastLlmModel || 'llm');
    const attempt = Number(payload.attempt || 0);
    this.incrementAssistantCounter('llmCallCount');
    this.currentAssistantMessage.lastLlmModel = model;
    this.pushAssistantStatus(attempt > 0 ? `Retrying ${model}` : `Calling ${model}`);
    const timelineText = formatLlmTimeline(model, attempt);
    const replaced = this.updateLastAssistantTimeline(
      'llm',
      timelineText,
      (item) => String(item.model || '') === model
    );
    if (!replaced) {
      this.addAssistantTimeline('llm', timelineText);
      const index = this.currentAssistantMessage.timeline.length - 1;
      this.currentAssistantMessage.timeline[index] = {
        ...this.currentAssistantMessage.timeline[index],
        model,
      };
      this.updateMessage(this.currentAssistantMessage);
    }
  }

  handleLlmCallCompleted(payload) {
    if (!this.currentAssistantMessage) {
      return;
    }
    const errorText = summarizeLlmError(payload.error);
    if (!errorText) {
      return;
    }
    const model = String(this.currentAssistantMessage.lastLlmModel || 'llm');
    this.pushAssistantStatus(errorText);
    this.addAssistantTimeline('llm_error', `${model} · ${errorText}`);
  }

  finishAssistantMessage() {
    if (!this.currentAssistantMessage) {
      return;
    }
    if (this.currentAssistantMessage.status === 'Running…') {
      this.currentAssistantMessage.status = '';
    }
    this.updateMessage(this.currentAssistantMessage);
    this.currentAssistantMessage = undefined;
  }

  saveDraft(sessionId, draft) {
    const key = String(sessionId || this.state.activeSessionId || '');
    if (!key) {
      return;
    }
    this.draftsBySession[key] = String(draft || '');
  }

  getDraft(sessionId) {
    const key = String(sessionId || this.state.activeSessionId || '');
    if (!key) {
      return '';
    }
    return String(this.draftsBySession[key] || '');
  }

  addAttachment(kind) {
    if (kind !== 'editor' && kind !== 'open_files') {
      return;
    }
    if (this.state.attachments.some((item) => item.kind === kind)) {
      return;
    }
    this.state.attachments.push({ id: newId(), kind });
    this.saveState();
    this.syncState();
  }

  removeAttachment(id) {
    this.state.attachments = this.state.attachments.filter((item) => item.id !== id);
    this.saveState();
    this.syncState();
  }

  getActiveSession() {
    return this.state.sessions.find((session) => session.id === this.state.activeSessionId);
  }

  createSession(title) {
    const session = {
      id: newId(),
      title: title || 'New Chat',
      messages: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    this.state.sessions.unshift(session);
    this.state.activeSessionId = session.id;
    this.saveState();
    return session;
  }

  switchSession(sessionId) {
    if (!this.state.sessions.some((session) => session.id === sessionId)) {
      return;
    }
    this.state.activeSessionId = sessionId;
    this.saveState();
    this.syncState();
  }

  renameSession(sessionId, title) {
    const session = this.state.sessions.find((item) => item.id === sessionId);
    if (!session) {
      return;
    }
    const nextTitle = String(title || '').trim();
    if (!nextTitle) {
      return;
    }
    session.title = nextTitle;
    session.updatedAt = Date.now();
    this.saveState();
    this.syncState();
  }

  deleteSession(sessionId) {
    this.state.sessions = this.state.sessions.filter((session) => session.id !== sessionId);
    if (!this.state.sessions.length) {
      this.createSession('New Chat');
    }
    if (!this.state.sessions.some((session) => session.id === this.state.activeSessionId)) {
      this.state.activeSessionId = this.state.sessions[0].id;
    }
    this.saveState();
    this.syncState();
  }

  appendMessage(sessionId, message) {
    const session = this.state.sessions.find((item) => item.id === sessionId);
    if (!session) {
      return;
    }
    session.messages.push(message);
    session.updatedAt = Date.now();
    if (session.messages.length === 1 && message.role === 'user' && message.text) {
      session.title = truncate(message.text, 40);
    }
    this.saveState();
  }

  updateMessage(message) {
    const session = this.getActiveSession();
    if (!session) {
      return;
    }
    const index = session.messages.findIndex((item) => item.id === message.id);
    if (index < 0) {
      return;
    }
    session.messages[index] = { ...message };
    session.updatedAt = Date.now();
    this.saveState();
    this.syncState();
  }

  syncState() {
    const session = this.getActiveSession();
    this.postMessage({
      type: 'state',
      state: {
        sessions: this.state.sessions.map((item) => ({
          id: item.id,
          title: item.title,
          updatedAt: item.updatedAt,
        })),
        activeSessionId: this.state.activeSessionId,
        draft: this.getDraft(this.state.activeSessionId),
        messages: session ? session.messages : [],
        model: vscode.workspace.getConfiguration('evot').get('model', ''),
        editorContext: this.getEditorContext(),
        attachments: normalizeAttachments(this.state.attachments, this.getEditorContext()).map((item) => ({
          id: item.id,
          label: item.label,
        })),
        running: !!this.currentChild,
      },
    });
  }

  postMessage(message) {
    if (this.view) {
      this.view.webview.postMessage(message);
    }
  }

  loadState() {
    try {
      fs.mkdirSync(path.dirname(this.sessionsPath), { recursive: true });
      if (!fs.existsSync(this.sessionsPath)) {
        return;
      }
      const raw = fs.readFileSync(this.sessionsPath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.sessions)) {
        this.state.sessions = parsed.sessions;
        this.state.activeSessionId = parsed.activeSessionId || '';
        this.state.attachments = Array.isArray(parsed.attachments) ? parsed.attachments : [];
        this.draftsBySession = parsed.draftsBySession && typeof parsed.draftsBySession === 'object'
          ? parsed.draftsBySession
          : {};
      }
    } catch {
      this.state = { sessions: [], activeSessionId: '', attachments: [] };
    }
  }

  saveState() {
    try {
      fs.mkdirSync(path.dirname(this.sessionsPath), { recursive: true });
      fs.writeFileSync(this.sessionsPath, JSON.stringify({
        ...this.state,
        draftsBySession: this.draftsBySession,
      }, null, 2));
    } catch {
      // ignore persistence failures in minimal extension
    }
  }

  async applyPatch(patch, messageId) {
    const text = String(patch || '').trim();
    if (!text) {
      return;
    }

    const parsed = parseUnifiedDiff(text);
    if (!parsed.files.length) {
      await this.openPatchDocument(text, 'Patch could not be parsed, opened as diff text instead.');
      return;
    }

    const backups = [];
    const edit = new vscode.WorkspaceEdit();
    for (const file of parsed.files) {
      const targetPath = resolvePatchedFilePath(file.newPath || file.oldPath);
      if (!targetPath) {
        await this.openPatchDocument(text, 'Patch path could not be resolved, opened as diff text instead.');
        return;
      }

      let currentText = '';
      const uri = vscode.Uri.file(targetPath);
      try {
        const doc = await vscode.workspace.openTextDocument(uri);
        currentText = doc.getText();
      } catch {
        currentText = '';
      }

      const nextText = applyPatchToText(currentText, file);
      if (nextText === null) {
        await this.openPatchDocument(text, 'Patch apply failed, opened as diff text instead.');
        return;
      }

      backups.push({ uri, previousText: currentText });
      const fullRange = fullDocumentRange(currentText);
      edit.replace(uri, fullRange, nextText);
    }

    const ok = await vscode.workspace.applyEdit(edit);
    if (!ok) {
      await this.openPatchDocument(text, 'Workspace edit failed, opened as diff text instead.');
      return;
    }

    this.lastAppliedPatch = { backups };
    this.lastAppliedPatchMessageId = String(messageId || '');
    this.updatePatchMeta(this.lastAppliedPatchMessageId, { applied: true });
    vscode.window.showInformationMessage('Changes applied to workspace.');
  }

  async revertLastPatch(messageId) {
    const targetMessageId = String(messageId || '');
    if (targetMessageId && this.lastAppliedPatchMessageId && targetMessageId !== this.lastAppliedPatchMessageId) {
      vscode.window.showInformationMessage('Only the latest applied change can be rolled back.');
      return;
    }
    if (!this.lastAppliedPatch || !Array.isArray(this.lastAppliedPatch.backups) || !this.lastAppliedPatch.backups.length) {
      vscode.window.showInformationMessage('No applied patch to revert.');
      return;
    }

    const edit = new vscode.WorkspaceEdit();
    for (const backup of this.lastAppliedPatch.backups) {
      const previousText = typeof backup.previousText === 'string' ? backup.previousText : '';
      let currentText = '';
      try {
        const doc = await vscode.workspace.openTextDocument(backup.uri);
        currentText = doc.getText();
      } catch {
        currentText = '';
      }
      edit.replace(backup.uri, fullDocumentRange(currentText), previousText);
    }

    const ok = await vscode.workspace.applyEdit(edit);
    if (!ok) {
      vscode.window.showWarningMessage('Failed to revert last patch.');
      return;
    }

    this.lastAppliedPatch = null;
    this.updatePatchMeta(this.lastAppliedPatchMessageId, { applied: false });
    this.lastAppliedPatchMessageId = '';
    vscode.window.showInformationMessage('Changes rolled back.');
  }

  updatePatchMeta(messageId, patchMeta) {
    const session = this.getActiveSession();
    if (!session || !messageId) {
      return;
    }
    const index = session.messages.findIndex((item) => item.id === messageId);
    if (index < 0) {
      return;
    }
    const current = session.messages[index];
    session.messages[index] = {
      ...current,
      patchMeta: {
        ...(current.patchMeta || {}),
        ...(patchMeta || {}),
      },
    };
    session.updatedAt = Date.now();
    this.saveState();
    this.syncState();
  }

  async openPatchDocument(text, message) {
    const document = await vscode.workspace.openTextDocument({
      content: text,
      language: 'diff',
    });
    await vscode.window.showTextDocument(document, { preview: false });
    if (message) {
      vscode.window.showInformationMessage(message);
    }
  }
}

function summarizeToolStatus(toolName, args, previewCommand) {
  const name = String(toolName || 'tool');
  if (name === 'bash') {
    const command = String(previewCommand || argsToText(args) || '').replace(/\s+/g, ' ').trim();
    return 'Running ' + (command ? truncate(command, 60) : 'bash');
  }
  if (name === 'read_file') {
    return 'Reading ' + summarizePathFromText(argsToText(args));
  }
  if (name === 'edit_file') {
    return 'Editing ' + summarizePathFromText(argsToText(args));
  }
  if (name === 'write_file') {
    return 'Writing ' + summarizePathFromText(argsToText(args));
  }
  if (name === 'list_files') {
    return 'Listing files';
  }
  return 'Using ' + name;
}

function formatLlmTimeline(model, attempt) {
  const name = String(model || 'llm');
  const retry = Number(attempt || 0);
  if (retry > 0) {
    return `${name} · retry ${retry}`;
  }
  return name;
}

function summarizeLlmError(error) {
  const raw = String(error || '').trim();
  if (!raw) {
    return '';
  }
  const firstLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean) || raw;
  const withoutMarkup = firstLine.split('<')[0].trim();
  const compact = withoutMarkup.replace(/\s+/g, ' ');
  return truncate(compact || 'Model request failed', 120);
}

function summarizeToolTimeline(toolName, args, previewCommand) {
  const name = String(toolName || 'tool');
  if (name === 'bash') {
    const command = String(previewCommand || argsToText(args) || '').replace(/\s+/g, ' ').trim();
    return 'bash · ' + (command ? truncate(command, 60) : 'run');
  }
  return name + ' · ' + summarizePathFromText(argsToText(args));
}

function summarizeToolFinishedStatus(toolName, content, isError) {
  const prefix = isError ? 'Failed' : 'Finished';
  if (toolName === 'bash') {
    return prefix + ' bash';
  }
  return prefix + ' ' + String(toolName || 'tool');
}

function summarizeToolFinishedTimeline(toolName, content, isError) {
  const status = isError ? 'failed' : 'done';
  if (toolName === 'read_file') {
    return 'read_file · ' + status;
  }
  if (toolName === 'edit_file') {
    return 'edit_file · ' + status;
  }
  if (toolName === 'write_file') {
    return 'write_file · ' + status;
  }
  if (toolName === 'bash') {
    return 'bash · ' + status;
  }
  return String(toolName || 'tool') + ' · ' + status;
}

function argsToText(args) {
  if (!args) {
    return '';
  }
  if (typeof args === 'string') {
    return args;
  }
  try {
    return JSON.stringify(args);
  } catch {
    return '';
  }
}

function summarizeTools(timeline) {
  const counts = new Map();
  for (const item of timeline || []) {
    if (!item || item.kind !== 'tool') {
      continue;
    }
    const name = String(item.text || 'unknown');
    counts.set(name, (counts.get(name) || 0) + 1);
  }
  return Array.from(counts.entries()).map(([name, calls]) => ({ name, calls }));
}

function parseUnifiedDiff(diffText) {
  const lines = String(diffText || '').split(/\r?\n/);
  const files = [];
  let currentFile = null;
  let currentHunk = null;

  for (const line of lines) {
    if (line.startsWith('--- ')) {
      if (currentFile) {
        files.push(currentFile);
      }
      currentFile = {
        oldPath: cleanDiffPath(line.slice(4).trim()),
        newPath: '',
        hunks: [],
      };
      currentHunk = null;
      continue;
    }

    if (line.startsWith('+++ ')) {
      if (currentFile) {
        currentFile.newPath = cleanDiffPath(line.slice(4).trim());
      }
      continue;
    }

    if (line.startsWith('@@ ')) {
      const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (!match || !currentFile) {
        continue;
      }
      currentHunk = {
        oldStart: Number(match[1]),
        oldCount: Number(match[2] || '1'),
        newStart: Number(match[3]),
        newCount: Number(match[4] || '1'),
        lines: [],
      };
      currentFile.hunks.push(currentHunk);
      continue;
    }

    if (currentHunk && /^[ +\-\\]/.test(line)) {
      currentHunk.lines.push(line);
    }
  }

  if (currentFile) {
    files.push(currentFile);
  }

  return { files };
}

function cleanDiffPath(value) {
  const raw = String(value || '').trim();
  if (!raw || raw === '/dev/null') {
    return '';
  }
  return raw.replace(/^[ab]\//, '');
}

function resolvePatchedFilePath(value) {
  const raw = String(value || '').trim();
  if (!raw) {
    return '';
  }
  if (path.isAbsolute(raw)) {
    return raw;
  }
  const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!root) {
    return '';
  }
  return path.join(root, raw);
}

function applyPatchToText(currentText, filePatch) {
  const sourceLines = String(currentText || '').split('\n');
  const output = [];
  let sourceIndex = 0;

  for (const hunk of filePatch.hunks) {
    const targetIndex = Math.max(0, hunk.oldStart - 1);
    while (sourceIndex < targetIndex && sourceIndex < sourceLines.length) {
      output.push(sourceLines[sourceIndex]);
      sourceIndex += 1;
    }

    for (const line of hunk.lines) {
      const marker = line[0] || '';
      const content = line.slice(1);
      if (marker === ' ') {
        if ((sourceLines[sourceIndex] || '') !== content) {
          return null;
        }
        output.push(content);
        sourceIndex += 1;
      } else if (marker === '-') {
        if ((sourceLines[sourceIndex] || '') !== content) {
          return null;
        }
        sourceIndex += 1;
      } else if (marker === '+') {
        output.push(content);
      } else if (marker === '\\') {
        continue;
      }
    }
  }

  while (sourceIndex < sourceLines.length) {
    output.push(sourceLines[sourceIndex]);
    sourceIndex += 1;
  }

  return output.join('\n');
}

function fullDocumentRange(text) {
  const lines = String(text || '').split('\n');
  const lastLine = Math.max(0, lines.length - 1);
  const lastChar = lines.length ? lines[lastLine].length : 0;
  return new vscode.Range(0, 0, lastLine, lastChar);
}

function buildContextChips(options, editorContext) {
  const chips = [];
  if (options.includeEditor && editorContext) {
    chips.push(editorContext.kind === 'selected text' ? 'Selection' : 'Current file');
    if (editorContext.path) {
      chips.push(shortPath(editorContext.path));
    }
  }
  if (options.attachOpenFiles) {
    chips.push('Open files');
  }
  return chips;
}

function normalizeAttachments(attachments, editorContext) {
  const result = [];
  for (const item of attachments || []) {
    if (item.kind === 'editor' && editorContext) {
      result.push({
        id: item.id,
        type: 'editor',
        label: editorContext.kind === 'selected text' ? 'Selection' : 'Current file',
        path: editorContext.path,
        language: editorContext.language,
        kind: editorContext.kind,
        content: editorContext.content,
      });
    }

    if (item.kind === 'open_files') {
      const files = vscode.workspace.textDocuments
        .filter((doc) => !doc.isUntitled && doc.uri.scheme === 'file')
        .slice(0, 5)
        .map((doc) => ({ path: doc.uri.fsPath || doc.fileName, text: doc.getText() }));
      result.push({
        id: item.id,
        type: 'open_files',
        label: 'Open files',
        files,
      });
    }
  }
  return result;
}

function extractAssistantText(content) {
  if (!Array.isArray(content)) {
    return '';
  }
  return content
    .filter((item) => item && item.type === 'text' && typeof item.text === 'string')
    .map((item) => item.text)
    .join('');
}

function newId() {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}

function truncate(text, max) {
  if (String(text).length <= max) {
    return String(text);
  }
  return String(text).slice(0, max - 3) + '...';
}

function shortPath(value) {
  const normalized = String(value || '').replace(/\\/g, '/');
  const parts = normalized.split('/').filter(Boolean);
  return parts.slice(-2).join('/');
}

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

function getHtml(webview, extensionUri) {
  const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', 'webview.js'));
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src ${webview.cspSource};" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Evot</title>
  <style>
    :root { color-scheme: light dark; }
    body {
      margin: 0;
      font-family: var(--vscode-font-family);
      color: var(--vscode-foreground);
      background: var(--vscode-sideBar-background);
    }
    .layout {
      display: grid;
      grid-template-columns: 220px 1fr;
      height: 100vh;
    }
    .layout.sidebar-collapsed {
      grid-template-columns: 0 1fr;
    }
    .layout.sidebar-collapsed .sidebar {
      overflow: hidden;
      border-right: 0;
    }
    .sidebar {
      border-right: 1px solid var(--vscode-panel-border);
      display: flex;
      flex-direction: column;
      min-width: 0;
      background: color-mix(in srgb, var(--vscode-sideBar-background) 92%, var(--vscode-editor-background));
    }
    .main {
      display: grid;
      grid-template-rows: auto 1fr auto;
      min-width: 0;
      min-height: 0;
    }
    .topbar, .toolbar, .input, .sidebar-header, .session-list {
      padding: 10px 12px;
    }
    .topbar {
      display: flex;
      gap: 8px;
      align-items: center;
      justify-content: space-between;
    }
    .title {
      font-weight: 600;
    }
    .sidebar-header {
      border-bottom: 1px solid var(--vscode-panel-border);
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .session-list {
      flex: 1;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .session-item {
      border: 1px solid var(--vscode-panel-border);
      background: var(--vscode-editor-background);
      border-radius: 10px;
      padding: 8px 10px;
      cursor: pointer;
      text-align: left;
    }
    .session-item.active {
      background: color-mix(in srgb, var(--vscode-button-background) 18%, var(--vscode-editor-background));
      border-color: var(--vscode-button-background);
    }
    .session-title {
      font-size: 13px;
      font-weight: 600;
      margin-bottom: 4px;
    }
    .session-meta {
      font-size: 11px;
      opacity: 0.7;
    }
    .toolbar {
      display: flex;
      flex-direction: column;
      gap: 8px;
      background: color-mix(in srgb, var(--vscode-sideBar-background) 88%, var(--vscode-editor-background));
    }
    .meta {
      display: flex;
      gap: 8px;
      align-items: center;
      flex-wrap: wrap;
    }
    .row {
      display: flex;
      gap: 8px;
      align-items: center;
    }
    .sessions {
      display: none;
    }
    .session-chip, .chip {
      border: 1px solid var(--vscode-panel-border);
      background: var(--vscode-editor-background);
      border-radius: 999px;
      padding: 4px 8px;
      font-size: 12px;
      cursor: pointer;
      white-space: nowrap;
    }
    .session-chip.active {
      background: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
      border-color: var(--vscode-button-background);
    }
    .messages {
      overflow-y: auto;
      padding: 12px;
      display: flex;
      flex-direction: column;
      gap: 12px;
      min-height: 0;
    }
    .card {
      border: 1px solid var(--vscode-panel-border);
      border-radius: 12px;
      padding: 10px 12px;
      background: var(--vscode-editor-background);
    }
    .card.user {
      background: color-mix(in srgb, var(--vscode-button-background) 12%, var(--vscode-editor-background));
    }
    .card-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 8px;
      font-size: 12px;
      opacity: 0.8;
    }
    .card-body {
      white-space: pre-wrap;
      word-break: break-word;
      line-height: 1.5;
    }
    .attachment-bar {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }
    .attachment-chip {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      border: 1px solid var(--vscode-panel-border);
      background: var(--vscode-editor-background);
      border-radius: 999px;
      padding: 4px 8px;
      font-size: 12px;
    }
    .attachment-chip button {
      padding: 0;
      min-width: 16px;
      height: 16px;
      line-height: 16px;
      border-radius: 999px;
      background: transparent;
      color: inherit;
      border: 0;
    }
    .chips {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      margin: 8px 0 0;
    }
    .chip {
      cursor: default;
      padding: 3px 8px;
    }
    .timeline {
      margin-top: 8px;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .timeline-item {
      font-size: 12px;
      opacity: 0.85;
      border-left: 2px solid var(--vscode-panel-border);
      padding-left: 8px;
    }
    .run-summary {
      margin-top: 10px;
      border-top: 1px dashed var(--vscode-panel-border);
      padding-top: 10px;
    }
    .run-summary-title {
      font-size: 12px;
      font-weight: 600;
      opacity: 0.85;
      margin-bottom: 8px;
    }
    .patch {
      margin-top: 10px;
      border-top: 1px dashed var(--vscode-panel-border);
      padding-top: 10px;
    }
    pre {
      overflow-x: auto;
      margin: 0;
      padding: 10px;
      border-radius: 8px;
      background: var(--vscode-textCodeBlock-background, var(--vscode-editor-background));
      font-family: var(--vscode-editor-font-family);
      font-size: 12px;
    }
    .input {
      border-top: 1px solid var(--vscode-panel-border);
      border-bottom: 0;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    textarea, select, input[type="text"] {
      width: 100%;
      box-sizing: border-box;
      padding: 8px 10px;
      color: var(--vscode-input-foreground);
      background: var(--vscode-input-background);
      border: 1px solid var(--vscode-input-border);
      border-radius: 8px;
      font: inherit;
    }
    textarea {
      min-height: 90px;
      resize: vertical;
    }
    button {
      border: 0;
      border-radius: 8px;
      padding: 8px 12px;
      cursor: pointer;
      color: var(--vscode-button-foreground);
      background: var(--vscode-button-background);
    }
    button.secondary {
      color: var(--vscode-button-secondaryForeground);
      background: var(--vscode-button-secondaryBackground);
    }
    button.subtle {
      background: transparent;
      color: var(--vscode-foreground);
      border: 1px solid var(--vscode-panel-border);
    }
    button:disabled {
      opacity: 0.6;
      cursor: default;
    }
    .spacer { flex: 1; }
    .muted { font-size: 12px; opacity: 0.75; }
    .checks { display: flex; flex-wrap: wrap; gap: 10px; }
    label.inline {
      display: flex;
      align-items: center;
      gap: 6px;
      font-size: 12px;
    }
  </style>
</head>
<body>
  <div class="layout">
    <aside class="sidebar">
      <div class="sidebar-header">
        <div class="title">Chats</div>
        <button id="newSession" class="secondary">New Chat</button>
      </div>
      <div id="sessionList" class="session-list"></div>
    </aside>

    <main class="main">
      <div class="topbar">
        <div class="row">
          <button id="toggleSidebar" class="subtle">Hide Chats</button>
          <div class="title">Evot Agent</div>
        </div>
        <div class="row">
          <button id="renameSession" class="subtle">Rename</button>
          <button id="deleteSession" class="subtle">Delete</button>
        </div>
      </div>

      <div class="toolbar">
        <div class="meta">
          <div class="chip">Sessions: <span id="sessionCount">0</span></div>
          <div class="chip">Model: <span id="currentModel">default</span></div>
          <div class="chip">Status: <span id="runStatus">idle</span></div>
        </div>
        <div class="row">
          <select id="model">
            <option value="">Default model</option>
            <option value="gpt-4o">gpt-4o</option>
            <option value="gpt-4.1">gpt-4.1</option>
            <option value="claude-sonnet-4-20250514">claude-sonnet-4-20250514</option>
          </select>
        </div>
        <div id="contextBar" class="chips"></div>
      </div>

      <div id="messages" class="messages"></div>

      <div class="input">
        <div class="row">
          <button id="addEditorAttachment" class="subtle">+ Current file</button>
          <button id="addOpenFilesAttachment" class="subtle">+ Open files</button>
        </div>
        <div id="attachmentBar" class="attachment-bar"></div>
        <textarea id="prompt" placeholder="Ask Evot..."></textarea>
        <div class="row">
          <div class="spacer"></div>
          <button id="stop" class="secondary">Stop</button>
          <button id="send">Send</button>
        </div>
        <div class="muted">Enter to send · Shift + Enter for newline</div>
      </div>
    </main>
  </div>

  <script src="${scriptUri}"></script>
</body>
</html>`;
}

function deactivate() {}

module.exports = {
  activate,
  deactivate,
};
