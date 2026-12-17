"use strict";
/* Applies the saved theme before the page paints (loaded without defer). */
try {
  const t = localStorage.getItem("replica-theme");
  if (t === "light" || t === "dark") document.documentElement.dataset.theme = t;
} catch {
  /* storage blocked: follow the system */
}
