export {};
declare const self: DedicatedWorkerGlobalScope;
declare function login(password: string): void;

self.onmessage = async (event: MessageEvent<{ url: string; signIn: boolean }>) => {
  await fetch(event.data.url);
  if (event.data.signIn) login('secret');
};

self.addEventListener('message', async (event: MessageEvent<{ url: string }>) => {
  await fetch(event.data.url);
});
