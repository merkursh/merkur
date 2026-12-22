export {};
declare function login(password: string): void;

window.onmessage = async (event: MessageEvent<{ url: string; signIn: boolean }>) => { // $ Alert[js/missing-origin-check] Source[js/client-side-request-forgery] Source[js/user-controlled-bypass]
  await fetch(event.data.url); // $ Alert[js/client-side-request-forgery]
  if (event.data.signIn) login('secret'); // $ Alert[js/user-controlled-bypass]
};
