// sqlive.kcrz.dev/docs: the header's tone on scroll, the code colored, install commands copied.
const header = document.getElementById("top");
const onScroll = () => header.toggleAttribute("data-scrolled", scrollY > 8);
addEventListener("scroll", onScroll, { passive: true });
onScroll();

// A small highlighter for the page's own TypeScript and shell: comments, strings, keywords, calls.
const KEYWORDS = /^(import|from|const|let|new|for|await|async|of|if|return|function|export|type|declare|void|try|catch|instanceof|using)$/;
const TOKEN = /(\/\/[^\n]*)|(`(?:\\.|[^`\\])*`|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|\b([A-Za-z_$][\w$]*)\b(\s*\()?/g;
const esc = (s) => s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);
function highlight(code, lang) {
  if (lang === "sh") {
    return code
      .split("\n")
      .map((line) => {
        if (line.startsWith("#")) return `<span class="cm">${esc(line)}</span>`;
        const m = /^(\$ )(.*)$/.exec(line);
        return m ? `<span class="pr">$</span> ${esc(m[2]).replace(/(&quot;|")(.*)\1/, '<span class="str">"$2"</span>')}` : esc(line);
      })
      .join("\n");
  }
  let out = "";
  let at = 0;
  for (const m of code.matchAll(TOKEN)) {
    out += esc(code.slice(at, m.index));
    at = m.index + m[0].length;
    if (m[1]) out += `<span class="cm">${esc(m[1])}</span>`;
    else if (m[2]) out += `<span class="str">${esc(m[2])}</span>`;
    else if (KEYWORDS.test(m[3])) out += `<span class="kw">${m[3]}</span>${m[4] ?? ""}`;
    else if (m[4]) out += `<span class="fn">${m[3]}</span>${m[4]}`;
    else out += m[3];
  }
  return out + esc(code.slice(at));
}
for (const pre of document.querySelectorAll("pre.code[data-lang]")) pre.innerHTML = highlight(pre.textContent, pre.dataset.lang);

for (const button of document.querySelectorAll("button.copy")) {
  button.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(button.dataset.copy);
      button.textContent = "Copied";
    } catch {
      button.textContent = "Select it";
    }
    setTimeout(() => (button.textContent = "Copy"), 1600);
  });
}

// The contents mark the section being read.
const links = new Map([...document.querySelectorAll(".toc a")].map((a) => [a.hash.slice(1), a]));
const seen = new IntersectionObserver(
  (entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      for (const a of links.values()) a.removeAttribute("data-here");
      links.get(e.target.id)?.setAttribute("data-here", "");
    }
  },
  { rootMargin: "-30% 0px -60% 0px" },
);
for (const id of links.keys()) {
  const section = document.getElementById(id);
  if (section) seen.observe(section);
}
