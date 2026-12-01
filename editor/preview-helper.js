// Loaded inside the editor's live preview only (never on the public site).
// 1) Tell the site's script that motion is reduced, so prices and text show their final values instantly.
(function () {
  var mm = window.matchMedia.bind(window);
  window.matchMedia = function (q) {
    if (/prefers-reduced-motion/.test(q)) {
      return { matches: true, media: q, onchange: null, addListener: function () {}, removeListener: function () {}, addEventListener: function () {}, removeEventListener: function () {}, dispatchEvent: function () { return false; } };
    }
    return mm(q);
  };
})();
// 2) Links in the preview don't navigate away (booking texts, Instagram, etc.).
document.addEventListener("click", function (e) {
  var a = e.target.closest("a");
  if (a && !(a.getAttribute("href") || "").startsWith("#")) e.preventDefault();
}, true);
// 3) Skip the intro curtain.
document.addEventListener("DOMContentLoaded", function () {
  document.body.classList.remove("is-loading");
  document.body.classList.add("is-loaded");
});
