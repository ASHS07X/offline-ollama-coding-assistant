import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import { randomUUID } from "node:crypto";
import {
  ChatMessage,
  Conversation,
  ConversationStorage,
  ConversationStore,
  SavedCodeContext,
  SaveState,
  TaskMode,
  excerptAround,
  makeTitle,
  normalizeRelativePath,
  parseModelChanges,
  proposalBaseIsCurrent,
  requestOllama,
  requestOllamaTags,
  toOllamaMessages,
} from "./core";

const VIEW_ID = "localOllama.chatView";
const PROPOSAL_SCHEME = "localOllama-preview";
const STORAGE_FILE = "conversations.json";
const MAX_CONTEXT_CHARACTERS = 6000;
const MAX_FILES = 5;

type HistoryMode = "ask" | "auto" | "session";

interface WebviewMessage {
  type: string;
  prompt?: string;
  mode?: TaskMode;
  id?: string;
  uri?: string;
  text?: string;
}

interface Capture {
  uri: vscode.Uri;
  fileName: string;
  relativePath: string;
  workspaceFolder?: vscode.WorkspaceFolder;
  languageId: string;
  fullText: string;
  sourceText: string;
  range: vscode.Range;
  hasSelection: boolean;
  focusOffset: number;
  selectionLabel: string;
}

interface PendingProposal {
  id: string;
  uri: vscode.Uri;
  previewUri: vscode.Uri;
  emptyUri?: vscode.Uri;
  rootUri: vscode.Uri;
  baseText?: string;
  replacement: string;
  range?: vscode.Range;
  fileName: string;
  isNew: boolean;
}

interface RetryState {
  conversationId: string;
  messageId: string;
  mode: TaskMode;
  captures: Capture[];
  root?: vscode.WorkspaceFolder;
}

class VscodeConversationStorage implements ConversationStorage {
  private readonly folderUri: vscode.Uri;
  private readonly fileUri: vscode.Uri;

  constructor(context: vscode.ExtensionContext) {
    this.folderUri = context.globalStorageUri;
    this.fileUri = vscode.Uri.joinPath(this.folderUri, STORAGE_FILE);
  }

  async read(): Promise<string | undefined> {
    try {
      const bytes = await vscode.workspace.fs.readFile(this.fileUri);
      return Buffer.from(bytes).toString("utf8");
    } catch (error) {
      if (error instanceof vscode.FileSystemError && error.code === "FileNotFound") return undefined;
      throw error;
    }
  }

  async write(value: string): Promise<void> {
    await vscode.workspace.fs.createDirectory(this.folderUri);
    const temporaryUri = vscode.Uri.joinPath(this.folderUri, STORAGE_FILE + ".tmp");
    await vscode.workspace.fs.writeFile(temporaryUri, Buffer.from(value, "utf8"));
    await vscode.workspace.fs.rename(temporaryUri, this.fileUri, { overwrite: true });
  }

  async preserveCorrupt(_value: string): Promise<void> {
    const backupUri = vscode.Uri.joinPath(
      this.folderUri,
      "conversations.corrupt-" + Date.now() + ".json",
    );
    try {
      await vscode.workspace.fs.rename(this.fileUri, backupUri, { overwrite: false });
    } catch (error) {
      console.warn("Local AI could not make a recovery copy of its history file.", error);
    }
  }
}

class ProposalContentProvider implements vscode.TextDocumentContentProvider {
  private readonly contents = new Map<string, string>();

  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.contents.get(uri.toString()) ?? "The proposal is no longer available.";
  }

  add(uri: vscode.Uri, content: string): void {
    this.contents.set(uri.toString(), content);
  }

  remove(uri: vscode.Uri): void {
    this.contents.delete(uri.toString());
  }
}

class ChatViewProvider implements vscode.WebviewViewProvider {
  private view: vscode.WebviewView | undefined;
  private busy = false;
  private activeRequest: { cancel: () => void } | undefined;
  private proposals: PendingProposal[] = [];
  private retryState: RetryState | undefined;
  private ollamaStatus = "Not checked";

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly store: ConversationStore,
    private readonly proposalProvider: ProposalContentProvider,
  ) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, "media")],
    };
    view.webview.html = this.getHtml(view.webview);
    view.webview.onDidReceiveMessage((message: WebviewMessage) => {
      void this.handleMessage(message).catch((error: unknown) => this.showError(toErrorMessage(error)));
    }, undefined, this.context.subscriptions);
    view.onDidChangeVisibility(() => {
      if (view.visible) this.postState();
    }, undefined, this.context.subscriptions);
    this.postState();
  }

  async newChat(): Promise<void> {
    if (this.busy) {
      this.showError("Wait for the current response or cancel it before starting a new chat.");
      return;
    }
    await this.store.create(this.initialSaveState());
    this.retryState = undefined;
    this.clearProposals();
    this.postState();
  }

  async openHistory(): Promise<void> {
    if (this.busy) {
      this.showError("Cancel the current response before switching conversations.");
      return;
    }
    const conversations = this.store.getAll();
    if (conversations.length === 0) {
      this.showError("There are no conversations in this VS Code session or saved history yet.");
      return;
    }
    const selected = await vscode.window.showQuickPick(conversations.map((conversation) => ({
      label: conversation.title + (conversation.saveState === "saved" ? "" : "  (this session)"),
      description: new Date(conversation.updatedAt).toLocaleString(),
      id: conversation.id,
    })), { placeHolder: "Choose a local Local AI conversation" });
    if (selected) await this.selectConversation(selected.id);
  }

  async clearHistory(): Promise<void> {
    if (this.busy) {
      this.showError("Cancel the current response before clearing conversation history.");
      return;
    }
    const choice = await vscode.window.showWarningMessage(
      "Delete all saved Local AI conversations and clear session-only chats?",
      { modal: true },
      "Delete All",
    );
    if (choice !== "Delete All") return;
    await this.store.clearAll();
    this.retryState = undefined;
    this.clearProposals();
    this.postState();
  }

  private async handleMessage(message: WebviewMessage): Promise<void> {
    switch (message.type) {
      case "ready":
      case "refresh":
        this.postState();
        return;
      case "send":
        await this.send(message.prompt ?? "", message.mode === "edit" || message.mode === "multiEdit" ? message.mode : "chat");
        return;
      case "retry":
        await this.retry();
        return;
      case "newChat":
        await this.newChat();
        return;
      case "openHistory":
        await this.openHistory();
        return;
      case "clearHistory":
        await this.clearHistory();
        return;
      case "selectChat":
        if (message.id) await this.selectConversation(message.id);
        return;
      case "deleteChat":
        if (message.id) await this.deleteConversation(message.id);
        return;
      case "saveChat":
        await this.saveActiveConversation();
        return;
      case "addFiles":
        await this.addFiles();
        return;
      case "removeFile":
        if (message.uri) await this.removeFile(message.uri);
        return;
      case "cancel":
        this.activeRequest?.cancel();
        return;
      case "openDiff":
        if (message.id) await this.openDiff(message.id);
        return;
      case "applyProposal":
        if (message.id) await this.applyProposal(message.id);
        return;
      case "rejectProposal":
        if (message.id) this.rejectProposal(message.id);
        return;
      case "checkOllama":
        await this.checkOllama();
        return;
      case "copyText":
        await vscode.env.clipboard.writeText(message.text ?? "");
        this.post({ type: "status", text: "Copied to clipboard." });
        return;
      default:
        return;
    }
  }

  private async send(prompt: string, mode: TaskMode): Promise<void> {
    const cleanPrompt = prompt.trim();
    if (!cleanPrompt) {
      this.showError("Write a prompt first.");
      return;
    }
    if (this.busy) {
      this.showError("A response is already running. Cancel it before sending another prompt.");
      return;
    }
    const conversation = this.store.getActive() ?? await this.store.create(this.initialSaveState());
    let captures: Capture[];
    let root: vscode.WorkspaceFolder | undefined;
    try {
      ({ captures, root } = await this.captureRequestFiles(conversation, mode, cleanPrompt));
    } catch (error) {
      this.showError(toErrorMessage(error));
      return;
    }
    const contexts = this.makeContexts(captures, mode, cleanPrompt, vscode.workspace.getConfiguration("localOllama").get<number>("contextLength", 4096));
    const contextLength = clampContextLength(vscode.workspace.getConfiguration("localOllama").get<number>("contextLength", 4096));
    const message: ChatMessage = {
      id: randomUUID(),
      role: "user",
      content: cleanPrompt,
      timestamp: Date.now(),
      mode,
      contexts,
    };
    const testMessages = [...conversation.messages, message];
    const requestMessages = toOllamaMessages(
      testMessages,
      vscode.workspace.getConfiguration("localOllama").get<string>("instructions", ""),
      contextLength,
    );
    if (mode === "multiEdit") {
      const lastUser = requestMessages.filter((candidate) => candidate.role === "user").at(-1)?.content ?? "";
      if (contexts.some((item) => item.text && !lastUser.includes(item.text))) {
        this.showError("These selected files do not fit the model context. Remove files or reduce their size and try again.");
        return;
      }
    }
    await this.store.appendMessage(message, conversation.id);
    this.retryState = undefined;
    this.clearProposals();
    this.clearError();
    await this.runTurn(conversation, message, captures, mode, root, requestMessages);
  }

  private async retry(): Promise<void> {
    if (this.busy) return;
    const retryState = this.retryState;
    const conversation = retryState && this.store.getById(retryState.conversationId);
    const message = conversation?.messages.find((candidate) => candidate.id === retryState?.messageId);
    if (!retryState || !conversation || !message) {
      this.showError("There is no failed local request to retry in this session.");
      return;
    }
    const config = vscode.workspace.getConfiguration("localOllama");
    const requestMessages = toOllamaMessages(conversation.messages, config.get<string>("instructions", ""), clampContextLength(config.get<number>("contextLength", 4096)));
    await this.runTurn(conversation, message, retryState.captures, retryState.mode, retryState.root, requestMessages);
  }

  private async runTurn(
    conversation: Conversation,
    userMessage: ChatMessage,
    captures: Capture[],
    mode: TaskMode,
    root: vscode.WorkspaceFolder | undefined,
    requestMessages: ReturnType<typeof toOllamaMessages>,
  ): Promise<void> {
    const config = vscode.workspace.getConfiguration("localOllama");
    const model = config.get<string>("model", "qwen2.5-coder:7b");
    const contextLength = clampContextLength(config.get<number>("contextLength", 4096));
    let assistantText = "";
    this.busy = true;
    this.post({ type: "streamStart" });
    this.postState();
    const handle = requestOllama(model, contextLength, requestMessages, (chunk) => {
      assistantText += chunk;
      this.post({ type: "streamChunk", text: assistantText });
    });
    this.activeRequest = handle;
    let succeeded = false;
    try {
      await handle.promise;
      const response = assistantText || "The local model returned an empty response.";
      if (mode === "edit") await this.openSingleProposal(captures[0], response);
      if (mode === "multiEdit") await this.openMultiProposals(captures, root, response);
      await this.store.appendMessage({ id: randomUUID(), role: "assistant", content: response, timestamp: Date.now() }, conversation.id);
      this.retryState = undefined;
      succeeded = true;
    } catch (error) {
      this.retryState = { conversationId: conversation.id, messageId: userMessage.id ?? "", mode, captures, root };
      this.showError(toErrorMessage(error));
    } finally {
      this.activeRequest = undefined;
      this.busy = false;
      this.post({ type: "streamEnd" });
      this.postState();
    }
    if (succeeded && conversation.saveState === "pending" && !conversation.savePromptAsked) {
      await this.offerSave(conversation);
    }
  }

  private async offerSave(conversation: Conversation): Promise<void> {
    const choice = await vscode.window.showInformationMessage(
      "Save this Local AI conversation, including its attached code context?",
      "Save on this PC",
      "Keep for this session",
    );
    if (choice === "Save on this PC") {
      await this.store.save(conversation.id);
      this.post({ type: "status", text: "Conversation and code context saved locally." });
    } else {
      this.store.markSavePromptAsked(conversation.id);
      this.post({ type: "status", text: "Kept for this VS Code session. Use Save if you want to keep it on this PC." });
    }
    this.postState();
  }

  async saveActiveConversation(): Promise<void> {
    const conversation = this.store.getActive();
    if (!conversation) {
      this.showError("There is no conversation to save yet.");
      return;
    }
    if (conversation.saveState === "saved") {
      this.post({ type: "status", text: "This conversation is already saved on this PC." });
      return;
    }
    await this.store.save(conversation.id);
    this.post({ type: "status", text: "Conversation and attached code context saved locally." });
    this.postState();
  }

  private async captureRequestFiles(
    conversation: Conversation,
    mode: TaskMode,
    prompt: string,
  ): Promise<{ captures: Capture[]; root?: vscode.WorkspaceFolder }> {
    const editor = vscode.window.activeTextEditor;
    if (mode === "edit" && !editor) throw new Error("Open a file and place the cursor or select code before proposing an edit.");
    const primary = editor ? await captureDocument(editor.document, editor) : undefined;
    if (mode === "edit") {
      if (!primary) throw new Error("Open a file before proposing an edit.");
      if (primary.sourceText.length > MAX_CONTEXT_CHARACTERS) throw new Error("This edit is too large for the local context. Select a smaller code range and try again.");
      return { captures: [primary], root: primary.workspaceFolder };
    }
    const root = mode === "multiEdit"
      ? await this.chooseWorkspaceRoot(primary?.uri)
      : undefined;
    const attached = await Promise.all(conversation.attachedFiles.map(async (value) => {
      const uri = vscode.Uri.parse(value);
      return captureDocument(await vscode.workspace.openTextDocument(uri));
    }));
    const byUri = new Map<string, Capture>();
    if (primary && (mode !== "multiEdit" || primary.workspaceFolder?.uri.toString() === root?.uri.toString())) {
      byUri.set(primary.uri.toString(), primary);
    }
    for (const capture of attached) if (!byUri.has(capture.uri.toString())) byUri.set(capture.uri.toString(), capture);
    const captures = [...byUri.values()];
    if (captures.length > MAX_FILES) throw new Error("Choose no more than five files total, including the active file.");
    if (mode === "multiEdit") {
      for (const capture of captures) {
        if (!capture.workspaceFolder || capture.workspaceFolder.uri.toString() !== root?.uri.toString()) {
          throw new Error("All files in a multi-file proposal must be inside the selected workspace folder.");
        }
        if (capture.fullText.length > MAX_CONTEXT_CHARACTERS) {
          throw new Error("“" + capture.relativePath + "” is too large for a safe replacement. Narrow the request or select fewer files.");
        }
        await assertExistingPathInside(root, capture.uri);
      }
      const contextBudget = clampContextLength(vscode.workspace.getConfiguration("localOllama").get<number>("contextLength", 4096)) * 2;
      if (captures.reduce((total, capture) => total + capture.fullText.length, prompt.length + 1800) > contextBudget) {
        throw new Error("These complete files do not fit the model context. Remove files or reduce their size before proposing changes.");
      }
    }
    return { captures, root };
  }

  private makeContexts(captures: Capture[], mode: TaskMode, prompt: string, contextLength: number): SavedCodeContext[] {
    if (mode === "edit" || mode === "multiEdit") {
      return captures.map((capture) => ({
        fileName: capture.fileName,
        relativePath: capture.relativePath,
        workspaceFolder: capture.workspaceFolder?.name ?? "",
        languageId: capture.languageId,
        text: mode === "edit" ? capture.sourceText : capture.fullText,
        wasTruncated: false,
        selectionLabel: mode === "edit" ? capture.selectionLabel : capture.hasSelection ? "open file with selected lines" : "open file",
      }));
    }
    let remaining = Math.max(1500, Math.min(MAX_CONTEXT_CHARACTERS * 2, clampContextLength(contextLength) * 2 - prompt.length - 1800));
    const contexts: SavedCodeContext[] = [];
    for (let index = 0; index < captures.length && remaining > 0; index += 1) {
      const capture = captures[index];
      const fairShare = Math.max(300, Math.floor(remaining / (captures.length - index)));
      const allowance = Math.min(remaining, MAX_CONTEXT_CHARACTERS, index === 0 ? Math.max(fairShare, Math.floor(remaining * 0.6)) : fairShare);
      const source = capture.hasSelection ? capture.sourceText : capture.fullText;
      const focus = capture.hasSelection ? Math.floor(source.length / 2) : capture.focusOffset;
      const excerpt = excerptAround(source, focus, allowance);
      contexts.push({
        fileName: capture.fileName,
        relativePath: capture.relativePath,
        workspaceFolder: capture.workspaceFolder?.name ?? "",
        languageId: capture.languageId,
        text: excerpt.text,
        wasTruncated: excerpt.wasTruncated,
        selectionLabel: capture.hasSelection ? "selected code" : index === 0 ? capture.selectionLabel : "attached file",
      });
      remaining -= excerpt.text.length;
    }
    return contexts;
  }

  private async addFiles(): Promise<void> {
    if (this.busy) {
      this.showError("Wait for the current response before changing attached files.");
      return;
    }
    const conversation = this.store.getActive() ?? await this.store.create(this.initialSaveState());
    const root = await this.chooseWorkspaceRoot(vscode.window.activeTextEditor?.document.uri);
    const files = await vscode.window.showOpenDialog({
      canSelectFiles: true,
      canSelectFolders: false,
      canSelectMany: true,
      defaultUri: root.uri,
      openLabel: "Attach files",
      title: "Choose workspace files to include as local code context",
    });
    if (!files || files.length === 0) return;
    const current = new Set(conversation.attachedFiles);
    for (const uri of files) {
      const folder = vscode.workspace.getWorkspaceFolder(uri);
      if (!folder || folder.uri.toString() !== root.uri.toString()) {
        this.showError("Choose files from the selected workspace folder only.");
        return;
      }
      await assertExistingPathInside(root, uri);
      current.add(uri.toString());
    }
    const activeUri = vscode.window.activeTextEditor?.document.uri.toString();
    const attachments = [...current].filter((value) => value !== activeUri);
    if (attachments.length + (activeUri ? 1 : 0) > MAX_FILES) {
      this.showError("Choose no more than five files total, including the active file.");
      return;
    }
    await this.store.setAttachedFiles(conversation.id, attachments);
    this.post({ type: "status", text: files.length + " file(s) attached for local context." });
    this.postState();
  }

  private async removeFile(uri: string): Promise<void> {
    const conversation = this.store.getActive();
    if (!conversation) return;
    await this.store.setAttachedFiles(conversation.id, conversation.attachedFiles.filter((file) => file !== uri));
    this.postState();
  }

  private async chooseWorkspaceRoot(preferred?: vscode.Uri): Promise<vscode.WorkspaceFolder> {
    const folders = vscode.workspace.workspaceFolders ?? [];
    if (folders.length === 0) throw new Error("Open a workspace folder before attaching files or proposing a multi-file edit.");
    const preferredFolder = preferred ? vscode.workspace.getWorkspaceFolder(preferred) : undefined;
    if (preferredFolder) return preferredFolder;
    if (folders.length === 1) return folders[0];
    const selected = await vscode.window.showQuickPick(folders.map((folder) => ({ label: folder.name, folder })), {
      placeHolder: "Choose the workspace folder for these files",
    });
    if (!selected) throw new Error("No workspace folder was selected.");
    return selected.folder;
  }

  private async openSingleProposal(capture: Capture | undefined, rawReplacement: string): Promise<void> {
    if (!capture) throw new Error("The source file for this proposal is no longer available.");
    const replacement = unwrapCodeFence(rawReplacement);
    if (!replacement.trim()) throw new Error("The model did not return replacement code to preview.");
    const start = offsetAt(capture.fullText, capture.range.start);
    const end = offsetAt(capture.fullText, capture.range.end);
    const fullReplacement = capture.fullText.slice(0, start) + replacement + capture.fullText.slice(end);
    const proposal = this.makeProposal(capture.uri, capture.workspaceFolder?.uri ?? vscode.Uri.file(path.dirname(capture.uri.fsPath)), capture.fileName, capture.fullText, fullReplacement, capture.range, false);
    this.proposals = [proposal];
    this.postState();
    await this.openDiff(proposal.id);
  }

  private async openMultiProposals(captures: Capture[], root: vscode.WorkspaceFolder | undefined, raw: string): Promise<void> {
    if (!root) throw new Error("Select a workspace folder before proposing multi-file changes.");
    const changes = parseModelChanges(raw);
    const selectedByPath = new Map(captures.map((capture) => [capture.relativePath.toLowerCase(), capture]));
    const proposals: PendingProposal[] = [];
    for (const change of changes) {
      const capture = selectedByPath.get(change.path.toLowerCase());
      if (capture) {
        proposals.push(this.makeProposal(capture.uri, root.uri, capture.relativePath, capture.fullText, change.content, wholeRange(capture.fullText), false));
        continue;
      }
      const targetUri = await newWorkspaceUri(root, change.path);
      if (await pathExists(targetUri)) throw new Error("The model tried to change an existing file that you did not select: " + change.path);
      await assertNewPathInside(root, targetUri);
      proposals.push(this.makeProposal(targetUri, root.uri, change.path, undefined, change.content, undefined, true));
    }
    this.proposals = proposals;
    this.postState();
    await this.openDiff(proposals[0].id);
  }

  private makeProposal(
    uri: vscode.Uri,
    rootUri: vscode.Uri,
    fileName: string,
    baseText: string | undefined,
    replacement: string,
    range: vscode.Range | undefined,
    isNew: boolean,
  ): PendingProposal {
    const id = randomUUID();
    const previewUri = vscode.Uri.parse(PROPOSAL_SCHEME + ":/new/" + id + "/" + encodeURIComponent(fileName));
    const emptyUri = isNew ? vscode.Uri.parse(PROPOSAL_SCHEME + ":/empty/" + id + "/" + encodeURIComponent(fileName)) : undefined;
    this.proposalProvider.add(previewUri, replacement);
    if (emptyUri) this.proposalProvider.add(emptyUri, "");
    return { id, uri, previewUri, emptyUri, rootUri, baseText, replacement, range, fileName, isNew };
  }

  private async openDiff(id: string): Promise<void> {
    const proposal = this.proposals.find((candidate) => candidate.id === id);
    if (!proposal) return;
    const before = proposal.isNew ? proposal.emptyUri! : proposal.uri;
    await vscode.commands.executeCommand("vscode.diff", before, proposal.previewUri,
      (proposal.isNew ? "Local AI New File: " : "Local AI Proposed Change: ") + proposal.fileName);
  }

  private async applyProposal(id: string): Promise<void> {
    const proposal = this.proposals.find((candidate) => candidate.id === id);
    if (!proposal) {
      this.showError("This proposal is no longer available.");
      return;
    }
    if (proposal.isNew) {
      await assertNewPathInside({ uri: proposal.rootUri } as vscode.WorkspaceFolder, proposal.uri);
      if (await pathExists(proposal.uri)) {
        this.removeProposal(proposal);
        this.showError("The proposed new file now exists. Review a fresh proposal before applying.");
        return;
      }
      await vscode.workspace.fs.createDirectory(vscode.Uri.file(path.dirname(proposal.uri.fsPath)));
      await fs.writeFile(proposal.uri.fsPath, proposal.replacement, { encoding: "utf8", flag: "wx" });
      const document = await vscode.workspace.openTextDocument(proposal.uri);
      await vscode.window.showTextDocument(document, { preview: false });
    } else {
      await assertExistingPathInside({ uri: proposal.rootUri } as vscode.WorkspaceFolder, proposal.uri);
      const document = await vscode.workspace.openTextDocument(proposal.uri);
      if (!proposalBaseIsCurrent(document.getText(), proposal.baseText)) {
        this.removeProposal(proposal);
        this.showError("“" + proposal.fileName + "” changed after its diff was created. Generate a fresh proposal.");
        return;
      }
      const range = proposal.range ?? wholeRange(document.getText());
      const edit = new vscode.WorkspaceEdit();
      edit.replace(proposal.uri, range, proposal.replacement);
      if (!(await vscode.workspace.applyEdit(edit))) {
        this.showError("VS Code could not apply the proposal for " + proposal.fileName + ".");
        return;
      }
    }
    const name = proposal.fileName;
    this.removeProposal(proposal);
    this.post({ type: "status", text: "Applied " + name + ". Save the file when you are ready." });
    this.postState();
  }

  private rejectProposal(id: string): void {
    const proposal = this.proposals.find((candidate) => candidate.id === id);
    if (!proposal) return;
    this.removeProposal(proposal);
    this.post({ type: "status", text: "Discarded proposal for " + proposal.fileName + "." });
    this.postState();
  }

  private removeProposal(proposal: PendingProposal): void {
    this.proposals = this.proposals.filter((candidate) => candidate.id !== proposal.id);
    this.proposalProvider.remove(proposal.previewUri);
    if (proposal.emptyUri) this.proposalProvider.remove(proposal.emptyUri);
  }

  private clearProposals(): void {
    for (const proposal of this.proposals) {
      this.proposalProvider.remove(proposal.previewUri);
      if (proposal.emptyUri) this.proposalProvider.remove(proposal.emptyUri);
    }
    this.proposals = [];
  }

  private async deleteConversation(id: string): Promise<void> {
    if (this.busy) {
      this.showError("Cancel the current response before deleting a conversation.");
      return;
    }
    const conversation = this.store.getById(id);
    if (!conversation) return;
    const choice = await vscode.window.showWarningMessage(
      "Delete the " + (conversation.saveState === "saved" ? "saved" : "session-only") + " conversation “" + conversation.title + "” and its attached code context?",
      { modal: true },
      "Delete",
    );
    if (choice !== "Delete") return;
    await this.store.delete(id);
    this.retryState = undefined;
    this.clearProposals();
    this.postState();
  }

  private async selectConversation(id: string): Promise<void> {
    if (this.busy) {
      this.showError("Cancel the current response before switching conversations.");
      return;
    }
    await this.store.activate(id);
    this.retryState = undefined;
    this.clearProposals();
    this.postState();
  }

  private async checkOllama(): Promise<void> {
    const model = vscode.workspace.getConfiguration("localOllama").get<string>("model", "qwen2.5-coder:7b");
    this.ollamaStatus = "Checking local Ollama…";
    this.postState();
    try {
      const models = await requestOllamaTags();
      const available = models.some((name) => name === model || name.startsWith(model + ":"));
      this.ollamaStatus = available
        ? "Ollama is running; " + model + " is installed."
        : "Ollama is running, but " + model + " is missing. When online, run: ollama pull " + model;
    } catch (error) {
      this.ollamaStatus = toErrorMessage(error);
    }
    this.post({ type: "status", text: this.ollamaStatus });
    this.postState();
  }

  private initialSaveState(): SaveState {
    const mode = vscode.workspace.getConfiguration("localOllama").get<HistoryMode>("historyMode", "ask");
    return mode === "auto" ? "saved" : mode === "ask" ? "pending" : "session";
  }

  private postState(): void {
    const current = this.store.getActive();
    const model = vscode.workspace.getConfiguration("localOllama").get<string>("model", "qwen2.5-coder:7b");
    this.post({
      type: "state",
      activeId: current?.id,
      title: current?.title ?? "New conversation",
      messages: current?.messages ?? [],
      conversations: this.store.getAll().map((conversation) => ({
        id: conversation.id,
        title: conversation.title,
        updatedAt: conversation.updatedAt,
        saved: conversation.saveState === "saved",
      })),
      attachedFiles: current?.attachedFiles ?? [],
      attachedFileNames: (current?.attachedFiles ?? []).map((value) => vscode.Uri.parse(value).fsPath.split(path.sep).pop() ?? value),
      model,
      modelStatus: this.ollamaStatus,
      historyMode: vscode.workspace.getConfiguration("localOllama").get<HistoryMode>("historyMode", "ask"),
      activeSaved: current?.saveState === "saved",
      canSave: Boolean(current && current.saveState !== "saved"),
      busy: this.busy,
      canRetry: Boolean(this.retryState),
      proposals: this.proposals.map((proposal) => ({ id: proposal.id, fileName: proposal.fileName, isNew: proposal.isNew })),
      loadNotice: this.store.loadNotice,
    });
  }

  private post(message: unknown): void {
    void this.view?.webview.postMessage(message);
  }

  private showError(message: string): void {
    this.post({ type: "error", text: message });
  }

  private clearError(): void {
    this.post({ type: "error", text: "" });
  }

  private getHtml(webview: vscode.Webview): string {
    const media = vscode.Uri.joinPath(this.context.extensionUri, "media");
    const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(media, "sidebar.css"));
    const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(media, "sidebar.js"));
    const markdownUri = webview.asWebviewUri(vscode.Uri.joinPath(media, "markdown-it.min.js"));
    const rendererUri = webview.asWebviewUri(vscode.Uri.joinPath(media, "renderer.js"));
    const nonce = createNonce();
    const csp = "default-src 'none'; style-src " + webview.cspSource +
      "; script-src '" + nonce + "' " + webview.cspSource + "; img-src 'none'; connect-src 'none';";
    return [
      "<!DOCTYPE html>",
      '<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">',
      '<meta http-equiv="Content-Security-Policy" content="' + csp + '">',
      '<link rel="stylesheet" href="' + styleUri.toString() + '"><title>Local Ollama Coding Assistant</title></head><body>',
      '<header class="toolbar"><span class="brand">Local AI</span><button id="new-chat" class="secondary" title="New Chat">New</button><button id="toggle-history" class="secondary" title="Conversations">History</button><button id="save-chat" class="secondary" title="Save this chat locally" hidden>Save</button></header>',
      '<div class="model-row"><div id="model-line" class="model-line"></div><span id="model-status" class="model-status"></span><button id="check-ollama" class="secondary">Check Ollama</button></div>',
      '<section id="history" class="history"><p class="history-title">Saved chats and this-session chats</p><div id="history-list"></div><button id="clear-history" type="button" class="danger">Clear all history</button></section>',
      '<section class="attachments"><div id="attachment-list"></div><button id="add-files" class="secondary">Add files</button><span id="history-mode"></span></section>',
      '<main id="messages" class="messages"></main><section id="proposal" class="proposal" hidden></section>',
      '<button id="retry" class="secondary retry" hidden>Retry last request</button>',
      '<div id="notice" class="notice" role="alert"></div><div id="status" class="status" aria-live="polite"></div>',
      '<form id="composer" class="composer"><textarea id="prompt" aria-label="Message Local AI" placeholder="Ask for an explanation or code change..."></textarea>',
      '<div class="composer-actions"><button id="send" type="submit">Ask locally</button><button id="edit" type="button" class="secondary">Propose Edit</button><button id="multi-edit" type="button" class="secondary">Propose Multi-file</button><button id="cancel" type="button" class="danger" hidden>Cancel</button></div>',
      '<div class="hint">Only selected or explicitly attached workspace files are sent to local Ollama. Changes require per-file review and Apply.</div></form>',
      '<script nonce="' + nonce + '" src="' + markdownUri.toString() + '"></script>',
      '<script nonce="' + nonce + '" src="' + rendererUri.toString() + '"></script>',
      '<script nonce="' + nonce + '" src="' + scriptUri.toString() + '"></script></body></html>',
    ].join("\n");
  }
}

async function captureDocument(document: vscode.TextDocument, editor?: vscode.TextEditor): Promise<Capture> {
  if (document.uri.scheme !== "file") throw new Error("Only local files can be attached to Local AI.");
  const workspaceFolder = vscode.workspace.getWorkspaceFolder(document.uri);
  const fullText = document.getText();
  const hasSelection = Boolean(editor && !editor.selection.isEmpty);
  const range = hasSelection
    ? new vscode.Range(editor!.selection.start, editor!.selection.end)
    : new vscode.Range(document.positionAt(0), document.positionAt(fullText.length));
  const sourceText = hasSelection ? document.getText(range) : fullText;
  const relativePath = workspaceFolder
    ? normalizeRelativePath(path.relative(workspaceFolder.uri.fsPath, document.uri.fsPath).split(path.sep).join("/"))
    : document.fileName;
  const focusPosition = editor?.selection.active ?? new vscode.Position(0, 0);
  return {
    uri: document.uri,
    fileName: relativePath,
    relativePath,
    workspaceFolder,
    languageId: document.languageId,
    fullText,
    sourceText,
    range,
    hasSelection,
    focusOffset: offsetAt(fullText, focusPosition),
    selectionLabel: hasSelection ? "selected code" : "open file",
  };
}

async function assertExistingPathInside(root: vscode.WorkspaceFolder, target: vscode.Uri): Promise<void> {
  if (target.scheme !== "file") throw new Error("Multi-file edits support local workspace files only.");
  const rootReal = await fs.realpath(root.uri.fsPath);
  const targetReal = await fs.realpath(target.fsPath);
  if (!isWithin(rootReal, targetReal)) throw new Error("A selected file resolves outside the chosen workspace folder.");
}

async function assertNewPathInside(root: vscode.WorkspaceFolder, target: vscode.Uri): Promise<void> {
  const rootPath = path.resolve(root.uri.fsPath);
  const targetPath = path.resolve(target.fsPath);
  if (!isWithin(rootPath, targetPath)) throw new Error("A proposed file path escapes the selected workspace folder.");
  const rootReal = await fs.realpath(rootPath);
  let parent = path.dirname(targetPath);
  while (parent !== path.dirname(parent)) {
    try {
      const parentReal = await fs.realpath(parent);
      if (!isWithin(rootReal, parentReal)) throw new Error("A proposed file path resolves outside the selected workspace folder.");
      break;
    } catch (error) {
      if (error instanceof Error && error.message.includes("resolves outside")) throw error;
      parent = path.dirname(parent);
    }
  }
}

function isWithin(rootPath: string, targetPath: string): boolean {
  const relative = path.relative(rootPath, targetPath);
  return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep));
}

async function newWorkspaceUri(root: vscode.WorkspaceFolder, relativePath: string): Promise<vscode.Uri> {
  const normalized = normalizeRelativePath(relativePath);
  const target = vscode.Uri.file(path.resolve(root.uri.fsPath, ...normalized.split("/")));
  await assertNewPathInside(root, target);
  return target;
}

async function pathExists(uri: vscode.Uri): Promise<boolean> {
  try {
    await fs.lstat(uri.fsPath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function clampContextLength(value: number): number {
  return Math.max(1024, Math.min(32768, value || 4096));
}

function createNonce(): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let value = "";
  for (let index = 0; index < 32; index += 1) value += alphabet.charAt(Math.floor(Math.random() * alphabet.length));
  return value;
}

function offsetAt(text: string, position: vscode.Position): number {
  const lines = text.split("\n");
  const lineIndex = Math.min(position.line, lines.length - 1);
  let offset = 0;
  for (let index = 0; index < lineIndex; index += 1) offset += lines[index].length + 1;
  return offset + Math.min(position.character, lines[lineIndex]?.length ?? 0);
}

function wholeRange(text: string): vscode.Range {
  const lines = text.split("\n");
  const lastLine = lines.length - 1;
  return new vscode.Range(0, 0, lastLine, lines[lastLine].length);
}

function unwrapCodeFence(value: string): string {
  const trimmed = value.trim();
  const fence = String.fromCharCode(96).repeat(3);
  if (!trimmed.startsWith(fence)) return trimmed;
  const headerEnd = trimmed.indexOf("\n");
  if (headerEnd < 0 || !trimmed.endsWith(fence)) return trimmed;
  return trimmed.slice(headerEnd + 1, trimmed.length - fence.length).replace(/\n$/, "");
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const storage = new VscodeConversationStorage(context);
  const store = new ConversationStore(storage);
  await store.load();
  const proposalProvider = new ProposalContentProvider();
  const chatProvider = new ChatViewProvider(context, store, proposalProvider);
  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(PROPOSAL_SCHEME, proposalProvider),
    vscode.window.registerWebviewViewProvider(VIEW_ID, chatProvider, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.commands.registerCommand("localOllama.newChat", () => chatProvider.newChat()),
    vscode.commands.registerCommand("localOllama.openHistory", () => chatProvider.openHistory()),
    vscode.commands.registerCommand("localOllama.clearHistory", () => chatProvider.clearHistory()),
    vscode.commands.registerCommand("localOllama.saveChat", () => chatProvider.saveActiveConversation()),
  );
}

export function deactivate(): void {
  // Unsaved session-only chats intentionally remain in memory only.
}
