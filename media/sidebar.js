(function () {
  const vscode = acquireVsCodeApi();
  const messagesElement = document.getElementById("messages");
  const promptElement = document.getElementById("prompt");
  const noticeElement = document.getElementById("notice");
  const statusElement = document.getElementById("status");
  const historyElement = document.getElementById("history");
  const historyListElement = document.getElementById("history-list");
  const attachmentElement = document.getElementById("attachment-list");
  const modelLineElement = document.getElementById("model-line");
  const modelStatusElement = document.getElementById("model-status");
  const historyModeElement = document.getElementById("history-mode");
  const proposalElement = document.getElementById("proposal");
  const retryButton = document.getElementById("retry");
  const sendButton = document.getElementById("send");
  const editButton = document.getElementById("edit");
  const multiEditButton = document.getElementById("multi-edit");
  const cancelButton = document.getElementById("cancel");
  let currentState = { activeId: "", messages: [], conversations: [], attachedFiles: [], busy: false, proposals: [] };
  let streamingElement;

  const md = window.localOllamaMarkdown.createRenderer(window.markdownit);

  document.getElementById("composer").addEventListener("submit", function (event) {
    event.preventDefault();
    send("chat");
  });
  editButton.addEventListener("click", function () { send("edit"); });
  multiEditButton.addEventListener("click", function () { send("multiEdit"); });
  cancelButton.addEventListener("click", function () { vscode.postMessage({ type: "cancel" }); });
  retryButton.addEventListener("click", function () { vscode.postMessage({ type: "retry" }); });
  document.getElementById("new-chat").addEventListener("click", function () { vscode.postMessage({ type: "newChat" }); });
  document.getElementById("toggle-history").addEventListener("click", function () { historyElement.classList.toggle("visible"); });
  document.getElementById("clear-history").addEventListener("click", function () { vscode.postMessage({ type: "clearHistory" }); });
  document.getElementById("save-chat").addEventListener("click", function () { vscode.postMessage({ type: "saveChat" }); });
  document.getElementById("add-files").addEventListener("click", function () { vscode.postMessage({ type: "addFiles" }); });
  document.getElementById("check-ollama").addEventListener("click", function () { vscode.postMessage({ type: "checkOllama" }); });

  promptElement.addEventListener("keydown", function (event) {
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
      event.preventDefault();
      send("chat");
    }
  });

  messagesElement.addEventListener("click", function (event) {
    const target = event.target.closest("button.copy-code");
    if (target) vscode.postMessage({ type: "copyText", text: target.dataset.code || "" });
  });

  window.addEventListener("message", function (event) {
    const message = event.data;
    if (!message || typeof message !== "object") return;
    switch (message.type) {
      case "state":
        currentState = Object.assign({}, currentState, message);
        if (message.loadNotice && !noticeElement.textContent) noticeElement.textContent = message.loadNotice;
        render();
        break;
      case "streamStart": startStreaming(); break;
      case "streamChunk": updateStreaming(message.text || ""); break;
      case "streamEnd": finishStreaming(); break;
      case "error": noticeElement.textContent = message.text || ""; break;
      case "status": statusElement.textContent = message.text || ""; break;
      default: break;
    }
  });

  function send(mode) {
    const prompt = promptElement.value.trim();
    if (!prompt) {
      promptElement.focus();
      return;
    }
    promptElement.value = "";
    statusElement.textContent = "";
    noticeElement.textContent = "";
    vscode.postMessage({ type: "send", mode: mode, prompt: prompt });
  }

  function render() {
    const model = currentState.model || "qwen2.5-coder:7b";
    modelLineElement.textContent = "Local model: " + model;
    modelStatusElement.textContent = currentState.modelStatus || "";
    const mode = currentState.historyMode || "ask";
    historyModeElement.textContent = "History: " + (mode === "auto" ? "auto-save" : mode === "session" ? "session only" : "ask before saving");
    sendButton.disabled = Boolean(currentState.busy);
    editButton.disabled = Boolean(currentState.busy);
    multiEditButton.disabled = Boolean(currentState.busy);
    cancelButton.hidden = !currentState.busy;
    retryButton.hidden = !currentState.canRetry || Boolean(currentState.busy);
    document.getElementById("save-chat").hidden = !currentState.canSave;
    renderMessages();
    renderHistory();
    renderAttachments();
    renderProposals();
  }

  function renderMessages() {
    messagesElement.replaceChildren();
    if (!currentState.messages || currentState.messages.length === 0) {
      const empty = document.createElement("div");
      empty.className = "empty";
      empty.textContent = "Ask a local coding question, or attach files and propose a reviewed change.";
      messagesElement.appendChild(empty);
      return;
    }
    for (const message of currentState.messages) {
      const bubble = document.createElement("article");
      bubble.className = "message " + message.role;
      const role = document.createElement("div");
      role.className = "message-role";
      role.textContent = message.role === "user" ? "You" : "Local AI";
      const body = document.createElement("div");
      body.className = "message-body markdown-body";
      body.innerHTML = md.render(message.content || "");
      bubble.append(role, body);
      const contexts = message.contexts || (message.context ? [message.context] : []);
      for (const context of contexts) {
        const chip = document.createElement("div");
        chip.className = "context-chip";
        chip.textContent = "Attached " + (context.selectionLabel || "file") + " from " + context.fileName +
          " (" + (context.text ? context.text.length : 0) + " characters)" +
          (context.wasTruncated ? " — excerpt shortened" : "") +
          (currentState.activeSaved ? " · saved with conversation" : " · held in this session until saved");
        bubble.appendChild(chip);
      }
      messagesElement.appendChild(bubble);
    }
    messagesElement.scrollTop = messagesElement.scrollHeight;
  }

  function renderHistory() {
    historyListElement.replaceChildren();
    const conversations = currentState.conversations || [];
    if (!conversations.length) {
      const empty = document.createElement("div");
      empty.className = "empty";
      empty.textContent = "No chats yet.";
      historyListElement.appendChild(empty);
      return;
    }
    for (const conversation of conversations) {
      const row = document.createElement("div");
      row.className = "history-item";
      const open = document.createElement("button");
      open.type = "button";
      open.className = "history-open secondary";
      open.textContent = (conversation.title || "New conversation") + (conversation.saved ? "" : " · this session");
      open.title = (conversation.saved ? "Saved on this PC · " : "This VS Code session · ") + new Date(conversation.updatedAt).toLocaleString();
      open.addEventListener("click", function () { vscode.postMessage({ type: "selectChat", id: conversation.id }); });
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "danger";
      remove.textContent = "Delete";
      remove.title = "Delete this conversation and its saved code context";
      remove.addEventListener("click", function () { vscode.postMessage({ type: "deleteChat", id: conversation.id }); });
      row.append(open, remove);
      historyListElement.appendChild(row);
    }
  }

  function renderAttachments() {
    attachmentElement.replaceChildren();
    const files = currentState.attachedFiles || [];
    const names = currentState.attachedFileNames || [];
    files.forEach(function (uri, index) {
      const chip = document.createElement("span");
      chip.className = "file-chip";
      const label = document.createElement("span");
      label.textContent = names[index] || uri.split(/[\\/]/).pop();
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "chip-remove";
      remove.textContent = "×";
      remove.title = "Remove attached file";
      remove.addEventListener("click", function () { vscode.postMessage({ type: "removeFile", uri: uri }); });
      chip.append(label, remove);
      attachmentElement.appendChild(chip);
    });
  }

  function renderProposals() {
    proposalElement.replaceChildren();
    const proposals = currentState.proposals || [];
    proposalElement.hidden = proposals.length === 0;
    if (!proposals.length) return;
    const heading = document.createElement("div");
    heading.className = "proposal-title";
    heading.textContent = "Review each change. Apply or discard files independently.";
    proposalElement.appendChild(heading);
    for (const proposal of proposals) {
      const row = document.createElement("div");
      row.className = "proposal-row";
      const name = document.createElement("span");
      name.className = "proposal-name";
      name.textContent = (proposal.isNew ? "New: " : "") + proposal.fileName;
      const review = makeButton("Review", "secondary", function () { vscode.postMessage({ type: "openDiff", id: proposal.id }); });
      const apply = makeButton("Apply", "", function () { vscode.postMessage({ type: "applyProposal", id: proposal.id }); });
      const discard = makeButton("Discard", "secondary", function () { vscode.postMessage({ type: "rejectProposal", id: proposal.id }); });
      row.append(name, review, apply, discard);
      proposalElement.appendChild(row);
    }
  }

  function makeButton(label, className, callback) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = label;
    if (className) button.className = className;
    button.addEventListener("click", callback);
    return button;
  }

  function startStreaming() {
    finishStreaming();
    streamingElement = document.createElement("article");
    streamingElement.className = "message assistant";
    const role = document.createElement("div");
    role.className = "message-role";
    role.textContent = "Local AI";
    const body = document.createElement("div");
    body.className = "message-body markdown-body";
    body.textContent = "Thinking locally…";
    streamingElement.append(role, body);
    messagesElement.appendChild(streamingElement);
    statusElement.textContent = "Generating on this PC with Ollama…";
  }

  function updateStreaming(text) {
    if (!streamingElement) startStreaming();
    streamingElement.querySelector(".message-body").innerHTML = md.render(text);
    statusElement.textContent = "Generating on this PC with Ollama…";
    messagesElement.scrollTop = messagesElement.scrollHeight;
  }

  function finishStreaming() {
    if (streamingElement && streamingElement.parentElement) streamingElement.remove();
    streamingElement = undefined;
    if (statusElement.textContent === "Generating on this PC with Ollama…") statusElement.textContent = "";
  }

  vscode.postMessage({ type: "ready" });
})();
