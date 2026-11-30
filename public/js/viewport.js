// This module is loaded by the kiosk only; phone pickup keeps normal zoom.
for (const name of ['gesturestart', 'gesturechange', 'gestureend']) {
  document.addEventListener(name, event => event.preventDefault(), { passive: false });
}
document.addEventListener('touchmove', event => {
  if (event.touches.length > 1) event.preventDefault();
}, { passive: false });
document.addEventListener('wheel', event => {
  if (event.ctrlKey || event.metaKey) event.preventDefault();
}, { passive: false });
document.addEventListener('keydown', event => {
  if ((event.ctrlKey || event.metaKey) && ['+', '=', '-', '0'].includes(event.key)) event.preventDefault();
});
function pinViewport() {
  if (window.scrollX || window.scrollY) window.scrollTo(0, 0);
  document.documentElement.scrollTop = 0; document.body.scrollTop = 0;
}
window.addEventListener('scroll', pinViewport, { passive: true });
window.visualViewport?.addEventListener('scroll', pinViewport, { passive: true });
window.addEventListener('resize', pinViewport);
document.addEventListener('focusout', pinViewport);
