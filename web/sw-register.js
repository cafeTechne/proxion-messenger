if ("serviceWorker" in navigator) {
    // An update that takes over while the app is still loading removes files the
    // old version has yet to ask for. Load the page again, from the new one.
    if (navigator.serviceWorker.controller) {
        navigator.serviceWorker.addEventListener("controllerchange", () => {
            if (!window.proxionLoaded) location.reload();
        }, { once: true });
    }
    navigator.serviceWorker.register("sw.js").catch(() => {});
}
