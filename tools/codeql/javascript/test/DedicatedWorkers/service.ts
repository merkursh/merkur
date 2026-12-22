export {};
declare const self: ServiceWorkerGlobalScope;

self.addEventListener('message', async (event: ExtendableMessageEvent) => { // $ Alert[js/missing-origin-check] Source[js/client-side-request-forgery]
  await fetch(event.data.url); // $ Alert[js/client-side-request-forgery]
});
