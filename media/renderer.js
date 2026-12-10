(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.localOllamaMarkdown = api;
})(typeof window === "undefined" ? globalThis : window, function () {
  "use strict";

  function createRenderer(MarkdownIt) {
    const md = new MarkdownIt({ html: false, linkify: false, breaks: true, highlight: highlightCode });
    md.renderer.rules.link_open = function () { return '<span class="markdown-link">'; };
    md.renderer.rules.link_close = function () { return "</span>"; };
    md.renderer.rules.image = function (tokens, index) {
      return escapeHtml(tokens[index].content || tokens[index].attrGet("alt") || "[image]");
    };
    md.renderer.rules.fence = function (tokens, index) {
      const token = tokens[index];
      const language = (token.info || "").trim().split(/\s+/)[0] || "text";
      return '<pre class="code-block"><button type="button" class="copy-code" data-code="' + escapeAttribute(token.content) + '">Copy</button><code class="language-' + escapeAttribute(language) + '">' + highlightCode(token.content, language) + "</code></pre>\n";
    };
    return { render: (source) => md.render(String(source || "")) };
  }

  function highlightCode(code, language) {
    const keywords = /^(?:const|let|var|function|return|if|else|for|while|class|extends|new|import|from|export|default|async|await|try|catch|throw|type|interface|public|private|static|def|elif|None|True|False|in|print|fn|mut|use|pub|impl|match|struct|enum|SELECT|FROM|WHERE|INSERT|UPDATE|DELETE)$/;
    const tokenPattern = /(\/\/[^\n]*|#[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b\d+(?:\.\d+)?\b|[A-Za-z_$][\w$]*)/g;
    const lang = (language || "").toLowerCase();
    let output = "";
    let previous = 0;
    for (const match of code.matchAll(tokenPattern)) {
      const token = match[0];
      const index = match.index || 0;
      output += escapeHtml(code.slice(previous, index));
      let kind = "";
      if (token.startsWith("//") || (token.startsWith("#") && (lang.includes("py") || lang === "sh" || lang === "bash"))) kind = "comment";
      else if (/^["'`]/.test(token)) kind = "string";
      else if (/^\d/.test(token)) kind = "number";
      else if (keywords.test(token)) kind = "keyword";
      output += kind ? '<span class="token-' + kind + '">' + escapeHtml(token) + "</span>" : escapeHtml(token);
      previous = index + token.length;
    }
    return output + escapeHtml(code.slice(previous));
  }

  function escapeHtml(value) {
    return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  function escapeAttribute(value) {
    return escapeHtml(value).replace(/`/g, "&#96;");
  }

  return { createRenderer, highlightCode };
});
