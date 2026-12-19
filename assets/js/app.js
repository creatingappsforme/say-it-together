const app = document.querySelector("#app");
const message = document.querySelector("#theme-message");
const buttons = document.querySelectorAll("[data-theme-button]");

function setTheme(theme) {
  app.dataset.theme = theme;
  message.textContent = theme === "boys" ? "All aboard!" : "Ready to talk?";
  localStorage.setItem("say-it-together-theme", theme);
}

buttons.forEach((button) => {
  button.addEventListener("click", () => setTheme(button.dataset.themeButton));
});

setTheme(localStorage.getItem("say-it-together-theme") || "girls");
