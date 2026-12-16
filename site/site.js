// sqlive.kcrz.dev: the header's tone on scroll, how many people have the board open, and on a touch
// screen a tap before the board takes the finger (otherwise it would take every swipe down the page).
const header = document.getElementById("top");
const onScroll = () => header.toggleAttribute("data-scrolled", scrollY > 8);
addEventListener("scroll", onScroll, { passive: true });
onScroll();

// The board's own count of open pages; this page counts once, through the board in it.
const viewers = document.getElementById("viewers");
async function count() {
  try {
    const res = await fetch("/api/health", { cache: "no-store" });
    const { viewers: n } = await res.json();
    if (typeof n === "number" && n > 0) {
      viewers.textContent = n === 1 ? "You have the board to yourself, with the bots" : `${n} people have this board open right now`;
    }
  } catch {
    // The caption keeps what it said.
  }
}
// First once the board in this page has connected, so that it counts.
setTimeout(count, 1500);
setInterval(() => document.visibilityState === "visible" && count(), 5000);

// The board in this page says which random name this visitor draws under.
const me = document.getElementById("me");
addEventListener("message", (e) => {
  if (e.origin !== location.origin || e.data?.type !== "sqlive:me" || typeof e.data.name !== "string") return;
  me.textContent = `You are ${e.data.name}`;
  me.hidden = false;
});
// In case the board loaded before this script listened.
document.querySelector(".screen iframe").contentWindow?.postMessage({ type: "sqlive:who" }, location.origin);

const touch = document.querySelector(".touch");
const done = document.querySelector(".done");
if (matchMedia("(pointer: coarse)").matches) {
  touch.hidden = false;
  touch.addEventListener("click", () => {
    touch.hidden = true;
    done.hidden = false;
  });
  done.addEventListener("click", () => {
    touch.hidden = false;
    done.hidden = true;
  });
}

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

// The repository's stars beside the GitHub button, when GitHub answers.
fetch("https://api.github.com/repos/kirill-dev-pro/sqlive")
  .then((res) => (res.ok ? res.json() : null))
  .then((repo) => {
    if (typeof repo?.stargazers_count !== "number" || repo.stargazers_count < 1) return; // no "★ 0"
    const stars = document.getElementById("stars");
    stars.textContent = `★ ${repo.stargazers_count.toLocaleString("en-US")}`;
    stars.hidden = false;
  })
  .catch(() => {});
