/* Curioniz STEM Dashboard PWA: optional Install App button + service worker. */

const installButton = document.getElementById('install-app');
let deferredPrompt = null;

function isStandalone() {
  return (
    window.matchMedia('(display-mode: standalone)').matches ||
    window.navigator.standalone === true
  );
}

if (installButton) {
  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    deferredPrompt = event;
    if (!isStandalone()) installButton.hidden = false;
  });

  installButton.addEventListener('click', async () => {
    if (!deferredPrompt) {
      installButton.hidden = true;
      return;
    }

    const promptEvent = deferredPrompt;
    deferredPrompt = null;
    installButton.hidden = true;
    try {
      promptEvent.prompt();
      await promptEvent.userChoice;
    } catch {
      /* The install prompt can be dismissed or unavailable. */
    }
  });

  window.addEventListener('appinstalled', () => {
    deferredPrompt = null;
    installButton.hidden = true;
  });
}

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch((error) => {
      console.warn('Curioniz service worker registration failed:', error);
    });
  });
}
