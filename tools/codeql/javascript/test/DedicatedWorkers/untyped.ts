export {};

// A worker that does not say so is taken for a window.
self.onmessage = async (event: MessageEvent<{ url: string }>) => { // $ Alert[js/missing-origin-check] Source[js/client-side-request-forgery]
  await fetch(event.data.url); // $ Alert[js/client-side-request-forgery]
};
